import { randomUUID } from 'node:crypto';

import {
  Client,
  DatabaseError,
  Query as VerticaQuery,
  type VerticaField,
  type VerticaQueryResult,
} from 'vertica-nodejs';

import type {
  BoundedQueryRequest,
  CatalogInfo,
  ColumnInfo,
  ConnectionConfig,
  DatabaseConnection,
  DatabaseDriver,
  DriverHealthStatus,
  QueryResult,
  QueryResultPage,
  QueryRow,
  SchemaInfo,
  StreamQueryRequest,
  TableInfo,
  TableReference,
} from './interfaces';
import { buildLimitedSql, buildTablePreviewSql } from './sqlHelpers';

type VerticaConnectionConfig = Extract<ConnectionConfig, { readonly driver: 'vertica' }>;
type VerticaDatabaseConnection = DatabaseConnection & {
  readonly driver: 'vertica';
  readonly config: VerticaConnectionConfig;
};

interface ManagedVerticaClient {
  readonly client: Client;
  closed: boolean;
}

interface VerticaRuntimeState {
  readonly pool: VerticaConnectionPool;
  readonly connection: VerticaDatabaseConnection;
  readonly resolvedDatabase: string;
  readonly resolvedSchema?: string;
  readonly configuredSchema?: string;
}

interface VerticaHealthCheckResult {
  readonly database: string;
  readonly schema?: string;
}

interface VerticaQueryLifecycle {
  readonly cancelled: boolean;
  readonly timedOut: boolean;
  dispose(): void;
}

interface ActiveVerticaQuery {
  readonly state: VerticaRuntimeState;
  readonly managedClient: ManagedVerticaClient;
}

interface VerticaQueueItem {
  readonly kind: 'page' | 'done' | 'error';
  readonly page?: QueryResultPage;
  readonly error?: Error;
  readonly resume?: () => void;
}

interface VerticaBoundedQueryRequest extends BoundedQueryRequest {
  readonly values?: readonly unknown[];
}

function requireVerticaConnectionConfig(config: ConnectionConfig): VerticaConnectionConfig {
  if (config.driver !== 'vertica') {
    throw new Error(`Expected a Vertica connection config, received '${config.driver}'.`);
  }

  return config;
}

function requireVerticaDatabaseConnection(connection: DatabaseConnection): VerticaDatabaseConnection {
  if (connection.driver !== 'vertica' || connection.config.driver !== 'vertica') {
    throw new Error(`Expected a Vertica runtime connection, received '${connection.driver}'.`);
  }

  return connection as VerticaDatabaseConnection;
}

function trimOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function toTimeoutMs(timeoutSeconds: number | undefined): number {
  return timeoutSeconds !== undefined && timeoutSeconds > 0 ? Math.trunc(timeoutSeconds * 1000) : 0;
}

function formatTimeoutMessage(timeoutSeconds: number | undefined): string {
  return timeoutSeconds !== undefined && timeoutSeconds > 0
    ? `The Vertica query exceeded the configured timeout of ${timeoutSeconds} seconds.`
    : 'The Vertica query exceeded the configured timeout.';
}

function escapeVerticaIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function getVerticaTlsMode(config: VerticaConnectionConfig): 'disable' | 'require' | 'verify-full' {
  if (!config.settings.ssl) {
    return 'disable';
  }

  return (config.settings.verifyServerCertificate ?? true) ? 'verify-full' : 'require';
}

function buildClientConfig(config: VerticaConnectionConfig): Record<string, unknown> {
  return {
    host: config.settings.host,
    port: config.settings.port,
    database: trimOptional(config.settings.database),
    user: trimOptional(config.settings.user),
    password: trimOptional(config.password),
    tls_mode: getVerticaTlsMode(config),
    connectionTimeoutMillis: toTimeoutMs(config.settings.timeoutSeconds) || undefined,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    client_label: 'dbeagle',
  };
}

function buildMetadataRequest(
  connection: VerticaDatabaseConnection,
  sql: string,
  values?: readonly unknown[],
): VerticaBoundedQueryRequest {
  return {
    kind: 'bounded',
    sql,
    values,
    rowLimit: 10_000,
    purpose: 'metadata',
    timeoutSeconds: connection.config.settings.timeoutSeconds,
  };
}

