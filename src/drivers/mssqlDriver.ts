import { randomUUID } from 'node:crypto';

import {
  Connection,
  ConnectionError,
  Request,
  RequestError,
  type ConnectionConfiguration,
} from 'tedious';

import {
  DEFAULT_MSSQL_MAX_POOL_SIZE,
  DEFAULT_MSSQL_TRUST_SERVER_CERTIFICATE,
} from '../types/connections';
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

type MssqlConnectionConfig = Extract<ConnectionConfig, { readonly driver: 'mssql' }>;
type MssqlDatabaseConnection = DatabaseConnection & {
  readonly driver: 'mssql';
  readonly config: MssqlConnectionConfig;
};

type TediousColumnMetadata = {
  readonly colName: string;
  readonly type?: {
    readonly name?: string;
  };
};

type TediousRowColumn = {
  readonly metadata?: {
    readonly type?: {
      readonly name?: string;
    };
  };
  readonly value: unknown;
};

interface ManagedMssqlConnection {
  readonly connection: Connection;
  closed: boolean;
}

interface MssqlRuntimeState {
  readonly pool: MssqlConnectionPool;
  readonly connection: MssqlDatabaseConnection;
  readonly resolvedDatabase: string;
  readonly resolvedSchema?: string;
  readonly configuredDatabase?: string;
  readonly configuredSchema?: string;
}

interface MssqlHealthCheckResult {
  readonly database: string;
  readonly schema?: string;
}

interface MssqlQueryLifecycle {
  readonly cancelled: boolean;
  dispose(): void;
}

interface ActiveMssqlQuery {
  readonly state: MssqlRuntimeState;
  readonly pooledConnection: ManagedMssqlConnection;
}

interface MssqlBoundedQueryRequest extends BoundedQueryRequest {
  readonly metadataQuery?: boolean;
}

interface MssqlQueueItem {
  readonly kind: 'page' | 'done' | 'error';
  readonly page?: QueryResultPage;
  readonly error?: Error;
  readonly resume?: () => void;
}

function requireMssqlConnectionConfig(config: ConnectionConfig): MssqlConnectionConfig {
  if (config.driver !== 'mssql') {
    throw new Error(`Expected a SQL Server connection config, received '${config.driver}'.`);
  }

  return config;
}

function requireMssqlDatabaseConnection(connection: DatabaseConnection): MssqlDatabaseConnection {
  if (connection.driver !== 'mssql' || connection.config.driver !== 'mssql') {
    throw new Error(`Expected a SQL Server runtime connection, received '${connection.driver}'.`);
  }

  return connection as MssqlDatabaseConnection;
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
    ? `The SQL Server query exceeded the configured timeout of ${timeoutSeconds} seconds.`
    : 'The SQL Server query exceeded the configured timeout.';
}

function escapeSqlStringLiteral(value: string): string {
  return `N'${value.replaceAll("'", "''")}'`;
}

function escapeSqlServerIdentifier(value: string): string {
  return `[${value.replaceAll(']', ']]')}]`;
}

function flattenErrors(error: unknown): readonly unknown[] {
  if (error instanceof Error && error.cause !== undefined) {
    return [error, ...flattenErrors(error.cause)];
  }

  if (error instanceof AggregateError) {
    return error.errors.flatMap((entry) => flattenErrors(entry));
  }

  if (error && typeof error === 'object') {
    const candidate = error as { readonly errors?: unknown };
    if (Array.isArray(candidate.errors) && candidate.errors.length > 0) {
      return candidate.errors.flatMap((entry) => flattenErrors(entry));
    }
  }

  return [error];
}

function collectErrorMessage(error: unknown): string | undefined {
  return error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : undefined;
}

