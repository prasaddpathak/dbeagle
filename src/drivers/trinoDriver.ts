import http from 'node:http';
import https from 'node:https';

import {
  BasicAuth,
  type Query as TrinoQuery,
  type QueryResult as TrinoQueryResult,
  Trino,
} from 'trino-client';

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
} from './interfaces';

interface InternalTrinoClientConfig {
  timeout?: number;
  httpAgent?: http.Agent;
  httpsAgent?: https.Agent;
}

type TrinoWithInternals = Pick<Trino, 'query' | 'cancel'> & {
  // `trino-client` does not expose timeout or agent configuration hooks publicly,
  // so phase 1.6 adapts the current internal client config in one place.
  readonly client: {
    readonly clientConfig: InternalTrinoClientConfig;
  };
};

interface TrinoRuntimeState {
  readonly client: TrinoWithInternals;
  readonly connection: DatabaseConnection;
  readonly httpAgent: http.Agent;
  readonly httpsAgent: https.Agent;
}

interface QueryLifecycleState {
  queryId?: string;
  cancelled: boolean;
  timedOut: boolean;
}

interface QueryErrorLocation {
  readonly lineNumber?: number;
  readonly columnNumber?: number;
}

function toServerUrl(config: ConnectionConfig): string {
  return `${config.ssl ? 'https' : 'http'}://${config.host}:${config.port}`;
}