function buildServerLocation(config: VerticaConnectionConfig): string {
  return `${config.settings.host}:${config.settings.port}`;
}

function buildHealthCheckSuccessMessage(
  config: VerticaConnectionConfig,
  result: VerticaHealthCheckResult,
): string {
  const location = buildServerLocation(config);
  const user = trimOptional(config.settings.user);
  const schema = trimOptional(config.settings.schema) ?? result.schema;

  if (user && schema) {
    return `Connection verified. Vertica is reachable at ${location} as ${user} in database ${result.database} with default schema ${schema}.`;
  }

  if (user) {
    return `Connection verified. Vertica is reachable at ${location} as ${user} in database ${result.database}.`;
  }

  if (schema) {
    return `Connection verified. Vertica is reachable at ${location} in database ${result.database} with default schema ${schema}.`;
  }

  return `Connection verified. Vertica is reachable at ${location} in database ${result.database}.`;
}

function normalizeVerticaQueryResult<Row = unknown>(
  result: VerticaQueryResult<Row> | readonly VerticaQueryResult<Row>[],
): VerticaQueryResult<Row> {
  if (Array.isArray(result)) {
    if (result.length !== 1) {
      throw new Error('Vertica returned multiple result sets, which DBeagle does not support yet.');
    }

    return result[0] ?? {
      rows: [],
      fields: [],
    };
  }

  return result as VerticaQueryResult<Row>;
}

function toColumns(fields: readonly VerticaField[] | undefined): QueryResult['columns'] {
  if (!fields) {
    return [];
  }

  return fields.map((field) => ({
    name: field.name,
  }));
}

function toQueryRow(row: unknown): QueryRow {
  if (Array.isArray(row)) {
    return [...row];
  }

  if (row && typeof row === 'object') {
    return Object.values(row as Record<string, unknown>);
  }

  return [row];
}

function toQueryRows(rows: readonly unknown[] | undefined): readonly QueryRow[] {
  if (!rows) {
    return [];
  }

  return rows.map((row) => toQueryRow(row));
}

function toQueryStats(rowCount: number, startedAt: number) {
  return {
    rowCount,
    executionTimeMs: Date.now() - startedAt,
  };
}

function isVerticaNullable(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 't' || normalized === 'true';
  }

  return false;
}

function createAsyncQueue() {
  const items: VerticaQueueItem[] = [];
  const waiters: Array<(item: VerticaQueueItem) => void> = [];

  return {
    push(item: VerticaQueueItem) {
      const waiter = waiters.shift();
      if (waiter) {
        waiter(item);
        return;
      }

      items.push(item);
    },
    shift(): Promise<VerticaQueueItem> {
      const item = items.shift();
      if (item) {
        return Promise.resolve(item);
      }

      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
  };
}

function createQueryLifecycle(
  abortSignal: AbortSignal | undefined,
  timeoutSeconds: number | undefined,
  cancelQuery: () => Promise<void>,
): VerticaQueryLifecycle {
  let cancelled = abortSignal?.aborted ?? false;
  let timedOut = false;
  let cancelRequested = false;
  let timeoutHandle: NodeJS.Timeout | undefined;
  let cancelListener: (() => void) | undefined;

  const requestCancellation = () => {
    if (cancelRequested) {
      return;
    }

    cancelRequested = true;
    void cancelQuery().catch(() => undefined);
  };

  if (abortSignal) {
    cancelListener = () => {
      cancelled = true;
      requestCancellation();
    };
    abortSignal.addEventListener('abort', cancelListener);

    if (abortSignal.aborted) {
      requestCancellation();
    }
  }

  if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      requestCancellation();
    }, timeoutSeconds * 1000);
  }

  return {
    get cancelled() {
      return cancelled;
    },
    get timedOut() {
      return timedOut;
    },
    dispose() {
      if (cancelListener) {
        abortSignal?.removeEventListener('abort', cancelListener);
      }
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    },
  };
}