function normalizeMssqlError(
  error: unknown,
  options: {
    readonly timeoutSeconds: number | undefined;
    readonly lifecycle?: Pick<MssqlQueryLifecycle, 'cancelled'>;
  },
): Error {
  if (options.lifecycle?.cancelled) {
    return new Error('The SQL Server query was cancelled.');
  }

  const flattened = flattenErrors(error);
  const requestError = flattened.find((entry): entry is RequestError => entry instanceof RequestError);

  if (requestError?.code === 'ECANCEL') {
    return new Error('The SQL Server query was cancelled.');
  }

  if (requestError?.code === 'ETIMEOUT') {
    return new Error(formatTimeoutMessage(options.timeoutSeconds));
  }

  const connectionError = flattened.find((entry): entry is ConnectionError => entry instanceof ConnectionError);
  const messages = [...new Set(flattened.map((entry) => collectErrorMessage(entry)).filter((value) => value !== undefined))];
  const normalized = new Error(
    messages[0] ??
      requestError?.message ??
      connectionError?.message ??
      (error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : 'The SQL Server query failed.'),
  ) as Error & {
    queryLocation?: { readonly line: number; readonly column: number };
  };

  const lineNumber = requestError?.lineNumber;
  if (lineNumber !== undefined && Number.isInteger(lineNumber) && lineNumber > 0) {
    normalized.queryLocation = {
      line: lineNumber,
      column: 1,
    };
  }

  return normalized;
}

function buildTediousConfig(config: MssqlConnectionConfig): ConnectionConfiguration {
  const timeoutMs = toTimeoutMs(config.settings.timeoutSeconds);
  const trustServerCertificate = config.settings.ssl
    ? (config.settings.trustServerCertificate ?? DEFAULT_MSSQL_TRUST_SERVER_CERTIFICATE)
    : false;

  return {
    server: config.settings.host,
    authentication: {
      type: 'default',
      options: {
        userName: trimOptional(config.settings.user),
        password: trimOptional(config.password),
      },
    },
    options: {
      port: config.settings.port,
      database: trimOptional(config.settings.database),
      encrypt: config.settings.ssl,
      trustServerCertificate,
      serverName: config.settings.host,
      connectTimeout: timeoutMs || undefined,
      requestTimeout: timeoutMs,
      rowCollectionOnDone: false,
      rowCollectionOnRequestCompletion: false,
      useColumnNames: false,
      appName: 'dbeagle',
    },
  };
}

function buildMetadataRequest(
  connection: MssqlDatabaseConnection,
  sql: string,
): MssqlBoundedQueryRequest {
  return {
    kind: 'bounded',
    sql,
    rowLimit: 10_000,
    purpose: 'metadata',
    timeoutSeconds: connection.config.settings.timeoutSeconds,
    metadataQuery: true,
  };
}

function buildServerLocation(config: MssqlConnectionConfig): string {
  return `${config.settings.host}:${config.settings.port}`;
}

function buildHealthCheckSuccessMessage(
  config: MssqlConnectionConfig,
  result: MssqlHealthCheckResult,
): string {
  const location = buildServerLocation(config);
  const user = trimOptional(config.settings.user);
  const schema = trimOptional(config.settings.schema) ?? result.schema;

  if (user && schema) {
    return `Connection verified. SQL Server is reachable at ${location} as ${user} in database ${result.database} with default schema ${schema}.`;
  }

  if (user) {
    return `Connection verified. SQL Server is reachable at ${location} as ${user} in database ${result.database}.`;
  }

  if (schema) {
    return `Connection verified. SQL Server is reachable at ${location} in database ${result.database} with default schema ${schema}.`;
  }

  return `Connection verified. SQL Server is reachable at ${location} in database ${result.database}.`;
}

function toColumns(columns: readonly TediousColumnMetadata[] | undefined): QueryResult['columns'] {
  if (!columns) {
    return [];
  }

  return columns.map((column) => ({
    name: column.colName,
    type: column.type?.name?.toLowerCase(),
  }));
}

function toQueryRow(columns: readonly TediousRowColumn[] | unknown): QueryRow {
  if (!Array.isArray(columns)) {
    return [columns];
  }

  return columns.map((column) =>
    column && typeof column === 'object' && 'value' in column
      ? (column as TediousRowColumn).value
      : column,
  );
}

function toQueryStats(rowCount: number, startedAt: number) {
  return {
    rowCount,
    executionTimeMs: Date.now() - startedAt,
  };
}

