import {
  ConnectionError,
  RequestError,
  type Connection,
} from 'tedious';

import type {
  BoundedQueryRequest,
  ConnectionConfig,
  DatabaseConnection,
  QueryResult,
  QueryResultPage,
  QueryRow,
} from '../interfaces';
import type { MssqlConnectionPool } from './runtime';

export type MssqlConnectionConfig = Extract<ConnectionConfig, { readonly driver: 'mssql' }>;
export type MssqlDatabaseConnection = DatabaseConnection & {
  readonly driver: 'mssql';
  readonly config: MssqlConnectionConfig;
};

export type TediousColumnMetadata = {
  readonly colName: string;
  readonly type?: {
    readonly name?: string;
  };
};

export type TediousRowColumn = {
  readonly metadata?: {
    readonly type?: {
      readonly name?: string;
    };
  };
  readonly value: unknown;
};

export interface ManagedMssqlConnection {
  readonly connection: Connection;
  closed: boolean;
}

export interface MssqlRuntimeState {
  readonly pool: MssqlConnectionPool;
  readonly connection: MssqlDatabaseConnection;
  readonly resolvedDatabase: string;
  readonly resolvedSchema?: string;
  readonly configuredDatabase?: string;
  readonly configuredSchema?: string;
}

export interface MssqlHealthCheckResult {
  readonly database: string;
  readonly schema?: string;
}

export interface MssqlQueryLifecycle {
  readonly cancelled: boolean;
  dispose(): void;
}

export interface ActiveMssqlQuery {
  readonly state: MssqlRuntimeState;
  readonly pooledConnection: ManagedMssqlConnection;
}

export interface MssqlBoundedQueryRequest extends BoundedQueryRequest {
  readonly metadataQuery?: boolean;
}

export interface MssqlQueueItem {
  readonly kind: 'page' | 'done' | 'error';
  readonly page?: QueryResultPage;
  readonly error?: Error;
  readonly resume?: () => void;
}

export function requireMssqlConnectionConfig(config: ConnectionConfig): MssqlConnectionConfig {
  if (config.driver !== 'mssql') {
    throw new Error(`Expected a SQL Server connection config, received '${config.driver}'.`);
  }

  return config;
}

export function requireMssqlDatabaseConnection(connection: DatabaseConnection): MssqlDatabaseConnection {
  if (connection.driver !== 'mssql' || connection.config.driver !== 'mssql') {
    throw new Error(`Expected a SQL Server runtime connection, received '${connection.driver}'.`);
  }

  return connection as MssqlDatabaseConnection;
}

export function trimOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function toTimeoutMs(timeoutSeconds: number | undefined): number {
  return timeoutSeconds !== undefined && timeoutSeconds > 0 ? Math.trunc(timeoutSeconds * 1000) : 0;
}

export function formatTimeoutMessage(timeoutSeconds: number | undefined): string {
  return timeoutSeconds !== undefined && timeoutSeconds > 0
    ? `The SQL Server query exceeded the configured timeout of ${timeoutSeconds} seconds.`
    : 'The SQL Server query exceeded the configured timeout.';
}

export function escapeSqlStringLiteral(value: string): string {
  return `N'${value.replaceAll("'", "''")}'`;
}

export function escapeSqlServerIdentifier(value: string): string {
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

export function normalizeMssqlError(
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

export function buildMetadataRequest(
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

export function buildHealthCheckSuccessMessage(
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

export function toColumns(columns: readonly TediousColumnMetadata[] | undefined): QueryResult['columns'] {
  if (!columns) {
    return [];
  }

  return columns.map((column) => ({
    name: column.colName,
    // tedious names nullable types IntN, DecimalN, FloatN; the result engine knows them without the N.
    type: column.type?.name?.toLowerCase().replace(/^(bit|int|decimal|numeric|float|money|datetime)n$/, '$1'),
  }));
}

export function toQueryRow(row: unknown): QueryRow {
  if (!Array.isArray(row)) {
    if (row && typeof row === 'object') {
      return Object.values(row as Record<string, unknown>).map((column) =>
        column && typeof column === 'object' && 'value' in column
          ? (column as TediousRowColumn).value
          : column,
      );
    }

    return [row];
  }

  return row.map((column) =>
    column && typeof column === 'object' && 'value' in column
      ? (column as TediousRowColumn).value
      : column,
  );
}

export function toQueryStats(rowCount: number, startedAt: number) {
  return {
    rowCount,
    executionTimeMs: Date.now() - startedAt,
  };
}

export function createAsyncQueue() {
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

export function createQueryLifecycle(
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