function normalizeVerticaError(
  error: unknown,
  options: {
    readonly timeoutSeconds: number | undefined;
    readonly lifecycle?: Pick<VerticaQueryLifecycle, 'cancelled' | 'timedOut'>;
  },
): Error {
  if (options.lifecycle?.cancelled) {
    return new Error('The Vertica query was cancelled.');
  }

  if (options.lifecycle?.timedOut) {
    return new Error(formatTimeoutMessage(options.timeoutSeconds));
  }

  if (error instanceof DatabaseError) {
    const message = [error.message, error.detail, error.hint ? `Hint: ${error.hint}` : undefined]
      .filter(Boolean)
      .join(' ');
    return new Error(message || 'The Vertica query failed.');
  }

  if (error instanceof Error) {
    if (/query read timeout/i.test(error.message)) {
      return new Error(formatTimeoutMessage(options.timeoutSeconds));
    }

    return new Error(error.message || 'The Vertica query failed.');
  }

  return new Error('The Vertica query failed.');
}

async function safeEndClient(client: Client): Promise<void> {
  try {
    await client.end();
  } catch {
    return;
  }
}

async function connectVerticaClient(config: VerticaConnectionConfig): Promise<Client> {
  const client = new Client(buildClientConfig(config));
  await client.connect();
  return client;
}

async function runArrayQuery(
  client: Client,
  options: {
    readonly sql: string;
    readonly values?: readonly unknown[];
  },
): Promise<{
  readonly columns: QueryResult['columns'];
  readonly rows: readonly QueryRow[];
}> {
  const rawResult = await client.query<readonly unknown[]>({
    text: options.sql,
    values: options.values ? [...options.values] : undefined,
    rowMode: 'array',
  });
  const result = normalizeVerticaQueryResult(rawResult);
  return {
    columns: toColumns(result.fields),
    rows: toQueryRows(result.rows),
  };
}

async function validateConfiguredSchema(
  client: Client,
  database: string,
  schema: string,
): Promise<void> {
  const result = await runArrayQuery(client, {
    sql:
      'SELECT schema_name ' +
      'FROM v_catalog.schemata ' +
      'WHERE is_system_schema = false ' +
      'AND schema_name = ?',
    values: [schema],
  });

  if (result.rows.length === 0) {
    throw new Error(`Schema "${schema}" was not found in database "${database}".`);
  }
}

async function applySessionSettings(
  client: Client,
  state: VerticaRuntimeState,
): Promise<void> {
  if (!state.configuredSchema) {
    return;
  }

  await client.query(`SET SEARCH_PATH TO ${escapeVerticaIdentifier(state.configuredSchema)}`);
}

async function runHealthCheck(
  pool: VerticaConnectionPool,
  config: VerticaConnectionConfig,
): Promise<VerticaHealthCheckResult> {
  const managedClient = await pool.acquire();

  try {
    const result = await runArrayQuery(managedClient.client, {
      sql: 'SELECT CURRENT_DATABASE() AS database_name, CURRENT_SCHEMA() AS schema_name',
    });
    const database = typeof result.rows[0]?.[0] === 'string' ? result.rows[0][0] : undefined;
    const schema = typeof result.rows[0]?.[1] === 'string' ? result.rows[0][1] : undefined;
    if (!database) {
      throw new Error('The Vertica health check did not return the current database.');
    }

    const configuredSchema = trimOptional(config.settings.schema);
    if (configuredSchema) {
      await validateConfiguredSchema(managedClient.client, database, configuredSchema);
      await managedClient.client.query(`SET SEARCH_PATH TO ${escapeVerticaIdentifier(configuredSchema)}`);
      return {
        database,
        schema: configuredSchema,
      };
    }

    return {
      database,
      schema,
    };
  } finally {
    pool.release(managedClient);
  }
}

