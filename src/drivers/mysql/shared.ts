import {
  createConnection,
  type FieldPacket,
  type Pool,
  type PoolConnection,
  type PoolOptions,
  type Query,
  type QueryError,
} from 'mysql2';

import { DEFAULT_MYSQL_MAX_POOL_SIZE } from '../../types/connections';
import { CANCEL_GRACE_MS } from '../deadlines';
import type {
  BoundedQueryRequest,
  ConnectionConfig,
  DatabaseConnection,
  QueryResult,
  QueryRow,
} from '../interfaces';

export type MySqlConnectionConfig = Extract<ConnectionConfig, { readonly driver: 'mysql' }>;
export type MySqlDatabaseConnection = DatabaseConnection & {
  readonly driver: 'mysql';
  readonly config: MySqlConnectionConfig;
};

export interface MySqlRuntimeState {
  readonly pool: Pool;
  readonly connection: MySqlDatabaseConnection;
  readonly resolvedDatabase?: string;
  readonly configuredDatabase?: string;
}

export interface MySqlHealthCheckResult {
  readonly database?: string;
}

export interface MySqlQueryLifecycle {
  readonly cancelled: boolean;
  dispose(): void;
}

export interface ActiveMySqlQuery {
  cancelSent?: boolean;
  readonly state: MySqlRuntimeState;
  readonly queryConnection: PoolConnection;
  readonly threadId: number;
}

export interface MySqlBoundedQueryRequest extends BoundedQueryRequest {
  readonly values?: readonly unknown[];
}

export function requireMySqlConnectionConfig(config: ConnectionConfig): MySqlConnectionConfig {
  if (config.driver !== 'mysql') {
    throw new Error(`Expected a MySQL connection config, received '${config.driver}'.`);
  }

  return config;
}

export function requireMySqlDatabaseConnection(connection: DatabaseConnection): MySqlDatabaseConnection {
  if (connection.driver !== 'mysql' || connection.config.driver !== 'mysql') {
    throw new Error(`Expected a MySQL runtime connection, received '${connection.driver}'.`);
  }

  return connection as MySqlDatabaseConnection;
}

export function trimOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function toTimeoutMs(timeoutSeconds: number | undefined): number {
  return timeoutSeconds !== undefined && timeoutSeconds > 0 ? Math.trunc(timeoutSeconds * 1000) : 0;
}

function toQueryTimeoutMs(timeoutSeconds: number | undefined): number | undefined {
  const timeoutMs = toTimeoutMs(timeoutSeconds);
  return timeoutMs > 0 ? timeoutMs : undefined;
}

export function formatTimeoutMessage(timeoutSeconds: number | undefined): string {
  return timeoutSeconds !== undefined && timeoutSeconds > 0
    ? `The MySQL query exceeded the configured timeout of ${timeoutSeconds} seconds.`
    : 'The MySQL query exceeded the configured timeout.';
}

export function buildPoolConfig(config: MySqlConnectionConfig): PoolOptions {
  const maxPoolSize = config.settings.maxPoolSize ?? DEFAULT_MYSQL_MAX_POOL_SIZE;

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
    // Dates shift by the client time zone and lose microseconds as Date; big integers lose digits as numbers.
    dateStrings: true,
    supportBigNumbers: true,
  };
}

export function buildMetadataRequest(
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

export function buildHealthCheckSuccessMessage(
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

const MYSQL_TYPE_NAMES = new Map<number, string>(
  // Protocol type codes. mysql2 exposes only the code, and without a name the result engine sorts decimals as text.
  [[0, 'decimal'], [1, 'tinyint'], [2, 'smallint'], [3, 'int'], [4, 'float'], [5, 'double'], [7, 'timestamp'], [8, 'bigint'], [9, 'mediumint'],
    [10, 'date'], [11, 'time'], [12, 'datetime'], [13, 'year'], [15, 'varchar'], [16, 'bit'], [245, 'json'], [246, 'decimal'], [252, 'blob'], [253, 'varchar'], [254, 'char']],
);

export function toColumns(fields: readonly FieldPacket[] | undefined): QueryResult['columns'] {
  if (!fields) {
    return [];
  }

  return fields.map((field) => ({
    name: field.name,
    type: field.typeName?.toLowerCase() ?? MYSQL_TYPE_NAMES.get(field.columnType ?? -1),
  }));
}

export function toQueryRow(row: unknown): QueryRow {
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

export function toQueryStats(rowCount: number, startedAt: number) {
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

export function requiresConnectionDestroy(error: unknown): boolean {
  return isTimeoutError(error) || (isMySqlError(error) && error.fatal === true);
}

export function normalizeMySqlError(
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

export function getPoolConnection(pool: Pool): Promise<PoolConnection> {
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

export function endPool(pool: Pool): Promise<void> {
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

export function createMySqlSideConnection(config: MySqlConnectionConfig): ReturnType<typeof createConnection> {
  return createConnection(buildPoolConfig(config));
}

export function connectSideConnection(connection: ReturnType<typeof createConnection>): Promise<void> {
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

export function closeSideConnection(connection: ReturnType<typeof createConnection>): Promise<void> {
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

export function releaseQueryConnection(connection: PoolConnection, destroyConnection: boolean): void {
  if (destroyConnection) {
    connection.destroy();
    return;
  }

  connection.release();
}

export function startQuery(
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

export function createFieldsPromise(query: Query): Promise<readonly FieldPacket[]> {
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

export async function runHealthCheck(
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

export function createQueryLifecycle(
  abortSignal: AbortSignal | undefined,
  cancelQuery: () => Promise<void>,
  onUnresponsive?: () => void,
): MySqlQueryLifecycle {
  let cancelled = abortSignal?.aborted ?? false;
  let cancelListener: (() => void) | undefined;
  let graceHandle: NodeJS.Timeout | undefined;

  const requestCancellation = () => {
    if (onUnresponsive) {
      graceHandle ??= setTimeout(onUnresponsive, CANCEL_GRACE_MS);
    }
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
      clearTimeout(graceHandle);
    },
  };
}
