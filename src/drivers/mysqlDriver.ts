import { randomUUID } from 'node:crypto';

import {
  createConnection,
  createPool,
  type FieldPacket,
  type Pool,
  type PoolConnection,
  type PoolOptions,
  type Query,
  type QueryError,
} from 'mysql2';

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

type MySqlConnectionConfig = Extract<ConnectionConfig, { readonly driver: 'mysql' }>;
type MySqlDatabaseConnection = DatabaseConnection & {
  readonly driver: 'mysql';
  readonly config: MySqlConnectionConfig;
};

interface MySqlRuntimeState {
  readonly pool: Pool;
  readonly connection: MySqlDatabaseConnection;
  readonly resolvedDatabase?: string;
  readonly configuredDatabase?: string;
}

interface MySqlHealthCheckResult {
  readonly database?: string;
}

interface MySqlQueryLifecycle {
  readonly cancelled: boolean;
  dispose(): void;
}

interface ActiveMySqlQuery {
  readonly state: MySqlRuntimeState;
  readonly queryConnection: PoolConnection;
  readonly threadId: number;
}

interface MySqlBoundedQueryRequest extends BoundedQueryRequest {
  readonly values?: readonly unknown[];
}

function requireMySqlConnectionConfig(config: ConnectionConfig): MySqlConnectionConfig {
  if (config.driver !== 'mysql') {
    throw new Error(`Expected a MySQL connection config, received '${config.driver}'.`);
  }

  return config;
}

function requireMySqlDatabaseConnection(connection: DatabaseConnection): MySqlDatabaseConnection {
  if (connection.driver !== 'mysql' || connection.config.driver !== 'mysql') {
    throw new Error(`Expected a MySQL runtime connection, received '${connection.driver}'.`);
  }

  return connection as MySqlDatabaseConnection;
}

function trimOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function toTimeoutMs(timeoutSeconds: number | undefined): number {
  return timeoutSeconds !== undefined && timeoutSeconds > 0 ? Math.trunc(timeoutSeconds * 1000) : 0;
}

function toQueryTimeoutMs(timeoutSeconds: number | undefined): number | undefined {
  const timeoutMs = toTimeoutMs(timeoutSeconds);
  return timeoutMs > 0 ? timeoutMs : undefined;
}

function formatTimeoutMessage(timeoutSeconds: number | undefined): string {
  return timeoutSeconds !== undefined && timeoutSeconds > 0
    ? `The MySQL query exceeded the configured timeout of ${timeoutSeconds} seconds.`
    : 'The MySQL query exceeded the configured timeout.';
}

function buildPoolConfig(config: MySqlConnectionConfig): PoolOptions {
  const maxPoolSize = config.settings.maxPoolSize ?? 6;

  return {
    host: config.settings.host,
    port: config.settings.port,
    database: trimOptional(config.settings.database),
    user: trimOptional(config.settings.user),
    password: trimOptional(config.password),
    ssl: config.settings.ssl
      ? { rejectUnauthorized: config.settings.verifyServerCertificate ?? true }
      : undefined,
    waitForConnections: true,
    connectionLimit: maxPoolSize,
    maxIdle: maxPoolSize,
    idleTimeout: 60_000,
    queueLimit: 0,
    connectTimeout: toTimeoutMs(config.settings.timeoutSeconds) || undefined,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,
  };
}

function buildMetadataRequest(
  connection: MySqlDatabaseConnection,
  sql: string,
  values?: readonly unknown[],
): MySqlBoundedQueryRequest {
  return {
    kind: 'bounded',
    sql,
    values,
    rowLimit: 10_000,
    purpose: 'metadata',
    timeoutSeconds: connection.config.settings.timeoutSeconds,
  };
}

function buildServerLocation(config: MySqlConnectionConfig): string {
  return `${config.settings.host}:${config.settings.port}`;
}