class VerticaConnectionPool {
  private readonly idleClients: ManagedVerticaClient[] = [];
  private readonly allClients = new Set<ManagedVerticaClient>();
  private readonly waiters: Array<{
    readonly resolve: (connection: ManagedVerticaClient) => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  private closed = false;

  constructor(
    private readonly config: VerticaConnectionConfig,
    private readonly maxSize = config.settings.maxPoolSize ?? 6,
  ) {}

  async acquire(): Promise<ManagedVerticaClient> {
    if (this.closed) {
      throw new Error('The Vertica connection pool has already been closed.');
    }

    while (this.idleClients.length > 0) {
      const client = this.idleClients.shift();
      if (client && !client.closed) {
        return client;
      }
    }

    if (this.allClients.size < this.maxSize) {
      return this.createClient();
    }

    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  release(connection: ManagedVerticaClient): void {
    if (this.closed || connection.closed) {
      this.handleClientClosed(connection);
      return;
    }

    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(connection);
      return;
    }

    this.idleClients.push(connection);
  }

  async destroy(connection: ManagedVerticaClient): Promise<void> {
    if (connection.closed) {
      this.handleClientClosed(connection);
      return;
    }

    connection.closed = true;
    this.handleClientClosed(connection);
    await safeEndClient(connection.client);
  }

  async close(): Promise<void> {
    this.closed = true;

    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(new Error('The Vertica connection pool was closed before a request could start.'));
    }

    const clients = [...this.allClients];
    this.idleClients.length = 0;
    this.allClients.clear();
    for (const client of clients) {
      client.closed = true;
      await safeEndClient(client.client);
    }
  }

  private async createClient(): Promise<ManagedVerticaClient> {
    const client = await connectVerticaClient(this.config);
    const managedClient: ManagedVerticaClient = {
      client,
      closed: false,
    };

    this.allClients.add(managedClient);

    const markClosed = () => {
      this.handleClientClosed(managedClient);
    };

    client.on('error', markClosed);
    client.on('end', markClosed);
    return managedClient;
  }

  private handleClientClosed(connection: ManagedVerticaClient): void {
    if (connection.closed) {
      const idleIndex = this.idleClients.indexOf(connection);
      if (idleIndex >= 0) {
        this.idleClients.splice(idleIndex, 1);
      }
      this.allClients.delete(connection);
      void this.pumpWaiters();
      return;
    }

    connection.closed = true;
    const idleIndex = this.idleClients.indexOf(connection);
    if (idleIndex >= 0) {
      this.idleClients.splice(idleIndex, 1);
    }
    this.allClients.delete(connection);
    void this.pumpWaiters();
  }

  private async pumpWaiters(): Promise<void> {
    if (this.closed) {
      return;
    }

    while (this.waiters.length > 0) {
      while (this.idleClients.length > 0) {
        const idleClient = this.idleClients.shift();
        if (!idleClient || idleClient.closed) {
          continue;
        }

        this.waiters.shift()?.resolve(idleClient);
        if (this.waiters.length === 0) {
          return;
        }
      }

      if (this.allClients.size >= this.maxSize) {
        return;
      }

      const waiter = this.waiters.shift();
      if (!waiter) {
        return;
      }

      try {
        waiter.resolve(await this.createClient());
      } catch (error) {
        waiter.reject(error);
      }
    }
  }
}

export class VerticaDriver implements DatabaseDriver {
  readonly id = 'vertica' as const;
  readonly displayName = 'Vertica';
  readonly features = {
    supportsCancellation: true,
  } as const;

  private readonly runtimeStates = new Map<string, VerticaRuntimeState>();
  private readonly inFlightConnections = new Map<string, Promise<DatabaseConnection>>();
  private readonly activeQueries = new Map<string, ActiveVerticaQuery>();

  buildLimitedSql(sql: string, rowLimit: number): string {
    return buildLimitedSql(this.id, sql, rowLimit);
  }

  buildTablePreviewSql(table: TableReference, rowLimit: number): string {
    return buildTablePreviewSql(this.id, table, rowLimit);
  }

  async connect(config: ConnectionConfig): Promise<DatabaseConnection> {
    const inFlightConnection = this.inFlightConnections.get(config.id);
    if (inFlightConnection) {
      return inFlightConnection;
    }

    const connectionPromise = this.connectInternal(config).finally(() => {
      if (this.inFlightConnections.get(config.id) === connectionPromise) {
        this.inFlightConnections.delete(config.id);
      }
    });

    this.inFlightConnections.set(config.id, connectionPromise);
    return connectionPromise;
  }

  async disconnect(connection: DatabaseConnection): Promise<void> {
    await this.destroyRuntimeState(connection.id);
  }

