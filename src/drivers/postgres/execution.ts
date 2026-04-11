import { randomUUID } from 'node:crypto';

import Cursor from 'pg-cursor';

import type {
  DatabaseConnection,
  QueryResult,
  QueryResultPage,
  StreamQueryRequest,
} from '../interfaces';
import type {
  ActivePostgresQuery,
  PostgresBoundedQueryRequest,
  PostgresPoolClient,
  PostgresQueryLifecycle,
  PostgresRuntimeState,
} from './shared';
import {
  applySessionSettings,
  createQueryLifecycle,
  formatTimeoutMessage,
  normalizePostgresError,
  readCursor,
  safeCloseCursor,
  toColumns,
  toQueryStats,
} from './shared';

export async function* streamPostgresQuery(options: {
  readonly state: PostgresRuntimeState;
  readonly connection: DatabaseConnection;
  readonly request: StreamQueryRequest;
  readonly activeQueries: Map<string, ActivePostgresQuery>;
  readonly cancelQuery: (connection: DatabaseConnection, queryId: string) => Promise<void>;
}): AsyncIterable<QueryResultPage> {
  const { state, connection, request, activeQueries, cancelQuery } = options;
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

  activeQueries.set(queryId, { state, processId });

  try {
    await applySessionSettings(client, state, request.timeoutSeconds);
    lifecycle = createQueryLifecycle(
      request.abortSignal,
      request.timeoutSeconds,
      async () => cancelQuery(connection, queryId),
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
    activeQueries.delete(queryId);
    await safeCloseCursor(cursor);
    client.release();
  }
}

export async function runBoundedPostgresQuery(options: {
  readonly state: PostgresRuntimeState;
  readonly request: PostgresBoundedQueryRequest;
  readonly activeQueries: Map<string, ActivePostgresQuery>;
  readonly cancelQuery: (connection: DatabaseConnection, queryId: string) => Promise<void>;
}): Promise<QueryResult> {
  const { state, request, activeQueries, cancelQuery } = options;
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

  activeQueries.set(queryId, { state, processId });

  try {
    await applySessionSettings(client, state, request.timeoutSeconds);
    lifecycle = createQueryLifecycle(
      undefined,
      request.timeoutSeconds,
      async () => cancelQuery(state.connection, queryId),
    );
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
    activeQueries.delete(queryId);
    await safeCloseCursor(cursor);
    client.release();
  }
}
