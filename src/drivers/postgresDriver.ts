import { randomUUID } from 'node:crypto';

import Cursor from 'pg-cursor';
import {
  Client,
  DatabaseError,
  Pool,
  types as pgTypes,
  type ClientConfig,
  type FieldDef,
  type PoolConfig,
  type PoolClient,
  type QueryArrayResult,
} from 'pg';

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
  SchemaInfo,
  StreamQueryRequest,
  TableInfo,
  TableReference,
} from './interfaces';
import { buildLimitedSql, buildTablePreviewSql } from './sqlHelpers';

type PostgresConnectionConfig = Extract<ConnectionConfig, { readonly driver: 'postgres' }>;
type PostgresDatabaseConnection = DatabaseConnection & {
  readonly driver: 'postgres';
  readonly config: PostgresConnectionConfig;
};
type PostgresPoolClient = PoolClient & {
  readonly processID?: number;
};

interface PostgresRuntimeState {
  readonly pool: Pool;
  readonly connection: PostgresDatabaseConnection;
  readonly resolvedDatabase: string;
  readonly resolvedSchema?: string;
  readonly configuredSchema?: string;
}

interface PostgresHealthCheckResult {
  readonly database: string;
  readonly schema?: string;
}

interface PostgresQueryLifecycle {
  readonly cancelled: boolean;
  readonly timedOut: boolean;
  dispose(): void;
}

interface ActivePostgresQuery {
  readonly state: PostgresRuntimeState;
  readonly processId: number;
}

interface CursorReadResult {
  readonly rows: readonly (readonly unknown[])[];
  readonly result: QueryArrayResult<unknown[]>;
}

interface PostgresBoundedQueryRequest extends BoundedQueryRequest {
  readonly values?: readonly unknown[];
}

const POSTGRES_TYPE_NAMES = new Map<number, string>(
  Object.entries(pgTypes.builtins).map(([name, oid]) => [
    oid,
    name.startsWith('_') ? `${name.slice(1).toLowerCase()}[]` : name.toLowerCase(),
  ]),
);

function requirePostgresConnectionConfig(config: ConnectionConfig): PostgresConnectionConfig {
  if (config.driver !== 'postgres') {
    throw new Error(`Expected a PostgreSQL connection config, received '${config.driver}'.`);
  }

  return config;
}

function requirePostgresDatabaseConnection(connection: DatabaseConnection): PostgresDatabaseConnection {
  if (connection.driver !== 'postgres' || connection.config.driver !== 'postgres') {
    throw new Error(`Expected a PostgreSQL runtime connection, received '${connection.driver}'.`);
  }

  return connection as PostgresDatabaseConnection;
}

function trimOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function toTimeoutMs(timeoutSeconds: number | undefined): number {
  return timeoutSeconds !== undefined && timeoutSeconds > 0 ? Math.trunc(timeoutSeconds * 1000) : 0;
}

function toStatementTimeout(timeoutSeconds: number | undefined): false | number {
  const timeoutMs = toTimeoutMs(timeoutSeconds);
  return timeoutMs > 0 ? timeoutMs : false;
}

function formatTimeoutMessage(timeoutSeconds: number | undefined): string {
  return timeoutSeconds !== undefined && timeoutSeconds > 0
    ? `The PostgreSQL query exceeded the configured timeout of ${timeoutSeconds} seconds.`
    : 'The PostgreSQL query exceeded the configured timeout.';
}

function quoteSearchPathIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function buildClientConfig(config: PostgresConnectionConfig): ClientConfig {
  return {
    host: config.settings.host,
    port: config.settings.port,
    database: trimOptional(config.settings.database),
    user: trimOptional(config.settings.user),
    password: trimOptional(config.password),
    ssl: config.settings.ssl
      ? { rejectUnauthorized: config.settings.verifyServerCertificate ?? true }
      : false,
    statement_timeout: toStatementTimeout(config.settings.timeoutSeconds),
    connectionTimeoutMillis: toTimeoutMs(config.settings.timeoutSeconds) || undefined,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    application_name: 'dbeagle',
  };
}

