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
  prepareSession,
  readCursor,
  replaceDiscardedSession,
  safeCloseCursor,
  toColumns,
  toQueryStats,
} from './shared';
import { CLOSE_DEADLINE_MS, settlesWithin } from '../deadlines';
import { PostgresClientGuard } from './guard';
import { clampFetchSize, nextFetchSize, rowBytes, type BatchSize } from './batches';
import { RowQueue } from './rows';

interface Batch extends BatchSize {
  readonly requested: number;
  readonly fields: Parameters<typeof toColumns>[0];
  /** The read was stopped because its rows alone exceed what the caller can keep. */
  readonly overQuota: boolean;
}

/** Runs one server command of a query, noted so that a cancel knows whether there is one to interrupt. */
async function serve<T>(session: PostgresClientGuard, active: ActivePostgresQuery, step: () => PromiseLike<T>): Promise<T> {
  active.busy = true;
  try {
    return await session.run(step);
  } finally {
    active.busy = false;
  }
}

/**
 * One cursor read, measured and queued as the rows arrive. A read cannot be shortened once sent, so when
 * its rows pass `maxBytes` the connection is dropped and the rows received so far are all there is: the
 * caller's quota rejects them before the rest of the read could have mattered.
 */
async function readBatch(
  session: PostgresClientGuard,
  active: ActivePostgresQuery,
  cursor: Cursor<unknown[]>,
  requested: number,
  maxBytes: number,
  queue: RowQueue,
): Promise<Batch> {
  let rows = 0;
  let bytes = 0;
  let largestRowBytes = 0;
  let overQuota = false;
  let fields: Batch['fields'];
  const onRow = (row: unknown[], result: { readonly fields?: Batch['fields'] }) => {
    const size = rowBytes(row);
    bytes += size;
    largestRowBytes = Math.max(largestRowBytes, size);
    fields = result.fields;
    queue.fields ??= fields;
    rows += 1;
    // pg-cursor also collects every row of a read for its callback. It adds this one after this event, so
    // taking the one before out here leaves it one row at most.
    const collected = (cursor as unknown as { readonly _rows?: unknown[] | null })._rows;
    if (collected?.length) {
      collected.pop();
    }
    queue.push(row, size);
    if (bytes > maxBytes && !overQuota) {
      overQuota = true;
      session.abandon(new Error('Result memory quota reached.'));
    }
  };

  cursor.on('row', onRow);
  try {
    const read = await serve(session, active, () => readCursor(cursor, requested));
    return { requested, fields: read.result?.fields, rows, bytes, largestRowBytes, overQuota: false };
  } catch (error) {
    if (!overQuota) {
      throw error;
    }
    return { requested, fields, rows, bytes, largestRowBytes, overQuota };
  } finally {
    cursor.removeListener('row', onRow);
  }
}

function stoppedError(lifecycle: PostgresQueryLifecycle, timeoutSeconds: number | undefined): Error {
  return new Error(lifecycle.cancelled ? 'The PostgreSQL query was cancelled.' : formatTimeoutMessage(timeoutSeconds));
}