  async testConnection(config: ConnectionConfig): Promise<DriverHealthStatus> {
    const verticaConfig = requireVerticaConnectionConfig(config);
    const pool = new VerticaConnectionPool(verticaConfig, 1);

    try {
      const result = await runHealthCheck(pool, verticaConfig);
      return {
        ok: true,
        message: buildHealthCheckSuccessMessage(verticaConfig, result),
      };
    } catch (error) {
      return {
        ok: false,
        message: normalizeVerticaError(error, {
          timeoutSeconds: verticaConfig.settings.timeoutSeconds,
        }).message,
      };
    } finally {
      await pool.close().catch(() => undefined);
    }
  }

  async execute(connection: DatabaseConnection, request: BoundedQueryRequest): Promise<QueryResult> {
    const state = this.requireRuntimeState(connection);
    const resolvedRequest =
      request.purpose === 'preview' || request.purpose === 'chart'
        ? {
            ...request,
            sql: this.buildLimitedSql(request.sql, request.rowLimit),
          }
        : request;

    return this.runBoundedQuery(state, resolvedRequest);
  }

  async *stream(connection: DatabaseConnection, request: StreamQueryRequest): AsyncIterable<QueryResultPage> {
    const state = this.requireRuntimeState(connection);
    const managedClient = await state.pool.acquire();
    const queryId = randomUUID();
    const startedAt = Date.now();
    const queue = createAsyncQueue();
    let lifecycle: VerticaQueryLifecycle | undefined;
    let completed = false;
    let settled = false;
    let destroyClient = false;
    let transportPaused = false;

    this.activeQueries.set(queryId, {
      state,
      managedClient,
    });

    try {
      let columns: QueryResult['columns'] = [];
      let pageNumber = 0;
      let emittedRowCount = 0;
      let currentPage: QueryRow[] = [];
      let readyPage: QueryRow[] | undefined;

      const pauseTransport = () => {
        if (transportPaused) {
          return;
        }

        const stream = managedClient.client.connection.stream;
        if (!stream?.pause || !stream.resume) {
          return;
        }

        stream.pause();
        transportPaused = true;
      };

      const resumeTransport = () => {
        if (!transportPaused) {
          return;
        }

        managedClient.client.connection.stream!.resume?.();
        transportPaused = false;
      };

      const enqueuePage = (rows: readonly QueryRow[], isLast: boolean, resume?: () => void) => {
        emittedRowCount += rows.length;
        queue.push({
          kind: 'page',
          page: {
            columns,
            rows,
            pageNumber,
            isLast,
            queryId,
            stats: toQueryStats(emittedRowCount, startedAt),
          },
          resume,
        });
        pageNumber += 1;
        if (isLast) {
          queue.push({ kind: 'done' });
        }
      };

      const finishWithError = (error: unknown) => {
        if (completed) {
          return;
        }

        settled = true;
        completed = true;
        queue.push({
          kind: 'error',
          error: normalizeVerticaError(error, {
            timeoutSeconds: request.timeoutSeconds,
            lifecycle,
          }),
        });
      };

      const finishWithSuccess = (rawResult: VerticaQueryResult<readonly unknown[]> | readonly VerticaQueryResult<readonly unknown[]>[]) => {
        if (completed) {
          return;
        }

        settled = true;
        completed = true;
        const result = normalizeVerticaQueryResult(rawResult);
        if (columns.length === 0) {
          columns = toColumns(result.fields);
        }

        if (readyPage) {
          enqueuePage(readyPage, currentPage.length === 0);
          if (currentPage.length > 0) {
            enqueuePage(currentPage, true);
          }
          return;
        }

        if (currentPage.length > 0) {
          enqueuePage(currentPage, true);
          return;
        }

        enqueuePage([], true);
      };

      await applySessionSettings(managedClient.client, state);
      lifecycle = createQueryLifecycle(
        request.abortSignal,
        request.timeoutSeconds,
        async () => this.cancel(connection, queryId),
      );

      const query = new VerticaQuery<readonly unknown[]>({
        text: request.sql,
        rowMode: 'array',
      });

      query.on('row', (row, result) => {
        if (completed) {
          return;
        }

        if (columns.length === 0) {
          columns = toColumns((result as VerticaQueryResult<readonly unknown[]>).fields);
        }

        currentPage.push(toQueryRow(row));

        if (currentPage.length < request.pageSize) {
          return;
        }

        if (readyPage) {
          pauseTransport();
          const pageToEmit = readyPage;
          readyPage = currentPage;
          currentPage = [];
          enqueuePage(pageToEmit, false, resumeTransport);
          return;
        }

        readyPage = currentPage;
        currentPage = [];
      });
      query.once('error', (error) => {
        finishWithError(error);
      });
      query.once('end', (result) => {
        finishWithSuccess(result as VerticaQueryResult<readonly unknown[]> | readonly VerticaQueryResult<readonly unknown[]>[]);
      });

      managedClient.client.query(query);

      while (true) {
        const item = await queue.shift();
        if (item.kind === 'error') {
          destroyClient = true;
          throw item.error;
        }

        if (item.kind === 'done') {
          return;
        }

        yield item.page!;
        item.resume?.();
      }
    } finally {
      lifecycle?.dispose();
      this.activeQueries.delete(queryId);

      if (!settled && !managedClient.closed) {
        destroyClient = true;
      }

      if (!destroyClient && transportPaused && !managedClient.closed) {
        managedClient.client.connection.stream?.resume?.();
        transportPaused = false;
      }

      if (destroyClient && !managedClient.closed) {
        await state.pool.destroy(managedClient).catch(() => undefined);
      } else {
        state.pool.release(managedClient);
      }
    }
  }

