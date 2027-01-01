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
  ConnectionConfig,
  DatabaseConnection,
  QueryResult,
} from '../interfaces';
import { CANCEL_GRACE_MS } from '../deadlines';
import { PostgresClientGuard } from './guard';

export type PostgresConnectionConfig = Extract<ConnectionConfig, { readonly driver: 'postgres' }>;
export type PostgresDatabaseConnection = DatabaseConnection & {
  readonly driver: 'postgres';
  readonly config: PostgresConnectionConfig;
};
export type PostgresPoolClient = PoolClient & {
  readonly processID?: number;
};

export interface PostgresRuntimeState {
  readonly pool: Pool;
  readonly connection: PostgresDatabaseConnection;
  readonly resolvedDatabase: string;
  readonly resolvedSchema?: string;
  readonly configuredSchema?: string;
  /** Clients currently checked out, so a disconnect can give up on unresponsive ones. */
  readonly active: Set<PostgresClientGuard>;
}

export interface PostgresHealthCheckResult {
  readonly database: string;
  readonly schema?: string;
}

export interface PostgresQueryLifecycle {
  readonly cancelled: boolean;
  readonly timedOut: boolean;
  /** Resolves on the first cancel or timeout. */
  readonly requested: Promise<void>;
  dispose(): void;
}

export interface ActivePostgresQuery {
  cancelSent?: boolean;
  cancelling?: Promise<void>;
  /** A command of this query is running on the server, so a cancel has something to interrupt. */
  busy?: boolean;
  /** Cancelled between commands: the query only has to stop before its next one. */
  stopRequested?: boolean;
  readonly state: PostgresRuntimeState;
  readonly processId: number;
}

export interface CursorReadResult {
  readonly rows: readonly (readonly unknown[])[];
  readonly result: QueryArrayResult<unknown[]>;
}

export interface PostgresBoundedQueryRequest extends BoundedQueryRequest {
  readonly values?: readonly unknown[];
}

const POSTGRES_TYPE_NAMES = new Map<number, string>(
  Object.entries(pgTypes.builtins).map(([name, oid]) => [
    oid,
    name.startsWith('_') ? `${name.slice(1).toLowerCase()}[]` : name.toLowerCase(),
  ]),
);

// vertica-nodejs overwrites parsers in the pg-types registry it shares with pg, under its own type ids.
// Two of them are PostgreSQL's bool (16) and bytea (17), so PostgreSQL clients bring their own.
const OWN_TEXT_PARSERS = new Map<number, (value: string) => unknown>([
  [pgTypes.builtins.BOOL, (value) => value === 't'],
  // Kept as the server's \x hex text: a Buffer would reach results as base64.
  [pgTypes.builtins.BYTEA, (value) => value],
  // A Date shifts days and drops microseconds; keep the server's text.
  [pgTypes.builtins.DATE, (value) => value],
  [pgTypes.builtins.TIMESTAMP, (value) => value],
  [pgTypes.builtins.TIMESTAMPTZ, (value) => value],
]);

export const POSTGRES_TYPES: NonNullable<ClientConfig['types']> = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    (format === 'binary' ? undefined : OWN_TEXT_PARSERS.get(oid))
      ?? pgTypes.getTypeParser(oid, format as 'text')) as NonNullable<ClientConfig['types']>['getTypeParser'],
};

export function requirePostgresConnectionConfig(config: ConnectionConfig): PostgresConnectionConfig {
  if (config.driver !== 'postgres') {
    throw new Error(`Expected a PostgreSQL connection config, received '${config.driver}'.`);
  }

  return config;
}

export function requirePostgresDatabaseConnection(connection: DatabaseConnection): PostgresDatabaseConnection {
  if (connection.driver !== 'postgres' || connection.config.driver !== 'postgres') {
    throw new Error(`Expected a PostgreSQL runtime connection, received '${connection.driver}'.`);
  }

  return connection as PostgresDatabaseConnection;
}

export function trimOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function toTimeoutMs(timeoutSeconds: number | undefined): number {
  return timeoutSeconds !== undefined && timeoutSeconds > 0 ? Math.trunc(timeoutSeconds * 1000) : 0;
}

function toStatementTimeout(timeoutSeconds: number | undefined): false | number {
  const timeoutMs = toTimeoutMs(timeoutSeconds);
  return timeoutMs > 0 ? timeoutMs : false;
}

export function formatTimeoutMessage(timeoutSeconds: number | undefined): string {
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
    types: POSTGRES_TYPES,
  };
}

export function buildPoolConfig(config: PostgresConnectionConfig): PoolConfig {
  return {
    ...buildClientConfig(config),
    max: config.settings.maxPoolSize,
  };
}