function throwIfStopped(
  lifecycle: PostgresQueryLifecycle,
  timeoutSeconds: number | undefined,
  active: ActivePostgresQuery,
): void {
  if (lifecycle.cancelled || lifecycle.timedOut) {
    throw stoppedError(lifecycle, timeoutSeconds);
  }
  if (active.stopRequested) {
    throw new Error('The PostgreSQL query was cancelled.');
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

function releaseSession(
  guard: PostgresClientGuard,
  state: PostgresRuntimeState,
  timeoutSeconds: number | undefined,
  cancelled: boolean | undefined,
): void {
  state.active.delete(guard);
  if (!guard.broken && !cancelled) {
    prepareSession(guard.client, state.configuredSchema, timeoutSeconds);
  }
  guard.release(cancelled);
  if (cancelled) {
    void replaceDiscardedSession(state, timeoutSeconds);
  }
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
  /** The one read on its way; the next is sent as soon as it has been counted. */
  let reading: { readonly batch: Promise<Batch>; done: boolean } | undefined;
  let aheadFailed = false;
  let queue: RowQueue | undefined;
  let active: ActivePostgresQuery | undefined;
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

    const query: ActivePostgresQuery = { state, processId };
    active = query;
    activeQueries.set(queryId, query);
    state.active.add(session);
    await serve(session, query, () => applySessionSettings(client, state, request.timeoutSeconds));
    throwIfStopped(lifecycle, request.timeoutSeconds, query);
    cursor = client.query(new Cursor<unknown[]>(request.sql, undefined, { rowMode: 'array' }));
    const activeCursor = cursor;
    const { pageSize } = request;
    // One row past maxRows is what tells the caller that the result was cut short.
    const wanted = request.maxRows === undefined ? Number.POSITIVE_INFINITY : request.maxRows + 1;
    // The first read is one page and the row that says whether another follows.
    let fetchSize = clampFetchSize(pageSize + 1);
    let fetched = 0;
    let exhausted = false;
    let overQuota = false;
    let columns: ReturnType<typeof toColumns> = [];
    let pageNumber = 0;
    let rowCount = 0;
    const rows = new RowQueue(pageSize, session);
    queue = rows;
    // A server blocked on an unread socket only acts on a cancel once the socket is read again.
    void lifecycle.requested.then(() => rows.close());
    const startRead = () => {
      const ahead = fetched > 0;
      const size = Math.min(fetchSize, wanted - fetched);
      rows.expect(size);
      const batch = readBatch(
        session,
        query,
        activeCursor,
        size,
        request.maxBytes ?? Number.POSITIVE_INFINITY,
        rows,
      );
      const started = { batch, done: false };
      const settled = () => {
        started.done = true;
        rows.wake();
      };
      batch.then(settled, () => {
        aheadFailed ||= ahead;
        settled();
      });
      reading = started;
    };

    while (true) {
      let waited = false;
      while (!exhausted && !overQuota) {
        // A batch read ahead does not hide a connection that has since been lost.
        if ((!reading || reading.done) && session.dropped) {
          throw session.dropped;
        }
        if (!reading) {
          startRead();
        } else if (reading.done) {
          const batch = await reading.batch;
          reading = undefined;
          throwIfStopped(lifecycle, request.timeoutSeconds, query);
          fetched += batch.rows;
          overQuota = batch.overQuota;
          // The extra row proves truncation. Never fetch past it, even for a non-aligned last page.
          exhausted = !overQuota && (batch.rows === 0 || fetched >= wanted);
          fetchSize = nextFetchSize(batch.requested, batch);
          if (columns.length === 0) {
            columns = toColumns(batch.fields);
          }
        } else if (rows.ready) {
          break;
        } else {
          await rows.changed();
          waited = true;
        }
      }

      if (!waited) {
        // Pages already in memory would otherwise be handed over back to back, holding up other requests.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      throwIfStopped(lifecycle, request.timeoutSeconds, query);

      // Taken out, so that a large batch is not held until its last page.
      const page = rows.take();
      if (columns.length === 0) {
        // Wide rows are handed over before the read that brings them has ended.
        columns = toColumns(rows.fields);
      }
      rowCount += page.length;
      const isLast = exhausted && rows.length === 0;
      yield {
        columns,
        rows: page,
        pageNumber,
        isLast,
        queryId,
        stats: toQueryStats(rowCount, startedAt),
      };

      if (isLast) {
        return;
      }

      if (overQuota && rows.length === 0) {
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
    // The socket is read again whatever happens next: the session is closed, cancelled or reused.
    queue?.close();
    // Left with a read still arriving: the cursor can only be closed once it has ended, and a cancelled
    // or slow one is stopped on the server rather than left running.
    if (guard && reading && active?.busy) {
      const stopped = lifecycle.cancelled || lifecycle.timedOut;
      // A read whose rows turned wide is not worth receiving to the end just to drop it.
      if (!stopped && queue) {
        await settlesWithin(Promise.race([reading.batch, queue.overrun]), CLOSE_DEADLINE_MS);
      }
      if (stopped || !reading.done) {
        await cancelQuery(connection, queryId).catch(() => undefined);
        if (!(await settlesWithin(reading.batch, CLOSE_DEADLINE_MS))) {
          guard.abandon(new Error('The PostgreSQL server did not respond while closing the query.'));
        }
      }
    }
    lifecycle.dispose();
    // A side-channel cancel can still be in transit when the cursor finishes.
    const cancelled = activeQueries.get(queryId)?.cancelSent;
    activeQueries.delete(queryId);
    if (guard) {
      // A failed read has already discarded the cursor on the server.
      await closeQuery(guard, aheadFailed ? undefined : cursor);
      releaseSession(guard, state, request.timeoutSeconds, cancelled);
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

    const active: ActivePostgresQuery = { state, processId };
    activeQueries.set(queryId, active);
    state.active.add(session);
    await serve(session, active, () => applySessionSettings(client, state, request.timeoutSeconds));
    throwIfStopped(lifecycle, request.timeoutSeconds, active);
    cursor = client.query(
      new Cursor<unknown[]>(request.sql, request.values ? [...request.values] : undefined, { rowMode: 'array' }),
    );
    const activeCursor = cursor;

    const result = await serve(session, active, () => readCursor(activeCursor, request.rowLimit + 1));
    throwIfStopped(lifecycle, request.timeoutSeconds, active);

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
      releaseSession(guard, state, request.timeoutSeconds, cancelled);
    }
  }
}
