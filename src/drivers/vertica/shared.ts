import {
  DatabaseError,
  type Client,
  type VerticaField,
  type VerticaQueryResult,
} from 'vertica-nodejs';

import type {
  BoundedQueryRequest,
  ConnectionConfig,
  DatabaseConnection,
  QueryResult,
  QueryRow,
} from '../interfaces';
import type { VerticaConnectionPool } from './runtime';

export type VerticaConnectionConfig = Extract<ConnectionConfig, { readonly driver: 'vertica' }>;
export type VerticaDatabaseConnection = DatabaseConnection & {
  readonly driver: 'vertica';
  readonly config: VerticaConnectionConfig;
};

export interface ManagedVerticaClient {
  readonly client: Client;
  closed: boolean;
  /** The session still has the configured search path. */
  searchPathSet?: boolean;
}

export interface VerticaRuntimeState {
  readonly pool: VerticaConnectionPool;
  readonly connection: VerticaDatabaseConnection;
  readonly resolvedDatabase: string;
  readonly resolvedSchema?: string;
  readonly configuredSchema?: string;
}

export interface VerticaHealthCheckResult {
  readonly database: string;
  readonly schema?: string;
}

export interface VerticaQueryLifecycle {
  readonly cancelled: boolean;
  readonly timedOut: boolean;
  dispose(): void;
}

export interface ActiveVerticaQuery {
  readonly state: VerticaRuntimeState;
  readonly managedClient: ManagedVerticaClient;
}

export interface VerticaQueueItem {
  readonly kind: 'page' | 'done' | 'error';
  readonly page?: import('../interfaces').QueryResultPage;
  readonly error?: Error;
  readonly resume?: () => void;
}

export interface VerticaBoundedQueryRequest extends BoundedQueryRequest {
  readonly values?: readonly unknown[];
}

export function requireVerticaConnectionConfig(config: ConnectionConfig): VerticaConnectionConfig {
  if (config.driver !== 'vertica') {
    throw new Error(`Expected a Vertica connection config, received '${config.driver}'.`);
  }

  return config;
}

export function requireVerticaDatabaseConnection(connection: DatabaseConnection): VerticaDatabaseConnection {
  if (connection.driver !== 'vertica' || connection.config.driver !== 'vertica') {
    throw new Error(`Expected a Vertica runtime connection, received '${connection.driver}'.`);
  }

  return connection as VerticaDatabaseConnection;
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
    ? `The Vertica query exceeded the configured timeout of ${timeoutSeconds} seconds.`
    : 'The Vertica query exceeded the configured timeout.';
}

export function buildMetadataRequest(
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

export function buildHealthCheckSuccessMessage(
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

export function normalizeVerticaQueryResult<Row = unknown>(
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

// Vertica's own type ids. The result engine compares numbers only in columns it knows to be numeric.
const VERTICA_TYPE_NAMES = new Map<number, string>([
  [5, 'boolean'], [6, 'bigint'], [7, 'float8'], [8, 'char'], [9, 'varchar'], [10, 'date'], [11, 'time'], [12, 'timestamp'],
  [13, 'timestamptz'], [15, 'timetz'], [16, 'numeric'], [17, 'varbinary'], [20, 'uuid'], [115, 'long varchar'], [116, 'long varbinary'], [117, 'binary'],
]);

/** Vertica integers are 64-bit: the driver's number would silently lose digits past 2^53. */
export function parseVerticaInteger(value: string): number | string {
  const number = Number(value);
  // Up to 15 characters is always exact.
  if (value.length < 16) return number;
  return Number.isSafeInteger(number) ? number : value;
}

export function toColumns(fields: readonly VerticaField[] | undefined): QueryResult['columns'] {
  if (!fields) {
    return [];
  }

  return fields.map((field) => ({
    name: field.name,
    type: VERTICA_TYPE_NAMES.get(field.dataTypeID ?? -1),
  }));
}

export function toQueryRow(row: unknown): QueryRow {
  // The driver builds a new array for every row, so it needs no copy.
  if (Array.isArray(row)) {
    return row;
  }

  if (row && typeof row === 'object') {
    return Object.values(row as Record<string, unknown>);
  }

  return [row];
}

export function toQueryStats(rowCount: number, startedAt: number) {
  return {
    rowCount,
    executionTimeMs: Date.now() - startedAt,
  };
}

export function isVerticaNullable(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 't' || normalized === 'true';
  }

  return false;
}

export function createAsyncQueue() {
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

export function createQueryLifecycle(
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

export function normalizeVerticaError(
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
