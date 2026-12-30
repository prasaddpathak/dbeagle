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
import { CLOSE_DEADLINE_MS, settlesWithin } from '../deadlines';
import { PostgresClientGuard } from './guard';

function stoppedError(lifecycle: PostgresQueryLifecycle, timeoutSeconds: number | undefined): Error {
  return new Error(lifecycle.cancelled ? 'The PostgreSQL query was cancelled.' : formatTimeoutMessage(timeoutSeconds));
}

function throwIfStopped(lifecycle: PostgresQueryLifecycle, timeoutSeconds: number | undefined): void {
  if (lifecycle.cancelled || lifecycle.timedOut) {
    throw stoppedError(lifecycle, timeoutSeconds);
  }
}

/** Waits for a pool client, but not past a cancel or timeout. A client that arrives late goes straight back. */
async function checkoutClient(
  state: PostgresRuntimeState,
  lifecycle: PostgresQueryLifecycle,
  timeoutSeconds: number | undefined,
): Promise<PostgresPoolClient> {
  const pending = state.pool.connect() as Promise<PostgresPoolClient>;
  const client = await Promise.race([pending, lifecycle.requested.then(() => undefined)]);
  if (!client) {
    void pending.then((late) => late.release(), () => undefined);
    throw stoppedError(lifecycle, timeoutSeconds);
  }

  return client;
}

async function closeQuery(guard: PostgresClientGuard, cursor: Cursor<unknown[]> | undefined): Promise<void> {
  if (!cursor || guard.broken) {
    return;
  }

  // Closing waits for the server's ready message, which a silent server never sends.
  if (!(await settlesWithin(guard.run(() => safeCloseCursor(cursor)), CLOSE_DEADLINE_MS))) {
    guard.abandon(new Error('The PostgreSQL server did not respond while closing the query.'));
  }
}

export async function* streamPostgresQuery(options: {
  readonly state: PostgresRuntimeState;
  readonly connection: DatabaseConnection;
  readonly request: StreamQueryRequest;
  readonly activeQueries: Map<string, ActivePostgresQuery>;
  readonly cancelQuery: (connection: DatabaseConnection, queryId: string) => Promise<void>;
}): AsyncIterable<QueryResultPage> {
  const { state, connection, request, activeQueries, cancelQuery } = options;
  const startedAt = Date.now();
  const queryId = randomUUID();
  let guard: PostgresClientGuard | undefined;
  let cursor: Cursor<unknown[]> | undefined;
  const lifecycle = createQueryLifecycle(
    request.abortSignal,
    request.timeoutSeconds,
    async () => cancelQuery(connection, queryId),
    () => guard?.abandon(new Error('The PostgreSQL server did not respond to the cancel request.')),
  );

  try {
    const client = await checkoutClient(state, lifecycle, request.timeoutSeconds);
    const processId = client.processID;
    guard = new PostgresClientGuard(client);
    const session = guard;
    if (!Number.isInteger(processId) || processId === undefined) {
      throw new Error('The PostgreSQL client did not expose a backend process id for cancellation.');
    }

    activeQueries.set(queryId, { state, processId });
    state.active.add(session);
    await session.run(() => applySessionSettings(client, state, request.timeoutSeconds));
    throwIfStopped(lifecycle, request.timeoutSeconds);
    cursor = client.query(new Cursor<unknown[]>(request.sql, undefined, { rowMode: 'array' }));
    const activeCursor = cursor;
    const read = () => session.run(() => readCursor(activeCursor, request.pageSize));

    let pending = await read();
    throwIfStopped(lifecycle, request.timeoutSeconds);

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
      const next = await read();
      throwIfStopped(lifecycle, request.timeoutSeconds);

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
    guard?.noteError(error);
    throw normalizePostgresError(error, {
      sql: request.sql,
      timeoutSeconds: request.timeoutSeconds,
      lifecycle,
    });
  } finally {
    lifecycle.dispose();
    activeQueries.delete(queryId);
    if (guard) {
      await closeQuery(guard, cursor);
      state.active.delete(guard);
      guard.release();
    }
  }
}

export async function runBoundedPostgresQuery(options: {
  readonly state: PostgresRuntimeState;
  readonly request: PostgresBoundedQueryRequest;
  readonly activeQueries: Map<string, ActivePostgresQuery>;
  readonly cancelQuery: (connection: DatabaseConnection, queryId: string) => Promise<void>;
}): Promise<QueryResult> {
  const { state, request, activeQueries, cancelQuery } = options;
  const startedAt = Date.now();
  const queryId = randomUUID();
  let guard: PostgresClientGuard | undefined;
  let cursor: Cursor<unknown[]> | undefined;
  const lifecycle = createQueryLifecycle(
    undefined,
    request.timeoutSeconds,
    async () => cancelQuery(state.connection, queryId),
    () => guard?.abandon(new Error('The PostgreSQL server did not respond to the cancel request.')),
  );

  try {
    const client = await checkoutClient(state, lifecycle, request.timeoutSeconds);
    const processId = client.processID;
    guard = new PostgresClientGuard(client);
    const session = guard;
    if (!Number.isInteger(processId) || processId === undefined) {
      throw new Error('The PostgreSQL client did not expose a backend process id for cancellation.');
    }

    activeQueries.set(queryId, { state, processId });
    state.active.add(session);
    await session.run(() => applySessionSettings(client, state, request.timeoutSeconds));
    throwIfStopped(lifecycle, request.timeoutSeconds);
    cursor = client.query(
      new Cursor<unknown[]>(request.sql, request.values ? [...request.values] : undefined, { rowMode: 'array' }),
    );
    const activeCursor = cursor;

    const result = await session.run(() => readCursor(activeCursor, request.rowLimit + 1));
    throwIfStopped(lifecycle, request.timeoutSeconds);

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
    guard?.noteError(error);
    throw normalizePostgresError(error, {
      sql: request.sql,
      timeoutSeconds: request.timeoutSeconds,
      lifecycle,
    });
  } finally {
    lifecycle.dispose();
    activeQueries.delete(queryId);
    if (guard) {
      await closeQuery(guard, cursor);
      state.active.delete(guard);
      guard.release();
    }
  }
}