export function buildMetadataRequest(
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

export function buildHealthCheckSuccessMessage(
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

export function toColumns(fields: readonly FieldDef[] | undefined): QueryResult['columns'] {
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

export function normalizePostgresError(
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

export async function safeCloseCursor(cursor: Cursor<unknown[]> | undefined): Promise<void> {
  if (!cursor) {
    return;
  }

  try {
    await cursor.close();
  } catch {
    return;
  }
}

export function readCursor(
  cursor: Cursor<unknown[]>,
  maxRows: number,
): Promise<CursorReadResult> {
  return new Promise((resolve, reject) => {
    cursor.read(maxRows, (error, rows, result) => {
      if (error) {
        reject(error);
        return;
      }

      // The cursor keeps its array until the next read; emptied, handed-over rows can be collected.
      resolve({
        rows: rows.splice(0),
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

async function setSessionSettings(
  client: PostgresPoolClient,
  configuredSchema: string | undefined,
  timeoutMs: number,
): Promise<void> {
  await client.query({
    text: "SELECT pg_catalog.set_config('statement_timeout', $1, false)",
    values: [String(timeoutMs)],
  });

  if (!configuredSchema) {
    return;
  }

  await client.query({
    text: "SELECT pg_catalog.set_config('search_path', $1, false)",
    values: [quoteSearchPathIdentifier(configuredSchema)],
  });
}

/** Per idle client, the statement timeout it is being given; undefined inside if that failed. */
const prepared = new WeakMap<PostgresPoolClient, Promise<number | undefined>>();

/**
 * Restores the settings as soon as a query is done, so that the next one does not wait a round trip for
 * them. Whatever the finished query changed is overwritten before the session is used again.
 */
export function prepareSession(
  client: PostgresPoolClient,
  configuredSchema: string | undefined,
  timeoutSeconds: number | undefined,
): void {
  const timeoutMs = toTimeoutMs(timeoutSeconds);
  prepared.set(client, setSessionSettings(client, configuredSchema, timeoutMs).then(() => timeoutMs, () => undefined));
}

export async function applySessionSettings(
  client: PostgresPoolClient,
  state: PostgresRuntimeState,
  timeoutSeconds: number | undefined,
): Promise<void> {
  const pending = prepared.get(client);
  prepared.delete(client);
  if ((await pending) !== toTimeoutMs(timeoutSeconds)) {
    await setSessionSettings(client, state.configuredSchema, toTimeoutMs(timeoutSeconds));
  }
}

/** Reconnects ahead of the next query, which would otherwise wait for it, after a cancel cost a session. */
export async function replaceDiscardedSession(
  state: PostgresRuntimeState,
  timeoutSeconds: number | undefined,
): Promise<void> {
  // An idle session is simply borrowed and returned. Failures are left for the next query to report.
  try {
    const client = (await state.pool.connect()) as PostgresPoolClient;
    if (!prepared.has(client)) {
      prepareSession(client, state.configuredSchema, timeoutSeconds);
    }
    client.release();
  } catch {
    return;
  }
}

export async function runHealthCheck(
  pool: Pool,
  config: PostgresConnectionConfig,
): Promise<PostgresHealthCheckResult> {
  const guard = new PostgresClientGuard((await pool.connect()) as PostgresPoolClient);
  const { client } = guard;
  const timeoutSeconds = config.settings.timeoutSeconds;
  const lifecycle = createQueryLifecycle(undefined, timeoutSeconds, async () => undefined, () =>
    guard.abandon(new Error(formatTimeoutMessage(timeoutSeconds))),
  );

  try {
    const configuredSchema = trimOptional(config.settings.schema);
    const result = await guard.run(() => client.query<{
      readonly database_name: string;
      readonly schema_name: string | null;
    }>(
      'SELECT current_database() AS database_name, current_schema() AS schema_name',
    ));
    const row = result.rows[0];
    if (!row?.database_name) {
      throw new Error('The PostgreSQL health check did not return the current database.');
    }

    if (configuredSchema) {
      await guard.run(() => validateConfiguredSchema(client, row.database_name, configuredSchema));
      prepareSession(client, configuredSchema, timeoutSeconds);
      return {
        database: row.database_name,
        schema: configuredSchema,
      };
    }

    prepareSession(client, undefined, timeoutSeconds);
    return {
      database: row.database_name,
      schema: row.schema_name ?? undefined,
    };
  } catch (error) {
    guard.noteError(error);
    throw error;
  } finally {
    lifecycle.dispose();
    guard.release();
  }
}

export function createQueryLifecycle(
  abortSignal: AbortSignal | undefined,
  timeoutSeconds: number | undefined,
  cancelQuery: () => Promise<void>,
  onUnresponsive?: () => void,
): PostgresQueryLifecycle {
  let cancelled = abortSignal?.aborted ?? false;
  let timedOut = false;
  let cancelRequested = false;
  let timeoutHandle: NodeJS.Timeout | undefined;
  let cancelListener: (() => void) | undefined;
  let graceHandle: NodeJS.Timeout | undefined;
  let announce: () => void = () => undefined;
  const requested = new Promise<void>((resolve) => {
    announce = resolve;
  });

  const requestCancellation = () => {
    if (cancelRequested) {
      return;
    }

    cancelRequested = true;
    announce();
    if (onUnresponsive) {
      graceHandle = setTimeout(onUnresponsive, CANCEL_GRACE_MS);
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
    requested,
    dispose() {
      if (cancelListener) {
        abortSignal?.removeEventListener('abort', cancelListener);
      }
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      clearTimeout(graceHandle);
    },
  };
}

export function toQueryStats(rowCount: number, startedAt: number) {
  return {
    rowCount,
    executionTimeMs: Date.now() - startedAt,
  };
}

export function createCancelClient(config: PostgresConnectionConfig): Client {
  return new Client(buildClientConfig(config));
}
