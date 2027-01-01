import http from 'node:http';
import https from 'node:https';

import type {
  Query as TrinoQuery,
  QueryResult as TrinoQueryResult,
  Trino,
} from 'trino-client';

import type {
  ConnectionConfig,
  DatabaseConnection,
  QueryResult,
  QueryResultPage,
} from '../interfaces';
import { requireTrinoConnectionConfig } from './config';

export interface InternalTrinoClientConfig {
  transformResponse?: (body: unknown) => unknown;
  timeout?: number;
  httpAgent?: http.Agent;
  httpsAgent?: https.Agent;
  headers?: Record<string, string>;
}

export type TrinoWithInternals = Pick<Trino, 'query' | 'cancel'> & {
  readonly client: {
    readonly clientConfig: InternalTrinoClientConfig;
  };
};

export interface TrinoRuntimeState {
  readonly client: TrinoWithInternals;
  readonly connection: DatabaseConnection;
  readonly loopback: boolean;
  readonly httpAgent: http.Agent;
  readonly httpsAgent: https.Agent;
}

export interface QueryLifecycleState {
  queryId?: string;
  cancelled: boolean;
  timedOut: boolean;
}

export interface QueryErrorLocation {
  readonly lineNumber?: number;
  readonly columnNumber?: number;
}

export function toServerUrl(config: ConnectionConfig): string {
  const trinoConfig = requireTrinoConnectionConfig(config);
  return `${trinoConfig.settings.ssl ? 'https' : 'http'}://${trinoConfig.settings.host}:${trinoConfig.settings.port}`;
}

export function trimOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function buildHealthCheckSuccessMessage(config: ConnectionConfig): string {
  const trinoConfig = requireTrinoConnectionConfig(config);
  const serverUrl = toServerUrl(trinoConfig);
  const user = trimOptional(trinoConfig.settings.user);
  const catalog = trimOptional(trinoConfig.settings.catalog);
  const schema = trimOptional(trinoConfig.settings.schema);
  const defaultContext = catalog && schema ? `${catalog}.${schema}` : catalog ?? schema;

  if (user && defaultContext) {
    return `Connection verified. Trino is reachable at ${serverUrl} as ${user} with default context ${defaultContext}.`;
  }

  if (user) {
    return `Connection verified. Trino is reachable at ${serverUrl} as ${user}.`;
  }

  if (defaultContext) {
    return `Connection verified. Trino is reachable at ${serverUrl} with default context ${defaultContext}.`;
  }

  return `Connection verified. Trino is reachable at ${serverUrl}.`;
}

export function escapeSqlString(value: string): string {
  return value.replaceAll("'", "''");
}

export function escapeSqlIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export function normalizeTimeoutMs(timeoutSeconds: number | undefined): number | undefined {
  if (timeoutSeconds === undefined || timeoutSeconds <= 0) {
    return undefined;
  }

  return Math.trunc(timeoutSeconds * 1000);
}

export function formatTimeoutMessage(timeoutSeconds: number): string {
  return `The Trino query exceeded the configured timeout of ${timeoutSeconds} seconds.`;
}

export async function withTimeoutGuard<T>(
  action: Promise<T>,
  timeoutSeconds: number | undefined,
  onTimeout: () => void,
): Promise<T> {
  const timeoutMs = normalizeTimeoutMs(timeoutSeconds);
  if (timeoutMs === undefined || timeoutSeconds === undefined) {
    return action;
  }

  const timeoutToken = Symbol('timeout');
  let timeoutHandle: NodeJS.Timeout | undefined;

  const settledAction = action.then(
    (value) => ({ status: 'fulfilled' as const, value }),
    (error) => ({ status: 'rejected' as const, error }),
  );

  try {
    const outcome = await Promise.race([
      settledAction,
      new Promise<typeof timeoutToken>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(timeoutToken), timeoutMs);
      }),
    ]);

    if (outcome === timeoutToken) {
      onTimeout();
      throw new Error(formatTimeoutMessage(timeoutSeconds));
    }

    if (outcome.status === 'rejected') {
      throw outcome.error;
    }

    return outcome.value;
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

export function toQueryStats(stats: TrinoQueryResult['stats']) {
  if (!stats) {
    return undefined;
  }

  return {
    rowCount: stats.processedRows,
    executionTimeMs: stats.elapsedTimeMillis ?? stats.wallTimeMillis,
    bytesRead: stats.processedBytes ?? stats.physicalInputBytes,
  };
}

export function throwIfQueryFailed(result: TrinoQueryResult): void {
  if (!result.error) {
    return;
  }

  const details = [result.error.errorName, result.error.message].filter(Boolean).join(': ');
  const error = new Error(details.length > 0 ? details : 'The Trino query failed.') as Error & {
    queryLocation?: { readonly line: number; readonly column: number };
  };
  const errorLocation = (result.error as { readonly errorLocation?: QueryErrorLocation }).errorLocation;
  if (errorLocation?.lineNumber !== undefined && errorLocation.columnNumber !== undefined) {
    error.queryLocation = {
      line: errorLocation.lineNumber,
      column: errorLocation.columnNumber,
    };
  }

  throw error;
}

export function toColumns(result: TrinoQueryResult) {
  return result.columns?.map((column) => ({ name: column.name, type: column.type }));
}

export function toRows(result: TrinoQueryResult): readonly (readonly unknown[])[] {
  return result.data ?? [];
}

export function toPage(
  pageNumber: number,
  columns: QueryResult['columns'],
  rows: readonly (readonly unknown[])[],
  isLast: boolean,
  result: Pick<TrinoQueryResult, 'id' | 'stats'>,
): QueryResultPage {
  return {
    columns,
    rows,
    pageNumber,
    isLast,
    queryId: result.id,
    stats: toQueryStats(result.stats),
  };
}

/**
 * The statement API takes one statement without a terminator. Removes one final `;` that is SQL code:
 * strings, quoted identifiers and comments are consumed whole, and anything after the `;` stays.
 */
export function stripTrailingSemicolon(sql: string): string {
  let last: RegExpExecArray | undefined;
  const tokens = /'[^']*'?|"[^"]*"?|--[^\n\r]*|\/\*[\s\S]*?(?:\*\/|$)|\s+|[^'"\s/-]+|./g;
  for (let token = tokens.exec(sql); token; token = tokens.exec(sql)) {
    if (!/^(\s|--|\/\*)/.test(token[0])) last = token;
  }
  if (!last || /^['"]/.test(last[0]) || !last[0].endsWith(';')) return sql;
  const at = last.index + last[0].length - 1;
  return (sql.slice(0, at) + sql.slice(at + 1)).trimEnd();
}

export function buildQuery(config: ConnectionConfig, sql: string): TrinoQuery {
  const trinoConfig = requireTrinoConnectionConfig(config);
  return {
    query: stripTrailingSemicolon(sql),
    catalog: trimOptional(trinoConfig.settings.catalog),
    schema: trimOptional(trinoConfig.settings.schema),
    user: trimOptional(trinoConfig.settings.user),
    session: trinoConfig.settings.properties,
    extraHeaders: trinoConfig.settings.headers,
  };
}

export function inferTableType(value: unknown): 'table' | 'view' {
  return String(value).toUpperCase() === 'VIEW' ? 'view' : 'table';
}