function buildPoolConfig(config: PostgresConnectionConfig): PoolConfig {
  return {
    ...buildClientConfig(config),
    max: config.settings.maxPoolSize,
  };
}

function buildMetadataRequest(
  connection: PostgresDatabaseConnection,
  sql: string,
  values?: readonly unknown[],
): PostgresBoundedQueryRequest {
  return {
    kind: 'bounded',
    sql,
    values,
    rowLimit: 10_000,
    purpose: 'metadata',
    timeoutSeconds: connection.config.settings.timeoutSeconds,
  };
}

function buildServerLocation(config: PostgresConnectionConfig): string {
  return `${config.settings.host}:${config.settings.port}`;
}

function buildHealthCheckSuccessMessage(
  config: PostgresConnectionConfig,
  result: PostgresHealthCheckResult,
): string {
  const location = buildServerLocation(config);
  const user = trimOptional(config.settings.user);
  const schema = trimOptional(config.settings.schema) ?? result.schema;

  if (user && schema) {
    return `Connection verified. PostgreSQL is reachable at ${location} as ${user} in database ${result.database} with default schema ${schema}.`;
  }

  if (user) {
    return `Connection verified. PostgreSQL is reachable at ${location} as ${user} in database ${result.database}.`;
  }

  if (schema) {
    return `Connection verified. PostgreSQL is reachable at ${location} in database ${result.database} with default schema ${schema}.`;
  }

  return `Connection verified. PostgreSQL is reachable at ${location} in database ${result.database}.`;
}

function toColumns(fields: readonly FieldDef[] | undefined): QueryResult['columns'] {
  if (!fields) {
    return [];
  }

  return fields.map((field) => ({
    name: field.name,
    type: POSTGRES_TYPE_NAMES.get(field.dataTypeID),
  }));
}

function toQueryLocation(
  sql: string,
  position: string | undefined,
): { readonly line: number; readonly column: number } | undefined {
  const offset = Number(position);
  if (!Number.isInteger(offset) || offset <= 0) {
    return undefined;
  }

  let line = 1;
  let column = 1;
  for (let index = 0; index < Math.min(offset - 1, sql.length); index += 1) {
    if (sql[index] === '\n') {
      line += 1;
      column = 1;
      continue;
    }

    if (sql[index] !== '\r') {
      column += 1;
    }
  }

  return { line, column };
}

function normalizePostgresError(
  error: unknown,
  options: {
    readonly sql: string;
    readonly timeoutSeconds: number | undefined;
    readonly lifecycle?: Pick<PostgresQueryLifecycle, 'cancelled' | 'timedOut'>;
  },
): Error {
  if (options.lifecycle?.cancelled) {
    return new Error('The PostgreSQL query was cancelled.');
  }

  if (options.lifecycle?.timedOut) {
    return new Error(formatTimeoutMessage(options.timeoutSeconds));
  }

  if (error instanceof DatabaseError) {
    const lowerMessage = error.message.toLowerCase();
    if (error.code === '57014') {
      if (lowerMessage.includes('statement timeout')) {
        return new Error(formatTimeoutMessage(options.timeoutSeconds));
      }

      if (lowerMessage.includes('user request')) {
        return new Error('The PostgreSQL query was cancelled.');
      }
    }

    const normalized = new Error(
      [error.message, error.detail, error.hint ? `Hint: ${error.hint}` : undefined]
        .filter(Boolean)
        .join(' '),
    ) as Error & {
      queryLocation?: { readonly line: number; readonly column: number };
    };
    const queryLocation = toQueryLocation(options.sql, error.position);
    if (queryLocation) {
      normalized.queryLocation = queryLocation;
    }

    return normalized;
  }

  return error instanceof Error ? error : new Error('The PostgreSQL query failed.');
}

async function safeCloseCursor(cursor: Cursor<unknown[]> | undefined): Promise<void> {
  if (!cursor) {
    return;
  }

  try {
    await cursor.close();
  } catch {
    return;
  }
}