function buildHealthCheckSuccessMessage(
  config: MySqlConnectionConfig,
  result: MySqlHealthCheckResult,
): string {
  const location = buildServerLocation(config);
  const user = trimOptional(config.settings.user);
  const database = trimOptional(config.settings.database) ?? result.database;

  if (user && database) {
    return `Connection verified. MySQL is reachable at ${location} as ${user} using database ${database}.`;
  }

  if (user) {
    return `Connection verified. MySQL is reachable at ${location} as ${user}.`;
  }

  if (database) {
    return `Connection verified. MySQL is reachable at ${location} using database ${database}.`;
  }

  return `Connection verified. MySQL is reachable at ${location}.`;
}

function toColumns(fields: readonly FieldPacket[] | undefined): QueryResult['columns'] {
  if (!fields) {
    return [];
  }

  return fields.map((field) => ({
    name: field.name,
    type: field.typeName?.toLowerCase(),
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

function toQueryRows(result: unknown): readonly QueryRow[] {
  if (!Array.isArray(result)) {
    return [];
  }

  return result.map((row) => toQueryRow(row));
}

function toQueryStats(rowCount: number, startedAt: number) {
  return {
    rowCount,
    executionTimeMs: Date.now() - startedAt,
  };
}

function isMySqlError(error: unknown): error is QueryError & {
  readonly errno?: number;
  readonly sqlMessage?: string;
} {
  return error instanceof Error && 'code' in error;
}

function isTimeoutError(error: unknown): boolean {
  return isMySqlError(error) && error.code === 'PROTOCOL_SEQUENCE_TIMEOUT';
}

function requiresConnectionDestroy(error: unknown): boolean {
  return isTimeoutError(error) || (isMySqlError(error) && error.fatal === true);
}

function normalizeMySqlError(
  error: unknown,
  options: {
    readonly timeoutSeconds: number | undefined;
    readonly lifecycle?: Pick<MySqlQueryLifecycle, 'cancelled'>;
  },
): Error {
  if (options.lifecycle?.cancelled) {
    return new Error('The MySQL query was cancelled.');
  }

  if (isTimeoutError(error)) {
    return new Error(formatTimeoutMessage(options.timeoutSeconds));
  }

  if (isMySqlError(error)) {
    if (error.code === 'ER_QUERY_INTERRUPTED' || error.errno === 1317) {
      return new Error('The MySQL query was cancelled.');
    }

    const message = [error.message, error.sqlMessage]
      .filter((value, index, items) => typeof value === 'string' && value.length > 0 && items.indexOf(value) === index)
      .join(' ');

    return new Error(message || 'The MySQL query failed.');
  }

  return error instanceof Error ? error : new Error('The MySQL query failed.');
}

function getPoolConnection(pool: Pool): Promise<PoolConnection> {
  return new Promise((resolve, reject) => {
    pool.getConnection((error, connection) => {
      if (error) {
        reject(error);
        return;
      }

      resolve(connection);
    });
  });
}

function endPool(pool: Pool): Promise<void> {
  return new Promise((resolve, reject) => {
    pool.end((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function connectSideConnection(connection: ReturnType<typeof createConnection>): Promise<void> {
  return new Promise((resolve, reject) => {
    connection.connect((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function closeSideConnection(connection: ReturnType<typeof createConnection>): Promise<void> {
  return new Promise((resolve, reject) => {
    connection.end((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function releaseQueryConnection(connection: PoolConnection, destroyConnection: boolean): void {
  if (destroyConnection) {
    connection.destroy();
    return;
  }

  connection.release();
}

function startQuery(
  connection: PoolConnection,
  options: { readonly sql: string; readonly values?: readonly unknown[]; readonly timeoutSeconds?: number },
): {
  readonly query: Query;
  readonly promise: Promise<{ readonly rows: readonly QueryRow[]; readonly fields: readonly FieldPacket[] }>;
} {
  let query: Query;
  const promise = new Promise<{ readonly rows: readonly QueryRow[]; readonly fields: readonly FieldPacket[] }>(
    (resolve, reject) => {
      query = connection.query(
        {
          sql: options.sql,
          values: options.values as unknown as undefined,
          rowsAsArray: true,
          timeout: toQueryTimeoutMs(options.timeoutSeconds),
        },
        (error, result, fields) => {
          if (error) {
            reject(error);
            return;
          }

          resolve({
            rows: toQueryRows(result),
            fields: [...fields],
          });
        },
      );
    },
  );

  return {
    query: query!,
    promise,
  };
}

function createFieldsPromise(query: Query): Promise<readonly FieldPacket[]> {
  return new Promise((resolve, reject) => {
    let settled = false;

    query.once('fields', (fields) => {
      settled = true;
      resolve([...fields]);
    });
    query.once('error', (error) => {
      if (settled) {
        return;
      }

      settled = true;
      reject(error);
    });
    query.once('end', () => {
      if (settled) {
        return;
      }

      settled = true;
      resolve([]);
    });
  });
}

async function runHealthCheck(
  pool: Pool,
  config: MySqlConnectionConfig,
): Promise<MySqlHealthCheckResult> {
  const connection = await getPoolConnection(pool);

  try {
    const { promise } = startQuery(connection, {
      sql: 'SELECT DATABASE() AS database_name',
      timeoutSeconds: config.settings.timeoutSeconds,
    });
    const result = await promise;
    const database = typeof result.rows[0]?.[0] === 'string' ? result.rows[0][0] : undefined;
    return {
      database,
    };
  } finally {
    connection.release();
  }
}

function createQueryLifecycle(
  abortSignal: AbortSignal | undefined,
  cancelQuery: () => Promise<void>,
): MySqlQueryLifecycle {
  let cancelled = abortSignal?.aborted ?? false;
  let cancelListener: (() => void) | undefined;

  const requestCancellation = () => {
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

export class MySqlDriver implements DatabaseDriver {
  readonly id = 'mysql' as const;
  readonly displayName = 'MySQL';
  readonly features = {
    supportsCancellation: true,
  } as const;

  private readonly runtimeStates = new Map<string, MySqlRuntimeState>();
  private readonly inFlightConnections = new Map<string, Promise<DatabaseConnection>>();
  private readonly activeQueries = new Map<string, ActiveMySqlQuery>();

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
    const mySqlConfig = requireMySqlConnectionConfig(config);
    const pool = createPool(buildPoolConfig(mySqlConfig));

    try {
      const result = await runHealthCheck(pool, mySqlConfig);
      return {
        ok: true,
        message: buildHealthCheckSuccessMessage(mySqlConfig, result),
      };
    } catch (error) {
      return {
        ok: false,
        message: normalizeMySqlError(error, {
          timeoutSeconds: mySqlConfig.settings.timeoutSeconds,
        }).message,
      };
    } finally {
      await endPool(pool).catch(() => undefined);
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
    const queryConnection = await getPoolConnection(state.pool);
    const startedAt = Date.now();
    const queryId = randomUUID();
    const threadId = queryConnection.threadId;
    let lifecycle: MySqlQueryLifecycle | undefined;
    let destroyConnection = false;

    if (!Number.isInteger(threadId)) {
      queryConnection.release();
      throw new Error('The MySQL connection did not expose a thread id for cancellation.');
    }

    this.activeQueries.set(queryId, {
      state,
      queryConnection,
      threadId,
    });

    try {
      lifecycle = createQueryLifecycle(
        request.abortSignal,
        async () => this.cancel(connection, queryId),
      );

      const query = queryConnection.query({
        sql: request.sql,
        rowsAsArray: true,
        timeout: toQueryTimeoutMs(request.timeoutSeconds),
      });
      const fieldsPromise = createFieldsPromise(query);
      const rowStream = query.stream({
        objectMode: true,
        highWaterMark: request.pageSize,
      }) as AsyncIterable<unknown>;

      let columns: QueryResult['columns'] = [];
      let pageNumber = 0;
      let rowCount = 0;
      let currentPage: QueryRow[] = [];
      let readyPage: QueryRow[] | undefined;

      for await (const row of rowStream) {
        currentPage.push(toQueryRow(row));

        if (currentPage.length < request.pageSize) {
          continue;
        }

        if (readyPage) {
          if (columns.length === 0) {
            columns = toColumns(await fieldsPromise);
          }

          rowCount += readyPage.length;
          yield {
            columns,
            rows: readyPage,
            pageNumber,
            isLast: false,
            queryId,
            stats: toQueryStats(rowCount, startedAt),
          };
          pageNumber += 1;
        }

        readyPage = currentPage;
        currentPage = [];
      }

      if (columns.length === 0) {
        columns = toColumns(await fieldsPromise);
      }

      if (readyPage) {
        rowCount += readyPage.length;
        yield {
          columns,
          rows: readyPage,
          pageNumber,
          isLast: currentPage.length === 0,
          queryId,
          stats: toQueryStats(rowCount, startedAt),
        };

        if (currentPage.length > 0) {
          pageNumber += 1;
          rowCount += currentPage.length;
          yield {
            columns,
            rows: currentPage,
            pageNumber,
            isLast: true,
            queryId,
            stats: toQueryStats(rowCount, startedAt),
          };
        }

        return;
      }

      if (currentPage.length > 0) {
        rowCount += currentPage.length;
        yield {
          columns,
          rows: currentPage,
          pageNumber,
          isLast: true,
          queryId,
          stats: toQueryStats(rowCount, startedAt),
        };
        return;
      }

      yield {
        columns,
        rows: [],
        pageNumber: 0,
        isLast: true,
        queryId,
        stats: toQueryStats(0, startedAt),
      };
    } catch (error) {
      destroyConnection = requiresConnectionDestroy(error);
      throw normalizeMySqlError(error, {
        timeoutSeconds: request.timeoutSeconds,
        lifecycle,
      });
    } finally {
      lifecycle?.dispose();
      this.activeQueries.delete(queryId);
      releaseQueryConnection(queryConnection, destroyConnection);
    }
  }

  async cancel(_connection: DatabaseConnection, queryId: string): Promise<void> {
    const activeQuery = this.activeQueries.get(queryId);
    if (!activeQuery) {
      return;
    }

    const cancelConnection = createConnection(buildPoolConfig(activeQuery.state.connection.config));

    try {
      await connectSideConnection(cancelConnection);
      await new Promise<void>((resolve, reject) => {
        cancelConnection.query(`KILL QUERY ${Math.trunc(activeQuery.threadId)}`, (error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      });
    } finally {
      await closeSideConnection(cancelConnection).catch(() => undefined);
    }
  }

  async getCatalogs(connection: DatabaseConnection): Promise<readonly CatalogInfo[]> {
    const state = this.requireRuntimeState(connection);
    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        'SELECT schema_name FROM information_schema.schemata ORDER BY schema_name',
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
        'SELECT schema_name FROM information_schema.schemata WHERE schema_name = ? ORDER BY schema_name',
        [catalog],
      ),
    );

    return result.rows.flatMap((row) => {
      const name = typeof row[0] === 'string' ? row[0] : undefined;
      return name ? [{ catalog: name, name }] : [];
    });
  }

  async getTables(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]> {
    const state = this.requireRuntimeState(connection);
    if (catalog.trim().length === 0 || (schema.trim().length > 0 && schema !== catalog)) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        'SELECT table_name, table_type ' +
          'FROM information_schema.tables ' +
          'WHERE table_schema = ? ' +
          "AND table_type IN ('BASE TABLE', 'VIEW') " +
          'ORDER BY table_name',
        [catalog],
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
          schema: catalog,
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
    if (catalog.trim().length === 0 || (schema.trim().length > 0 && schema !== catalog)) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        'SELECT table_name, column_name, data_type, is_nullable ' +
          'FROM information_schema.columns ' +
          'WHERE table_schema = ? ' +
          'ORDER BY table_name, ordinal_position',
        [catalog],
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
          schema: catalog,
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
    if (
      catalog.trim().length === 0 ||
      table.trim().length === 0 ||
      (schema.trim().length > 0 && schema !== catalog)
    ) {
      return [];
    }

    const result = await this.runBoundedQuery(
      state,
      buildMetadataRequest(
        state.connection,
        'SELECT column_name, data_type, is_nullable ' +
          'FROM information_schema.columns ' +
          'WHERE table_schema = ? ' +
          'AND table_name = ? ' +
          'ORDER BY ordinal_position',
        [catalog, table],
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
          schema: catalog,
          table,
          name,
          type,
          nullable: String(row[2]).toUpperCase() === 'YES',
        },
      ];
    });
  }

  private async runBoundedQuery(
    state: MySqlRuntimeState,
    request: MySqlBoundedQueryRequest,
  ): Promise<QueryResult> {
    const queryConnection = await getPoolConnection(state.pool);
    const startedAt = Date.now();
    const queryId = randomUUID();
    const threadId = queryConnection.threadId;
    let destroyConnection = false;

    if (!Number.isInteger(threadId)) {
      queryConnection.release();
      throw new Error('The MySQL connection did not expose a thread id for cancellation.');
    }

    this.activeQueries.set(queryId, {
      state,
      queryConnection,
      threadId,
    });

    try {
      const { promise } = startQuery(queryConnection, request);
      const result = await promise;
      const rows = result.rows.slice(0, request.rowLimit);
      const stats = toQueryStats(rows.length, startedAt);

      return {
        columns: toColumns(result.fields),
        rows,
        rowCount: rows.length,
        executionTimeMs: stats.executionTimeMs,
        queryId,
        truncated: result.rows.length > request.rowLimit,
        stats,
      };
    } catch (error) {
      destroyConnection = requiresConnectionDestroy(error);
      throw normalizeMySqlError(error, {
        timeoutSeconds: request.timeoutSeconds,
      });
    } finally {
      this.activeQueries.delete(queryId);
      releaseQueryConnection(queryConnection, destroyConnection);
    }
  }

  private async destroyRuntimeState(connectionId: string): Promise<void> {
    const state = this.runtimeStates.get(connectionId);
    if (!state) {
      return;
    }

    this.runtimeStates.delete(connectionId);
    await endPool(state.pool).catch(() => undefined);
  }

  private async connectInternal(config: ConnectionConfig): Promise<DatabaseConnection> {
    const mySqlConfig = requireMySqlConnectionConfig(config);
    const pool = createPool(buildPoolConfig(mySqlConfig));

    try {
      const healthCheck = await runHealthCheck(pool, mySqlConfig);
      const connection: MySqlDatabaseConnection = {
        id: config.id,
        driver: this.id,
        config: mySqlConfig,
        connectedAt: new Date().toISOString(),
      };
      const state: MySqlRuntimeState = {
        pool,
        connection,
        resolvedDatabase: healthCheck.database,
        configuredDatabase: trimOptional(mySqlConfig.settings.database),
      };

      await this.destroyRuntimeState(connection.id);
      this.runtimeStates.set(connection.id, state);
      return connection;
    } catch (error) {
      await endPool(pool).catch(() => undefined);
      throw normalizeMySqlError(error, {
        timeoutSeconds: mySqlConfig.settings.timeoutSeconds,
      });
    }
  }

  private requireRuntimeState(connection: DatabaseConnection): MySqlRuntimeState {
    const mySqlConnection = requireMySqlDatabaseConnection(connection);
    const state = this.runtimeStates.get(mySqlConnection.id);
    if (!state) {
      throw new Error(`No active MySQL runtime exists for connection ${mySqlConnection.config.name}.`);
    }

    return state;
  }
}