function createAsyncQueue() {
  const items: MssqlQueueItem[] = [];
  const waiters: Array<(item: MssqlQueueItem) => void> = [];

  return {
    push(item: MssqlQueueItem) {
      const waiter = waiters.shift();
      if (waiter) {
        waiter(item);
        return;
      }

      items.push(item);
    },
    shift(): Promise<MssqlQueueItem> {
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
  cancelQuery: () => Promise<void>,
): MssqlQueryLifecycle {
  let cancelled = abortSignal?.aborted ?? false;
  let cancelListener: (() => void) | undefined;
  let cancelRequested = false;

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

  return {
    get cancelled() {
      return cancelled;
    },
    dispose() {
      if (cancelListener) {
        abortSignal?.removeEventListener('abort', cancelListener);
      }
    },
  };
}

async function connectTediousConnection(config: MssqlConnectionConfig): Promise<Connection> {
  const connection = new Connection(buildTediousConfig(config));

  await new Promise<void>((resolve, reject) => {
    connection.connect((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });

  return connection;
}

class MssqlConnectionPool {
  private readonly idleConnections: ManagedMssqlConnection[] = [];
  private readonly allConnections = new Set<ManagedMssqlConnection>();
  private readonly waiters: Array<{
    readonly resolve: (connection: ManagedMssqlConnection) => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  private closed = false;

  constructor(
    private readonly config: MssqlConnectionConfig,
    private readonly maxSize = config.settings.maxPoolSize ?? DEFAULT_MSSQL_MAX_POOL_SIZE,
  ) {}

  async acquire(): Promise<ManagedMssqlConnection> {
    if (this.closed) {
      throw new Error('The SQL Server connection pool has already been closed.');
    }

    while (this.idleConnections.length > 0) {
      const connection = this.idleConnections.shift();
      if (connection && !connection.closed) {
        return connection;
      }
    }

    if (this.allConnections.size < this.maxSize) {
      return this.createConnection();
    }

    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  release(connection: ManagedMssqlConnection): void {
    if (this.closed || connection.closed) {
      this.handleConnectionClosed(connection);
      return;
    }

    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(connection);
      return;
    }

    this.idleConnections.push(connection);
  }

  async close(): Promise<void> {
    this.closed = true;

    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(new Error('The SQL Server connection pool was closed before a request could start.'));
    }

    const connections = [...this.allConnections];
    this.idleConnections.length = 0;
    this.allConnections.clear();
    for (const connection of connections) {
      connection.closed = true;
      connection.connection.close();
    }
  }

  private async createConnection(): Promise<ManagedMssqlConnection> {
    const tediousConnection = await connectTediousConnection(this.config);
    const managedConnection: ManagedMssqlConnection = {
      connection: tediousConnection,
      closed: false,
    };

    this.allConnections.add(managedConnection);

    const markClosed = () => {
      this.handleConnectionClosed(managedConnection);
    };

    tediousConnection.on('error', markClosed);
    tediousConnection.on('end', markClosed);
    return managedConnection;
  }

  private handleConnectionClosed(connection: ManagedMssqlConnection): void {
    if (connection.closed) {
      return;
    }

    connection.closed = true;
    const idleIndex = this.idleConnections.indexOf(connection);
    if (idleIndex >= 0) {
      this.idleConnections.splice(idleIndex, 1);
    }
    this.allConnections.delete(connection);
    void this.pumpWaiters();
  }

  private async pumpWaiters(): Promise<void> {
    if (this.closed) {
      return;
    }

    while (this.waiters.length > 0) {
      while (this.idleConnections.length > 0) {
        const idleConnection = this.idleConnections.shift();
        if (!idleConnection || idleConnection.closed) {
          continue;
        }

        this.waiters.shift()?.resolve(idleConnection);
        if (this.waiters.length === 0) {
          return;
        }
      }

      if (this.allConnections.size >= this.maxSize) {
        return;
      }

      const waiter = this.waiters.shift();
      if (!waiter) {
        return;
      }

      try {
        waiter.resolve(await this.createConnection());
      } catch (error) {
        waiter.reject(error);
      }
    }
  }
}

async function runHealthCheck(
  pool: MssqlConnectionPool,
  config: MssqlConnectionConfig,
): Promise<MssqlHealthCheckResult> {
  const pooledConnection = await pool.acquire();

  try {
    const result = await executeRequest(pooledConnection.connection, {
      sql:
        "SELECT DB_NAME() AS database_name, COALESCE(SCHEMA_NAME(), N'dbo') AS schema_name",
      timeoutSeconds: config.settings.timeoutSeconds,
    });

    const database = typeof result.rows[0]?.[0] === 'string' ? result.rows[0][0] : undefined;
    const schema = typeof result.rows[0]?.[1] === 'string' ? result.rows[0][1] : undefined;
    if (!database) {
      throw new Error('The SQL Server health check did not return the current database.');
    }

    const configuredSchema = trimOptional(config.settings.schema);
    if (configuredSchema) {
      const schemaResult = await executeRequest(pooledConnection.connection, {
        sql:
          `SELECT schema_name ` +
          `FROM ${escapeSqlServerIdentifier(database)}.information_schema.schemata ` +
          `WHERE schema_name = ${escapeSqlStringLiteral(configuredSchema)}`,
        timeoutSeconds: config.settings.timeoutSeconds,
      });

      if (schemaResult.rows.length === 0) {
        throw new Error(`Schema "${configuredSchema}" was not found in database "${database}".`);
      }
    }

    return {
      database,
      schema: configuredSchema ?? schema,
    };
  } finally {
    pool.release(pooledConnection);
  }
}

async function executeRequest(
  connection: Connection,
  options: {
    readonly sql: string;
    readonly timeoutSeconds: number | undefined;
  },
): Promise<{
  readonly columns: QueryResult['columns'];
  readonly rows: readonly QueryRow[];
}> {
  return new Promise((resolve, reject) => {
    let columns: QueryResult['columns'] = [];
    const rows: QueryRow[] = [];
    let resultSetCount = 0;
    let settled = false;
    const request = new Request(options.sql, (error) => {
      if (settled) {
        return;
      }

      if (error) {
        settled = true;
        reject(error);
        return;
      }

      settled = true;
      resolve({
        columns,
        rows,
      });
    });

    const finishError = (error: unknown) => {
      if (settled) {
        return;
      }

      settled = true;
      reject(error);
    };

    request.on('columnMetadata', (metadata) => {
      resultSetCount += 1;
      if (resultSetCount > 1) {
        finishError(new Error('SQL Server returned multiple result sets, which DBeagle does not support yet.'));
        request.cancel();
        return;
      }

      columns = toColumns(Array.isArray(metadata) ? metadata as readonly TediousColumnMetadata[] : Object.values(metadata));
    });

    request.on('row', (row) => {
      rows.push(toQueryRow(row));
    });

    request.on('error', (error) => {
      finishError(error);
    });

    request.setTimeout(toTimeoutMs(options.timeoutSeconds));
    connection.execSql(request);
  });
}

export class MssqlDriver implements DatabaseDriver {
  readonly id = 'mssql' as const;
  readonly displayName = 'Microsoft SQL Server';
  readonly features = {
    supportsCancellation: true,
  } as const;

  private readonly runtimeStates = new Map<string, MssqlRuntimeState>();
  private readonly inFlightConnections = new Map<string, Promise<DatabaseConnection>>();
  private readonly activeQueries = new Map<string, ActiveMssqlQuery>();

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
    const mssqlConfig = requireMssqlConnectionConfig(config);
    const pool = new MssqlConnectionPool(mssqlConfig, 1);

    try {
      const result = await runHealthCheck(pool, mssqlConfig);
      return {
        ok: true,
        message: buildHealthCheckSuccessMessage(mssqlConfig, result),
      };
    } catch (error) {
      return {
        ok: false,
        message: normalizeMssqlError(error, {
          timeoutSeconds: mssqlConfig.settings.timeoutSeconds,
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
    const pooledConnection = await state.pool.acquire();
    const queryId = randomUUID();
    const startedAt = Date.now();
    const queue = createAsyncQueue();
    let lifecycle: MssqlQueryLifecycle | undefined;
    let completed = false;
    let requestHandle: Request | undefined;
    let requestStarted = false;
    let requestSettled = false;
    let resolveRequestSettled = () => undefined;
    let cancelRequested = false;
    let cancelActiveRequest = async () => undefined;
    const requestSettledPromise = new Promise<void>((resolve) => {
      resolveRequestSettled = () => {
        if (requestSettled) {
          return;
        }

        requestSettled = true;
        resolve();
      };
    });

    this.activeQueries.set(queryId, {
      state,
      pooledConnection,
    });

    try {
      let columns: QueryResult['columns'] = [];
      let resultSetCount = 0;
      let pageNumber = 0;
      let emittedRowCount = 0;
      let currentPage: QueryRow[] = [];
      let readyPage: QueryRow[] | undefined;
      cancelActiveRequest = async () => {
        if (cancelRequested || !requestStarted || pooledConnection.closed) {
          return;
        }

        cancelRequested = true;
        await this.cancel(connection, queryId);
      };

      requestHandle = new Request(request.sql, (error) => {
        resolveRequestSettled();
        if (completed) {
          return;
        }

        if (error) {
          finishWithError(error);
          return;
        }

        completed = true;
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
      });

      const enqueuePage = (
        rows: readonly QueryRow[],
        isLast: boolean,
        resume?: () => void,
      ) => {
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

        completed = true;
        queue.push({
          kind: 'error',
          error: normalizeMssqlError(error, {
            timeoutSeconds: request.timeoutSeconds,
            lifecycle,
          }),
        });
      };

      lifecycle = createQueryLifecycle(
        request.abortSignal,
        async () => {
          await cancelActiveRequest();
        },
      );

      requestHandle.on('columnMetadata', (metadata) => {
        resultSetCount += 1;
        if (resultSetCount > 1) {
          finishWithError(new Error('SQL Server returned multiple result sets, which DBeagle does not support yet.'));
          void cancelActiveRequest().catch(() => undefined);
          return;
        }

        columns = toColumns(Array.isArray(metadata) ? metadata as readonly TediousColumnMetadata[] : Object.values(metadata));
      });

      requestHandle.on('row', (row) => {
        if (completed) {
          return;
        }

        currentPage.push(toQueryRow(row));

        if (currentPage.length < request.pageSize) {
          return;
        }

        if (readyPage) {
          requestHandle?.pause();
          const pageToEmit = readyPage;
          readyPage = currentPage;
          currentPage = [];
          enqueuePage(pageToEmit, false, () => requestHandle?.resume());
          return;
        }

        readyPage = currentPage;
        currentPage = [];
      });

      requestHandle.on('error', (error) => {
        finishWithError(error);
      });

      requestHandle.setTimeout(toTimeoutMs(request.timeoutSeconds));
      requestStarted = true;
      pooledConnection.connection.execSql(requestHandle);
      if (lifecycle.cancelled) {
        void cancelActiveRequest().catch(() => undefined);
      }

      while (true) {
        const item = await queue.shift();
        if (item.kind === 'error') {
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
      if (!requestSettled && requestStarted && !pooledConnection.closed) {
        await cancelActiveRequest().catch(() => undefined);
        await requestSettledPromise;
      }
      this.activeQueries.delete(queryId);
      state.pool.release(pooledConnection);
    }
  }

  async cancel(_connection: DatabaseConnection, queryId: string): Promise<void> {
    const activeQuery = this.activeQueries.get(queryId);
    if (!activeQuery || activeQuery.pooledConnection.closed) {
      return;
    }

    activeQuery.pooledConnection.connection.cancel();
  }

  async getCatalogs(connection: DatabaseConnection): Promise<readonly CatalogInfo[]> {
    const state = this.requireRuntimeState(connection);
    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        'SELECT name FROM sys.databases WHERE state_desc = N\'ONLINE\' AND HAS_DBACCESS(name) = 1 ORDER BY name',
      ),
    );

    return result.rows.flatMap((row) => {
      const name = typeof row[0] === 'string' ? row[0] : undefined;
      return name ? [{ name }] : [];
    });
  }

  async getSchemas(connection: DatabaseConnection, catalog: string): Promise<readonly SchemaInfo[]> {
    const state = this.requireRuntimeState(connection);
    if (catalog.trim().length === 0) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        `SELECT schema_name ` +
          `FROM ${escapeSqlServerIdentifier(catalog)}.information_schema.schemata ` +
          'ORDER BY schema_name',
      ),
    );

    return result.rows.flatMap((row) => {
      const name = typeof row[0] === 'string' ? row[0] : undefined;
      return name ? [{ catalog, name }] : [];
    });
  }

  async getTables(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]> {
    const state = this.requireRuntimeState(connection);
    if (catalog.trim().length === 0 || schema.trim().length === 0) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        `SELECT table_name, table_type ` +
          `FROM ${escapeSqlServerIdentifier(catalog)}.information_schema.tables ` +
          `WHERE table_schema = ${escapeSqlStringLiteral(schema)} ` +
          `AND table_type IN (N'BASE TABLE', N'VIEW') ` +
          'ORDER BY table_name',
      ),
    );

    return result.rows.flatMap((row) => {
      const name = typeof row[0] === 'string' ? row[0] : undefined;
      if (!name) {
        return [];
      }

      return [
        {
          catalog,
          schema,
          name,
          type: String(row[1]).toUpperCase() === 'VIEW' ? 'view' : 'table',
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
    if (catalog.trim().length === 0 || schema.trim().length === 0) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        `SELECT table_name, column_name, data_type, is_nullable ` +
          `FROM ${escapeSqlServerIdentifier(catalog)}.information_schema.columns ` +
          `WHERE table_schema = ${escapeSqlStringLiteral(schema)} ` +
          'ORDER BY table_name, ordinal_position',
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
          catalog,
          schema,
          table,
          name,
          type,
          nullable: String(row[3]).toUpperCase() === 'YES',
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
    if (catalog.trim().length === 0 || schema.trim().length === 0 || table.trim().length === 0) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        `SELECT column_name, data_type, is_nullable ` +
          `FROM ${escapeSqlServerIdentifier(catalog)}.information_schema.columns ` +
          `WHERE table_schema = ${escapeSqlStringLiteral(schema)} ` +
          `AND table_name = ${escapeSqlStringLiteral(table)} ` +
          'ORDER BY ordinal_position',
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
          catalog,
          schema,
          table,
          name,
          type,
          nullable: String(row[2]).toUpperCase() === 'YES',
        },
      ];
    });
  }

  private async runBoundedQuery(
    state: MssqlRuntimeState,
    request: MssqlBoundedQueryRequest,
  ): Promise<QueryResult> {
    const pooledConnection = await state.pool.acquire();
    const startedAt = Date.now();
    const queryId = randomUUID();

    this.activeQueries.set(queryId, {
      state,
      pooledConnection,
    });

    try {
      const result = await executeRequest(pooledConnection.connection, {
        sql: request.sql,
        timeoutSeconds: request.timeoutSeconds,
      });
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
      throw normalizeMssqlError(error, {
        timeoutSeconds: request.timeoutSeconds,
      });
    } finally {
      this.activeQueries.delete(queryId);
      state.pool.release(pooledConnection);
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
    const mssqlConfig = requireMssqlConnectionConfig(config);
    const pool = new MssqlConnectionPool(mssqlConfig);

    try {
      const healthCheck = await runHealthCheck(pool, mssqlConfig);
      const connection: MssqlDatabaseConnection = {
        id: config.id,
        driver: this.id,
        config: mssqlConfig,
        connectedAt: new Date().toISOString(),
      };
      const state: MssqlRuntimeState = {
        pool,
        connection,
        resolvedDatabase: healthCheck.database,
        resolvedSchema: healthCheck.schema,
        configuredDatabase: trimOptional(mssqlConfig.settings.database),
        configuredSchema: trimOptional(mssqlConfig.settings.schema),
      };

      await this.destroyRuntimeState(connection.id);
      this.runtimeStates.set(connection.id, state);
      return connection;
    } catch (error) {
      await pool.close().catch(() => undefined);
      throw normalizeMssqlError(error, {
        timeoutSeconds: mssqlConfig.settings.timeoutSeconds,
      });
    }
  }

  private requireRuntimeState(connection: DatabaseConnection): MssqlRuntimeState {
    const mssqlConnection = requireMssqlDatabaseConnection(connection);
    const state = this.runtimeStates.get(mssqlConnection.id);
    if (!state) {
      throw new Error(`No active SQL Server runtime exists for connection ${mssqlConnection.config.name}.`);
    }

    return state;
  }
}