function readCursor(
  cursor: Cursor<unknown[]>,
  maxRows: number,
): Promise<CursorReadResult> {
  return new Promise((resolve, reject) => {
    cursor.read(maxRows, (error, rows, result) => {
      if (error) {
        reject(error);
        return;
      }

      resolve({
        rows: rows.map((row) => [...row]),
        result: result as QueryArrayResult<unknown[]>,
      });
    });
  });
}

async function validateConfiguredSchema(
  client: PostgresPoolClient,
  database: string,
  schema: string,
): Promise<void> {
  const result = await client.query<{ readonly schema_name: string }>({
    text:
      'SELECT schema_name ' +
      'FROM information_schema.schemata ' +
      'WHERE catalog_name = current_database() ' +
      'AND schema_name = $1',
    values: [schema],
  });

  if (result.rows.length === 0) {
    throw new Error(`Schema "${schema}" was not found in database "${database}".`);
  }
}

async function applySessionSettings(
  client: PostgresPoolClient,
  state: PostgresRuntimeState,
  timeoutSeconds: number | undefined,
): Promise<void> {
  await client.query({
    text: "SELECT pg_catalog.set_config('statement_timeout', $1, false)",
    values: [String(toTimeoutMs(timeoutSeconds))],
  });

  if (!state.configuredSchema) {
    return;
  }

  await client.query({
    text: "SELECT pg_catalog.set_config('search_path', $1, false)",
    values: [quoteSearchPathIdentifier(state.configuredSchema)],
  });
}

async function runHealthCheck(
  pool: Pool,
  config: PostgresConnectionConfig,
): Promise<PostgresHealthCheckResult> {
  const client = (await pool.connect()) as PostgresPoolClient;

  try {
    const configuredSchema = trimOptional(config.settings.schema);
    const result = await client.query<{
      readonly database_name: string;
      readonly schema_name: string | null;
    }>(
      'SELECT current_database() AS database_name, current_schema() AS schema_name',
    );
    const row = result.rows[0];
    if (!row?.database_name) {
      throw new Error('The PostgreSQL health check did not return the current database.');
    }

    if (configuredSchema) {
      await validateConfiguredSchema(client, row.database_name, configuredSchema);
      await client.query({
        text: "SELECT pg_catalog.set_config('search_path', $1, false)",
        values: [quoteSearchPathIdentifier(configuredSchema)],
      });
      return {
        database: row.database_name,
        schema: configuredSchema,
      };
    }

    return {
      database: row.database_name,
      schema: row.schema_name ?? undefined,
    };
  } finally {
    client.release();
  }
}