function buildHealthCheckSuccessMessage(config: ConnectionConfig): string {
  const serverUrl = toServerUrl(config);
  const user = trimOptional(config.user);
  const catalog = trimOptional(config.catalog);
  const schema = trimOptional(config.schema);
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

function trimOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function escapeSqlString(value: string): string {
  return value.replaceAll("'", "''");
}

function escapeSqlIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function normalizeTimeoutMs(timeoutSeconds: number | undefined): number | undefined {
  if (timeoutSeconds === undefined || timeoutSeconds <= 0) {
    return undefined;
  }

  return Math.trunc(timeoutSeconds * 1000);
}

function formatTimeoutMessage(timeoutSeconds: number): string {
  return `The Trino query exceeded the configured timeout of ${timeoutSeconds} seconds.`;
}

async function withTimeoutGuard<T>(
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

function toQueryStats(stats: TrinoQueryResult['stats']) {
  if (!stats) {
    return undefined;
  }

  return {
    rowCount: stats.processedRows,
    executionTimeMs: stats.elapsedTimeMillis ?? stats.wallTimeMillis,
    bytesRead: stats.processedBytes ?? stats.physicalInputBytes,
  };
}

function throwIfQueryFailed(result: TrinoQueryResult): void {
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

function toColumns(result: TrinoQueryResult, fallback: QueryResult['columns'] = []) {
  return result.columns?.map((column) => ({ name: column.name, type: column.type })) ?? fallback;
}

function toRows(result: TrinoQueryResult): readonly (readonly unknown[])[] {
  return (result.data ?? []).map((row) => [...row]);
}

function toPage(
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

function buildQuery(config: ConnectionConfig, sql: string): TrinoQuery {
  return {
    query: sql,
    catalog: trimOptional(config.catalog),
    schema: trimOptional(config.schema),
    user: trimOptional(config.user),
    session: config.properties,
    extraHeaders: config.headers,
  };
}

function buildLimitedSql(sql: string, rowLimit: number): string {
  const trimmed = sql.trim().replace(/;+\s*$/, '');
  return `SELECT * FROM (${trimmed}) AS dbeagle_limited_query LIMIT ${rowLimit}`;
}

function inferTableType(value: unknown): TableInfo['type'] {
  return String(value).toUpperCase() === 'VIEW' ? 'view' : 'table';
}

export class TrinoDriver implements DatabaseDriver {
  readonly id = 'trino' as const;
  readonly displayName = 'Trino';
  readonly features = {
    supportsStreaming: true,
    supportsCancellation: true,
    supportsHealthChecks: true,
    supportsCustomHeaders: true,
    supportsSqlExecution: true,
    supportsSchemaIntrospection: true,
  } as const;

  private readonly runtimeStates = new Map<string, TrinoRuntimeState>();
  private readonly inFlightConnections = new Map<string, Promise<DatabaseConnection>>();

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
    this.destroyRuntimeState(connection.id);
  }

  async testConnection(config: ConnectionConfig): Promise<DriverHealthStatus> {
    const state = this.createRuntimeState(config);

    try {
      await this.runHealthCheck(state, config.timeoutSeconds);
      return { ok: true, message: buildHealthCheckSuccessMessage(config) };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : 'The Trino connection check failed.',
      };
    } finally {
      this.disposeRuntimeState(state);
    }
  }

  async execute(connection: DatabaseConnection, request: BoundedQueryRequest): Promise<QueryResult> {
    const state = this.requireRuntimeState(connection);
    const timeoutSeconds = request.timeoutSeconds ?? connection.config.timeoutSeconds;
    const querySql =
      request.purpose === 'preview' || request.purpose === 'chart'
        ? buildLimitedSql(request.sql, request.rowLimit)
        : request.sql;

    return this.withClientTimeout(state, timeoutSeconds, async () => {
      const iterator = await state.client.query(buildQuery(connection.config, querySql));
      const lifecycle = this.createQueryLifecycle(undefined, timeoutSeconds);
      const columnsFallback: QueryResult['columns'] = [];
      const rows: (readonly unknown[])[] = [];
      let columns = columnsFallback;
      let lastResult: TrinoQueryResult | undefined;
      let truncated = false;

      try {
        while (true) {
          const nextResult = await iterator.next();
          const result = nextResult.value;
          if (!result) {
            break;
          }

          this.captureQueryId(lifecycle, result, connection);
          throwIfQueryFailed(result);
          columns = toColumns(result, columns);
          lastResult = result;

          for (const row of toRows(result)) {
            rows.push(row);
            if (rows.length >= request.rowLimit) {
              truncated = !nextResult.done;
              if (truncated) {
                await this.cancel(connection, result.id);
              }
              break;
            }
          }

          if (truncated || nextResult.done) {
            break;
          }

          this.throwIfCancelledOrTimedOut(lifecycle, timeoutSeconds);
        }
      } finally {
        lifecycle.dispose();
      }

      const stats = toQueryStats(lastResult?.stats);
      return {
        columns,
        rows,
        rowCount: rows.length,
        executionTimeMs: stats?.executionTimeMs,
        queryId: lastResult?.id,
        truncated,
        stats,
      };
    });
  }

  async *stream(connection: DatabaseConnection, request: StreamQueryRequest): AsyncIterable<QueryResultPage> {
    const state = this.requireRuntimeState(connection);
    const timeoutSeconds = request.timeoutSeconds ?? connection.config.timeoutSeconds;
    const streamPages = async function* (driver: TrinoDriver): AsyncGenerator<QueryResultPage> {
      const iterator = await state.client.query(buildQuery(connection.config, request.sql));
      const lifecycle = driver.createQueryLifecycle(request.abortSignal, timeoutSeconds);
      const bufferedRows: (readonly unknown[])[] = [];
      let columns: QueryResult['columns'] = [];
      let pageNumber = 0;
      let producedPage = false;
      let pendingFullPage: QueryResultPage | undefined;
      let lastResult: TrinoQueryResult | undefined;

      try {
        while (true) {
          const nextResult = await iterator.next();
          const result = nextResult.value;
          if (!result) {
            break;
          }

          driver.captureQueryId(lifecycle, result, connection);
          throwIfQueryFailed(result);
          columns = toColumns(result, columns);
          lastResult = result;

          const rows = toRows(result);
          if (pendingFullPage && (!nextResult.done || rows.length > 0)) {
            yield pendingFullPage;
            producedPage = true;
            pendingFullPage = undefined;
          }

          for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
            bufferedRows.push(rows[rowIndex]);
            if (bufferedRows.length !== request.pageSize) {
              continue;
            }

            const pageRows = bufferedRows.splice(0, bufferedRows.length);
            const page = toPage(pageNumber, columns, pageRows, false, result);
            const hasMoreRowsInCurrentBatch = rowIndex < rows.length - 1;
            pageNumber += 1;

            if (hasMoreRowsInCurrentBatch) {
              yield page;
              producedPage = true;
              continue;
            }

            if (nextResult.done) {
              yield { ...page, isLast: true };
              producedPage = true;
            } else {
              pendingFullPage = page;
            }
          }

          if (nextResult.done) {
            break;
          }

          driver.throwIfCancelledOrTimedOut(lifecycle, timeoutSeconds);
        }

        if (pendingFullPage) {
          yield {
            ...pendingFullPage,
            isLast: true,
            queryId: lastResult?.id ?? pendingFullPage.queryId,
            stats: toQueryStats(lastResult?.stats) ?? pendingFullPage.stats,
          };
          producedPage = true;
        } else if (bufferedRows.length > 0 || !producedPage) {
          yield toPage(
            pageNumber,
            columns,
            [...bufferedRows],
            true,
            {
              id: lastResult?.id ?? lifecycle.queryId ?? connection.id,
              stats: lastResult?.stats,
            },
          );
        }
      } finally {
        lifecycle.dispose();
      }
    };

    yield* this.withClientTimeoutStream(state, timeoutSeconds, () => streamPages(this));
  }

  async cancel(connection: DatabaseConnection, queryId: string): Promise<void> {
    const state = this.requireRuntimeState(connection);
    await state.client.cancel(queryId);
  }

  async getCatalogs(connection: DatabaseConnection): Promise<readonly CatalogInfo[]> {
    const result = await this.execute(connection, {
      kind: 'bounded',
      sql: 'SHOW CATALOGS',
      rowLimit: 10_000,
      purpose: 'metadata',
      timeoutSeconds: connection.config.timeoutSeconds,
    });

    return result.rows.flatMap((row) => {
      const name = typeof row[0] === 'string' ? row[0] : undefined;
      return name ? [{ name }] : [];
    });
  }

  async getSchemas(connection: DatabaseConnection, catalog: string): Promise<readonly SchemaInfo[]> {
    const result = await this.execute(connection, {
      kind: 'bounded',
      sql: `SELECT schema_name FROM ${escapeSqlIdentifier(catalog)}.information_schema.schemata ORDER BY schema_name`,
      rowLimit: 10_000,
      purpose: 'metadata',
      timeoutSeconds: connection.config.timeoutSeconds,
    });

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
    const result = await this.execute(connection, {
      kind: 'bounded',
      sql:
        `SELECT table_name, table_type ` +
        `FROM ${escapeSqlIdentifier(catalog)}.information_schema.tables ` +
        `WHERE table_schema = '${escapeSqlString(schema)}' ` +
        `ORDER BY table_name`,
      rowLimit: 10_000,
      purpose: 'metadata',
      timeoutSeconds: connection.config.timeoutSeconds,
    });

    return result.rows.flatMap((row) => {
      const name = typeof row[0] === 'string' ? row[0] : undefined;
      return name
        ? [
            {
              catalog,
              schema,
              name,
              type: inferTableType(row[1]),
            },
          ]
        : [];
    });
  }

  async getColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
    table: string,
  ): Promise<readonly ColumnInfo[]> {
    const result = await this.execute(connection, {
      kind: 'bounded',
      sql:
        `SELECT column_name, data_type, is_nullable ` +
        `FROM ${escapeSqlIdentifier(catalog)}.information_schema.columns ` +
        `WHERE table_schema = '${escapeSqlString(schema)}' ` +
        `AND table_name = '${escapeSqlString(table)}' ` +
        `ORDER BY ordinal_position`,
      rowLimit: 10_000,
      purpose: 'metadata',
      timeoutSeconds: connection.config.timeoutSeconds,
    });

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

  private createRuntimeState(config: ConnectionConfig): TrinoRuntimeState {
    const user = trimOptional(config.user);
    const password = trimOptional(config.password);
    if (password && !user) {
      throw new Error('Trino basic authentication requires a user name.');
    }

    const httpAgent = new http.Agent({ keepAlive: true });
    const httpsAgent = new https.Agent({ keepAlive: true });
    const client = Trino.create({
      server: toServerUrl(config),
      catalog: trimOptional(config.catalog),
      schema: trimOptional(config.schema),
      auth: password && user ? new BasicAuth(user, password) : undefined,
      session: config.properties,
      extraHeaders: config.headers,
      // Phase 1.6 keeps TLS validation strict; finer certificate controls belong with future advanced connection settings.
      ssl: config.ssl ? { rejectUnauthorized: true } : undefined,
    }) as unknown as TrinoWithInternals;

    client.client.clientConfig.httpAgent = httpAgent;
    client.client.clientConfig.httpsAgent = httpsAgent;

    return {
      client,
      httpAgent,
      httpsAgent,
      connection: {
        id: config.id,
        driver: this.id,
        config,
        connectedAt: new Date().toISOString(),
      },
    };
  }

  private destroyRuntimeState(connectionId: string): void {
    const state = this.runtimeStates.get(connectionId);
    if (!state) {
      return;
    }

    this.disposeRuntimeState(state);
    this.runtimeStates.delete(connectionId);
  }

  private async connectInternal(config: ConnectionConfig): Promise<DatabaseConnection> {
    const state = this.createRuntimeState(config);

    try {
      await this.runHealthCheck(state, config.timeoutSeconds);
    } catch (error) {
      this.disposeRuntimeState(state);
      throw error;
    }

    this.destroyRuntimeState(state.connection.id);
    this.runtimeStates.set(state.connection.id, state);
    return state.connection;
  }

  private requireRuntimeState(connection: DatabaseConnection): TrinoRuntimeState {
    const state = this.runtimeStates.get(connection.id);
    if (!state) {
      throw new Error(`No active Trino runtime exists for connection ${connection.config.name}.`);
    }

    return state;
  }

  private async runHealthCheck(state: TrinoRuntimeState, timeoutSeconds: number | undefined): Promise<void> {
    await withTimeoutGuard(
      this.withClientTimeout(state, timeoutSeconds, async () => {
        const iterator = await state.client.query(
          buildQuery(state.connection.config, 'SELECT 1 AS dbeagle_healthcheck'),
        );
        const result = await iterator.next();
        if (result.value) {
          throwIfQueryFailed(result.value);
        }
      }),
      timeoutSeconds,
      () => {
        state.httpAgent.destroy();
        state.httpsAgent.destroy();
      },
    );
  }

  private async withClientTimeout<T>(
    state: TrinoRuntimeState,
    timeoutSeconds: number | undefined,
    action: () => Promise<T>,
  ): Promise<T> {
    const clientConfig = state.client.client.clientConfig;
    const previousTimeout = clientConfig.timeout;
    clientConfig.timeout = normalizeTimeoutMs(timeoutSeconds);

    try {
      return await action();
    } finally {
      clientConfig.timeout = previousTimeout;
    }
  }

  private async *withClientTimeoutStream<T>(
    state: TrinoRuntimeState,
    timeoutSeconds: number | undefined,
    action: () => AsyncGenerator<T>,
  ): AsyncGenerator<T> {
    const clientConfig = state.client.client.clientConfig;
    const previousTimeout = clientConfig.timeout;
    clientConfig.timeout = normalizeTimeoutMs(timeoutSeconds);

    try {
      yield* action();
    } finally {
      clientConfig.timeout = previousTimeout;
    }
  }

  private createQueryLifecycle(
    abortSignal: AbortSignal | undefined,
    timeoutSeconds: number | undefined,
  ): QueryLifecycleState & { dispose: () => void } {
    const lifecycle: QueryLifecycleState & {
      dispose: () => void;
      cancelListener: (() => void) | undefined;
      timeoutHandle?: NodeJS.Timeout;
    } = {
      cancelled: abortSignal?.aborted ?? false,
      timedOut: false,
      dispose: () => {
        if (lifecycle.cancelListener) {
          abortSignal?.removeEventListener('abort', lifecycle.cancelListener);
        }
        if (lifecycle.timeoutHandle) {
          clearTimeout(lifecycle.timeoutHandle);
        }
      },
      cancelListener: undefined,
    };

    if (abortSignal) {
      lifecycle.cancelListener = () => {
        lifecycle.cancelled = true;
      };
      abortSignal.addEventListener('abort', lifecycle.cancelListener);
    }

    if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
      lifecycle.timeoutHandle = setTimeout(() => {
        lifecycle.timedOut = true;
      }, timeoutSeconds * 1000);
    }

    return lifecycle;
  }

  private captureQueryId(
    lifecycle: QueryLifecycleState,
    result: TrinoQueryResult,
    connection: DatabaseConnection,
  ): void {
    lifecycle.queryId = result.id;

    if (lifecycle.cancelled || lifecycle.timedOut) {
      void this.cancel(connection, result.id).catch(() => undefined);
    }
  }

  private throwIfCancelledOrTimedOut(
    lifecycle: QueryLifecycleState,
    timeoutSeconds: number | undefined,
  ): void {
    if (lifecycle.cancelled) {
      throw new Error('The Trino query was cancelled.');
    }

    if (lifecycle.timedOut) {
      throw new Error(formatTimeoutMessage(timeoutSeconds ?? 0));
    }
  }

  private disposeRuntimeState(state: TrinoRuntimeState): void {
    state.httpAgent.destroy();
    state.httpsAgent.destroy();
  }
}
