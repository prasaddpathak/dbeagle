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
import { clampFetchSize, nextFetchSize, rowBytes, type BatchSize } from './batches';

interface Batch extends BatchSize {
  readonly values: readonly (readonly unknown[])[];
  readonly fields: Parameters<typeof toColumns>[0];
  /** The read was stopped because its rows alone exceed what the caller can keep. */
  readonly overQuota: boolean;
}

/**
 * One cursor read, measured as the rows arrive. A read cannot be shortened once sent, so when its rows
 * pass `maxBytes` the connection is dropped and the rows received so far are returned: the caller's
 * quota rejects them before the rest of the read could have mattered.
 */
async function readBatch(
  session: PostgresClientGuard,
  cursor: Cursor<unknown[]>,
  requested: number,
  maxBytes: number,
): Promise<Batch> {
  const received: unknown[][] = [];
  let bytes = 0;
  let largestRowBytes = 0;
  let overQuota = false;
  let fields: Batch['fields'];
  const onRow = (row: unknown[], result: { readonly fields?: Batch['fields'] }) => {
    const size = rowBytes(row);
    bytes += size;
    largestRowBytes = Math.max(largestRowBytes, size);
    fields = result.fields;
    received.push(row);
    if (bytes > maxBytes && !overQuota) {
      overQuota = true;
      session.abandon(new Error('Result memory quota reached.'));
    }
  };

  cursor.on('row', onRow);
  try {
    const read = await session.run(() => readCursor(cursor, requested));
    return { values: read.rows, fields: read.result?.fields, rows: read.rows.length, bytes, largestRowBytes, overQuota: false };
  } catch (error) {
    if (!overQuota) {
      throw error;
    }
    return { values: received, fields, rows: received.length, bytes, largestRowBytes, overQuota };
  } finally {
    cursor.removeListener('row', onRow);
  }
}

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
    const { pageSize } = request;
    // One row past maxRows is what tells the caller that the result was cut short.
    const wanted = request.maxRows === undefined ? Number.POSITIVE_INFINITY : request.maxRows + 1;
    // The first read is one page and the row that says whether another follows.
    let fetchSize = clampFetchSize(pageSize + 1);
    let fetched = 0;
    let buffered: readonly (readonly unknown[])[] = [];
    let offset = 0;
    let exhausted = false;
    let overQuota = false;
    let columns: ReturnType<typeof toColumns> = [];
    let pageNumber = 0;
    let rowCount = 0;

    while (true) {
      let waited = false;
      while (!exhausted && !overQuota && buffered.length - offset <= pageSize) {
        const requested = Math.min(fetchSize, wanted - fetched);
        const batch = await readBatch(session, activeCursor, requested, request.maxBytes ?? Number.POSITIVE_INFINITY);
        throwIfStopped(lifecycle, request.timeoutSeconds);
        buffered = buffered.slice(offset).concat(batch.values);
        offset = 0;
        fetched += batch.rows;
        overQuota = batch.overQuota;
        // The extra row proves truncation. Never fetch past it, even for a non-aligned last page.
        exhausted = !overQuota && (batch.rows === 0 || fetched >= wanted);
        fetchSize = nextFetchSize(requested, batch);
        if (columns.length === 0) {
          columns = toColumns(batch.fields);
        }
        waited = true;
      }

      if (!waited) {
        // Pages already in memory would otherwise be handed over back to back, holding up other requests.
        await new Promise<void>((resolve) => setImmediate(resolve));
        throwIfStopped(lifecycle, request.timeoutSeconds);
      }

      const rows = buffered.slice(offset, offset + pageSize);
      offset += rows.length;
      rowCount += rows.length;
      const isLast = exhausted && offset >= buffered.length;
      yield {
        columns,
        rows,
        pageNumber,
        isLast,
        queryId,
        stats: toQueryStats(rowCount, startedAt),
      };

      if (isLast) {
        return;
      }

      if (overQuota && offset >= buffered.length) {
        throw new Error('Result memory quota reached. Release results or reduce maxRows.');
      }

      pageNumber += 1;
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
    // A side-channel cancel can still be in transit when the cursor finishes.
    const cancelled = activeQueries.get(queryId)?.cancelSent;
    activeQueries.delete(queryId);
    if (guard) {
      await closeQuery(guard, cursor);
      state.active.delete(guard);
      guard.release(cancelled);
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
    // A side-channel cancel can still be in transit when the cursor finishes.
    const cancelled = activeQueries.get(queryId)?.cancelSent;
    activeQueries.delete(queryId);
    if (guard) {
      await closeQuery(guard, cursor);
      state.active.delete(guard);
      guard.release(cancelled);
    }
  }
}