function createQueryLifecycle(
  abortSignal: AbortSignal | undefined,
  timeoutSeconds: number | undefined,
  cancelQuery: () => Promise<void>,
): PostgresQueryLifecycle {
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

function toQueryStats(rowCount: number, startedAt: number) {
  return {
    rowCount,
    executionTimeMs: Date.now() - startedAt,
  };
}

export class PostgresDriver implements DatabaseDriver {
  readonly id = 'postgres' as const;
  readonly displayName = 'PostgreSQL';
  readonly features = {
    supportsCancellation: true,
  } as const;

  private readonly runtimeStates = new Map<string, PostgresRuntimeState>();
  private readonly inFlightConnections = new Map<string, Promise<DatabaseConnection>>();
  private readonly activeQueries = new Map<string, ActivePostgresQuery>();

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
    const postgresConfig = requirePostgresConnectionConfig(config);
    const pool = new Pool(buildPoolConfig(postgresConfig));
    pool.on('error', () => undefined);

    try {
      const result = await runHealthCheck(pool, postgresConfig);
      return {
        ok: true,
        message: buildHealthCheckSuccessMessage(postgresConfig, result),
      };
    } catch (error) {
      return {
        ok: false,
        message: normalizePostgresError(error, {
          sql: 'SELECT current_database() AS database_name, current_schema() AS schema_name',
          timeoutSeconds: postgresConfig.settings.timeoutSeconds,
        }).message,
      };
    } finally {
      await pool.end();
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
    const client = (await state.pool.connect()) as PostgresPoolClient;
    const startedAt = Date.now();
    const queryId = randomUUID();
    const processId = client.processID;
    let cursor: Cursor<unknown[]> | undefined;
    let lifecycle: PostgresQueryLifecycle | undefined;

    if (!Number.isInteger(processId) || processId === undefined) {
      client.release();
      throw new Error('The PostgreSQL client did not expose a backend process id for cancellation.');
    }

    this.activeQueries.set(queryId, { state, processId });

    try {
      await applySessionSettings(client, state, request.timeoutSeconds);
      lifecycle = createQueryLifecycle(
        request.abortSignal,
        request.timeoutSeconds,
        async () => this.cancel(connection, queryId),
      );
      cursor = client.query(new Cursor<unknown[]>(request.sql, undefined, { rowMode: 'array' }));

      let pending = await readCursor(cursor, request.pageSize);
      if (lifecycle.cancelled) {
        throw new Error('The PostgreSQL query was cancelled.');
      }
      if (lifecycle.timedOut) {
        throw new Error(formatTimeoutMessage(request.timeoutSeconds));
      }

      let columns = toColumns(pending.result.fields);
      if (pending.rows.length === 0) {
        yield {
          columns,
          rows: [],
          pageNumber: 0,
          isLast: true,
          queryId,
          stats: toQueryStats(0, startedAt),
        };
        return;
      }

      let pageNumber = 0;
      let rowCount = 0;
      while (true) {
        const next = await readCursor(cursor, request.pageSize);
        if (lifecycle.cancelled) {
          throw new Error('The PostgreSQL query was cancelled.');
        }
        if (lifecycle.timedOut) {
          throw new Error(formatTimeoutMessage(request.timeoutSeconds));
        }

        rowCount += pending.rows.length;
        yield {
          columns,
          rows: pending.rows,
          pageNumber,
          isLast: next.rows.length === 0,
          queryId,
          stats: toQueryStats(rowCount, startedAt),
        };

        if (next.rows.length === 0) {
          return;
        }

        pageNumber += 1;
        pending = next;
        if (columns.length === 0) {
          columns = toColumns(next.result.fields);
        }
      }
    } catch (error) {
      throw normalizePostgresError(error, {
        sql: request.sql,
        timeoutSeconds: request.timeoutSeconds,
        lifecycle,
      });
    } finally {
      lifecycle?.dispose();
      this.activeQueries.delete(queryId);
      await safeCloseCursor(cursor);
      client.release();
    }
  }

  async cancel(_connection: DatabaseConnection, queryId: string): Promise<void> {
    const activeQuery = this.activeQueries.get(queryId);
    if (!activeQuery) {
      return;
    }

    const cancelClient = new Client(buildClientConfig(activeQuery.state.connection.config));

    try {
      await cancelClient.connect();
      await cancelClient.query({
        text: 'SELECT pg_catalog.pg_cancel_backend($1)',
        values: [activeQuery.processId],
      });
    } finally {
      await cancelClient.end().catch(() => undefined);
    }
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
        "SELECT schema_name " +
          "FROM information_schema.schemata " +
          'WHERE catalog_name = $1 ' +
          "AND schema_name NOT LIKE 'pg_toast%' " +
          "AND schema_name NOT LIKE 'pg_temp_%' " +
          'ORDER BY schema_name',
        [state.resolvedDatabase],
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
        'SELECT table_name, table_type ' +
          'FROM information_schema.tables ' +
          'WHERE table_catalog = $1 ' +
          'AND table_schema = $2 ' +
          "AND table_type IN ('BASE TABLE', 'VIEW') " +
          'ORDER BY table_name',
        [state.resolvedDatabase, schema],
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
    if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        'SELECT table_name, column_name, data_type, is_nullable ' +
          'FROM information_schema.columns ' +
          'WHERE table_catalog = $1 ' +
          'AND table_schema = $2 ' +
          'ORDER BY table_name, ordinal_position',
        [state.resolvedDatabase, schema],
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
    if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        'SELECT column_name, data_type, is_nullable ' +
          'FROM information_schema.columns ' +
          'WHERE table_catalog = $1 ' +
          'AND table_schema = $2 ' +
          'AND table_name = $3 ' +
          'ORDER BY ordinal_position',
        [state.resolvedDatabase, schema, table],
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
          nullable: String(row[2]).toUpperCase() === 'YES',
        },
      ];
    });
  }

  private async runBoundedQuery(
    state: PostgresRuntimeState,
    request: PostgresBoundedQueryRequest,
  ): Promise<QueryResult> {
    const client = (await state.pool.connect()) as PostgresPoolClient;
    const startedAt = Date.now();
    const queryId = randomUUID();
    const processId = client.processID;
    let cursor: Cursor<unknown[]> | undefined;
    let lifecycle: PostgresQueryLifecycle | undefined;

    if (!Number.isInteger(processId) || processId === undefined) {
      client.release();
      throw new Error('The PostgreSQL client did not expose a backend process id for cancellation.');
    }

    this.activeQueries.set(queryId, { state, processId });

    try {
      await applySessionSettings(client, state, request.timeoutSeconds);
      lifecycle = createQueryLifecycle(undefined, request.timeoutSeconds, async () => this.cancel(state.connection, queryId));
      cursor = client.query(
        new Cursor<unknown[]>(request.sql, request.values ? [...request.values] : undefined, { rowMode: 'array' }),
      );

      const result = await readCursor(cursor, request.rowLimit + 1);
      if (lifecycle.cancelled) {
        throw new Error('The PostgreSQL query was cancelled.');
      }
      if (lifecycle.timedOut) {
        throw new Error(formatTimeoutMessage(request.timeoutSeconds));
      }

      const rows = result.rows.slice(0, request.rowLimit);
      const stats = toQueryStats(rows.length, startedAt);
      return {
        columns: toColumns(result.result.fields),
        rows,
        rowCount: rows.length,
        executionTimeMs: stats.executionTimeMs,
        queryId,
        truncated: result.rows.length > request.rowLimit,
        stats,
      };
    } catch (error) {
      throw normalizePostgresError(error, {
        sql: request.sql,
        timeoutSeconds: request.timeoutSeconds,
        lifecycle,
      });
    } finally {
      lifecycle?.dispose();
      this.activeQueries.delete(queryId);
      await safeCloseCursor(cursor);
      client.release();
    }
  }

  private async destroyRuntimeState(connectionId: string): Promise<void> {
    const state = this.runtimeStates.get(connectionId);
    if (!state) {
      return;
    }

    this.runtimeStates.delete(connectionId);
    await state.pool.end();
  }

  private async connectInternal(config: ConnectionConfig): Promise<DatabaseConnection> {
    const postgresConfig = requirePostgresConnectionConfig(config);
    const pool = new Pool(buildPoolConfig(postgresConfig));
    pool.on('error', () => undefined);

    try {
      const healthCheck = await runHealthCheck(pool, postgresConfig);
      const connection: PostgresDatabaseConnection = {
        id: config.id,
        driver: this.id,
        config: postgresConfig,
        connectedAt: new Date().toISOString(),
      };
      const state: PostgresRuntimeState = {
        pool,
        connection,
        resolvedDatabase: healthCheck.database,
        resolvedSchema: healthCheck.schema,
        configuredSchema: trimOptional(postgresConfig.settings.schema),
      };

      await this.destroyRuntimeState(connection.id);
      this.runtimeStates.set(connection.id, state);
      return connection;
    } catch (error) {
      await pool.end();
      throw normalizePostgresError(error, {
        sql: 'SELECT current_database() AS database_name, current_schema() AS schema_name',
        timeoutSeconds: postgresConfig.settings.timeoutSeconds,
      });
    }
  }

  private requireRuntimeState(connection: DatabaseConnection): PostgresRuntimeState {
    const postgresConnection = requirePostgresDatabaseConnection(connection);
    const state = this.runtimeStates.get(postgresConnection.id);
    if (!state) {
      throw new Error(`No active PostgreSQL runtime exists for connection ${postgresConnection.config.name}.`);
    }

    return state;
  }
}