  async cancel(_connection: DatabaseConnection, queryId: string): Promise<void> {
    const activeQuery = this.activeQueries.get(queryId);
    if (!activeQuery || activeQuery.managedClient.closed) {
      return;
    }

    await activeQuery.state.pool.destroy(activeQuery.managedClient);
  }

  async getCatalogs(connection: DatabaseConnection): Promise<readonly CatalogInfo[]> {
    const state = this.requireRuntimeState(connection);
    return [{ name: state.resolvedDatabase }];
  }

  async getSchemas(connection: DatabaseConnection, catalog: string): Promise<readonly SchemaInfo[]> {
    const state = this.requireRuntimeState(connection);
    if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        'SELECT schema_name ' +
          'FROM v_catalog.schemata ' +
          'WHERE is_system_schema = false ' +
          'ORDER BY schema_name',
      ),
    );

    return result.rows.flatMap((row) => {
      const name = typeof row[0] === 'string' ? row[0] : undefined;
      return name ? [{ catalog: state.resolvedDatabase, name }] : [];
    });
  }

  async getTables(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]> {
    const state = this.requireRuntimeState(connection);
    if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        'SELECT table_name, relation_type ' +
          'FROM (' +
          "  SELECT table_name, 'table' AS relation_type " +
          '  FROM v_catalog.tables ' +
          '  WHERE table_schema = ? ' +
          '  AND is_system_table = false ' +
          '  AND is_temp_table = false ' +
          '  UNION ALL ' +
          "  SELECT table_name, 'view' AS relation_type " +
          '  FROM v_catalog.views ' +
          '  WHERE table_schema = ? ' +
          '  AND is_system_view = false' +
          ') relations ' +
          'ORDER BY table_name',
        [schema, schema],
      ),
    );

    return result.rows.flatMap((row) => {
      const name = typeof row[0] === 'string' ? row[0] : undefined;
      if (!name) {
        return [];
      }

      return [
        {
          catalog: state.resolvedDatabase,
          schema,
          name,
          type: String(row[1]).toLowerCase() === 'view' ? 'view' : 'table',
        },
      ];
    });
  }

  async getSchemaColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly ColumnInfo[]> {
    const state = this.requireRuntimeState(connection);
    if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        'SELECT table_name, column_name, data_type, is_nullable ' +
          'FROM v_catalog.columns ' +
          'WHERE table_schema = ? ' +
          'AND is_system_table = false ' +
          'ORDER BY table_name, ordinal_position',
        [schema],
      ),
    );

    return result.rows.flatMap((row) => {
      const table = typeof row[0] === 'string' ? row[0] : undefined;
      const name = typeof row[1] === 'string' ? row[1] : undefined;
      const type = typeof row[2] === 'string' ? row[2] : undefined;
      if (!table || !name || !type) {
        return [];
      }

      return [
        {
          catalog: state.resolvedDatabase,
          schema,
          table,
          name,
          type,
          nullable: isVerticaNullable(row[3]),
        },
      ];
    });
  }

  async getColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
    table: string,
  ): Promise<readonly ColumnInfo[]> {
    const state = this.requireRuntimeState(connection);
    if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        'SELECT column_name, data_type, is_nullable ' +
          'FROM v_catalog.columns ' +
          'WHERE table_schema = ? ' +
          'AND table_name = ? ' +
          'AND is_system_table = false ' +
          'ORDER BY ordinal_position',
        [schema, table],
      ),
    );

    return result.rows.flatMap((row) => {
      const name = typeof row[0] === 'string' ? row[0] : undefined;
      const type = typeof row[1] === 'string' ? row[1] : undefined;
      if (!name || !type) {
        return [];
      }

      return [
        {
          catalog: state.resolvedDatabase,
          schema,
          table,
          name,
          type,
          nullable: isVerticaNullable(row[2]),
        },
      ];
    });
  }

  private async runBoundedQuery(
    state: VerticaRuntimeState,
    request: VerticaBoundedQueryRequest,
  ): Promise<QueryResult> {
    const managedClient = await state.pool.acquire();
    const startedAt = Date.now();
    const queryId = randomUUID();
    let lifecycle: VerticaQueryLifecycle | undefined;
    let destroyClient = false;

    this.activeQueries.set(queryId, {
      state,
      managedClient,
    });

    try {
      await applySessionSettings(managedClient.client, state);
      lifecycle = createQueryLifecycle(undefined, request.timeoutSeconds, async () => this.cancel(state.connection, queryId));
      const result = await runArrayQuery(managedClient.client, {
        sql: request.sql,
        values: request.values,
      });
      if (lifecycle.cancelled) {
        throw new Error('The Vertica query was cancelled.');
      }
      if (lifecycle.timedOut) {
        throw new Error(formatTimeoutMessage(request.timeoutSeconds));
      }

      const rows = result.rows.slice(0, request.rowLimit);
      const stats = toQueryStats(rows.length, startedAt);
      return {
        columns: result.columns,
        rows,
        rowCount: rows.length,
        executionTimeMs: stats.executionTimeMs,
        queryId,
        truncated: result.rows.length > request.rowLimit,
        stats,
      };
    } catch (error) {
      if (lifecycle?.cancelled || lifecycle?.timedOut) {
        destroyClient = true;
      }

      throw normalizeVerticaError(error, {
        timeoutSeconds: request.timeoutSeconds,
        lifecycle,
      });
    } finally {
      lifecycle?.dispose();
      this.activeQueries.delete(queryId);
      if (destroyClient && !managedClient.closed) {
        await state.pool.destroy(managedClient).catch(() => undefined);
      } else {
        state.pool.release(managedClient);
      }
    }
  }

  private async destroyRuntimeState(connectionId: string): Promise<void> {
    const state = this.runtimeStates.get(connectionId);
    if (!state) {
      return;
    }

    this.runtimeStates.delete(connectionId);
    await state.pool.close().catch(() => undefined);
  }

  private async connectInternal(config: ConnectionConfig): Promise<DatabaseConnection> {
    const verticaConfig = requireVerticaConnectionConfig(config);
    const pool = new VerticaConnectionPool(verticaConfig);

    try {
      const healthCheck = await runHealthCheck(pool, verticaConfig);
      const connection: VerticaDatabaseConnection = {
        id: config.id,
        driver: this.id,
        config: verticaConfig,
        connectedAt: new Date().toISOString(),
      };
      const state: VerticaRuntimeState = {
        pool,
        connection,
        resolvedDatabase: healthCheck.database,
        resolvedSchema: healthCheck.schema,
        configuredSchema: trimOptional(verticaConfig.settings.schema),
      };

      this.runtimeStates.set(connection.id, state);
      return connection;
    } catch (error) {
      await pool.close().catch(() => undefined);
      throw normalizeVerticaError(error, {
        timeoutSeconds: verticaConfig.settings.timeoutSeconds,
      });
    }
  }

  private requireRuntimeState(connection: DatabaseConnection): VerticaRuntimeState {
    const verticaConnection = requireVerticaDatabaseConnection(connection);
    const state = this.runtimeStates.get(verticaConnection.id);
    if (!state) {
      throw new Error(`No runtime state was found for Vertica connection ${verticaConnection.id}.`);
    }

    return state;
  }
}
