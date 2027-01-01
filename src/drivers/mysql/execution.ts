import { randomUUID } from 'node:crypto';

import type {
  DatabaseConnection,
  QueryResult,
  QueryResultPage,
  StreamQueryRequest,
} from '../interfaces';
import { CANCEL_GRACE_MS, settlesWithin } from '../deadlines';
import { MySqlRowPages } from './rows';
import type {
  ActiveMySqlQuery,
  MySqlBoundedQueryRequest,
  MySqlQueryLifecycle,
  MySqlRuntimeState,
} from './shared';
import {
  createQueryLifecycle,
  getPoolConnection,
  normalizeMySqlError,
  releaseQueryConnection,
  replaceDiscardedSession,
  requiresConnectionDestroy,
  startQuery,
  toColumns,
  toQueryStats,
} from './shared';

export async function* streamMySqlQuery(options: {
  readonly state: MySqlRuntimeState;
  readonly connection: DatabaseConnection;
  readonly request: StreamQueryRequest;
  readonly activeQueries: Map<string, ActiveMySqlQuery>;
  readonly cancelQuery: (connection: DatabaseConnection, queryId: string) => Promise<void>;
}): AsyncIterable<QueryResultPage> {
  const { state, connection, request, activeQueries, cancelQuery } = options;
  const queryConnection = await getPoolConnection(state.pool);
  if (request.abortSignal?.aborted) {
    queryConnection.release();
    throw new Error('The MySQL query was cancelled.');
  }
  const startedAt = Date.now();
  const queryId = randomUUID();
  const threadId = queryConnection.threadId;
  let lifecycle: MySqlQueryLifecycle | undefined;
  let destroyConnection = false;
  let failure: Error | undefined;
  let pages: MySqlRowPages | undefined;

  if (!Number.isInteger(threadId)) {
    queryConnection.release();
    throw new Error('The MySQL connection did not expose a thread id for cancellation.');
  }

  const activeQuery: ActiveMySqlQuery = { state, queryConnection, threadId };
  activeQueries.set(queryId, activeQuery);

  // mysql2 reports a lost socket to the connection, never to a streaming query, so end the stream here.
  const abandon = (error: Error) => {
    failure ??= error;
    destroyConnection = true;
    pages?.fail(failure);
  };
  const onConnectionError = (error: Error) => {
    abandon(new Error(`The connection to MySQL was lost before the query finished (${error.message}). It was not retried.`));
  };
  queryConnection.on('error', onConnectionError);

  try {
    lifecycle = createQueryLifecycle(
      request.abortSignal,
      request.timeoutSeconds,
      async () => cancelQuery(connection, queryId),
      () => {
        abandon(new Error('The MySQL server did not respond to the cancel request.'));
        queryConnection.destroy();
      },
    );
    const activeLifecycle = lifecycle;

    const query = queryConnection.query({ sql: request.sql, rowsAsArray: true });
    pages = new MySqlRowPages(query, queryConnection, request.pageSize, () => {
      activeQuery.finished = true;
      activeLifecycle.completed();
    });
    if (failure) {
      throw failure;
    }

    let columns: QueryResult['columns'] | undefined;
    let pageNumber = 0;
    let rowCount = 0;

    while (true) {
      const page = await pages.take();
      // A killed statement can still end normally (SLEEP returns 1), and rows may already be waiting.
      if (lifecycle.cancelled || lifecycle.timedOut) {
        throw new Error('The MySQL query was stopped.');
      }
      columns ??= toColumns(pages.fields);
      rowCount += page.rows.length;
      yield {
        columns,
        rows: page.rows,
        pageNumber,
        isLast: page.isLast,
        queryId,
        stats: toQueryStats(rowCount, startedAt),
      };

      if (page.isLast) {
        return;
      }
      pageNumber += 1;
      // Queued rows would otherwise follow back to back, and status or cancel requests would wait.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } catch (error) {
    destroyConnection ||= requiresConnectionDestroy(error);
    throw normalizeMySqlError(failure ?? error, {
      timeoutSeconds: request.timeoutSeconds,
      lifecycle,
    });
  } finally {
    lifecycle?.dispose();
    // A delayed KILL QUERY must never reach the next borrower of this session, nor may unread rows.
    destroyConnection ||= activeQuery.cancelSent === true || !activeQuery.finished;
    // A statement still running is killed, and read to its end before the socket is closed: closed first,
    // the server can sit blocked on a write that KILL QUERY does not interrupt.
    if (!activeQuery.finished) {
      void cancelQuery(connection, queryId).catch(() => undefined);
      if (!failure && pages) {
        await settlesWithin(pages.discard(), CANCEL_GRACE_MS);
      }
    }
    activeQueries.delete(queryId);
    // A discarded connection keeps the listener: it may still report errors while closing.
    if (!destroyConnection) {
      queryConnection.removeListener('error', onConnectionError);
    }
    releaseQueryConnection(queryConnection, destroyConnection);
    if (activeQuery.cancelSent || activeQuery.cancelling) {
      replaceDiscardedSession(state);
    }
  }
}

export async function runBoundedMySqlQuery(options: {
  readonly state: MySqlRuntimeState;
  readonly request: MySqlBoundedQueryRequest;
  readonly activeQueries: Map<string, ActiveMySqlQuery>;
  readonly cancelQuery: (connection: DatabaseConnection, queryId: string) => Promise<void>;
}): Promise<QueryResult> {
  const { state, request, activeQueries, cancelQuery } = options;
  const queryConnection = await getPoolConnection(state.pool);
  const startedAt = Date.now();
  const queryId = randomUUID();
  const threadId = queryConnection.threadId;
  let destroyConnection = false;
  let lifecycle: MySqlQueryLifecycle | undefined;

  if (!Number.isInteger(threadId)) {
    queryConnection.release();
    throw new Error('The MySQL connection did not expose a thread id for cancellation.');
  }

  const activeQuery: ActiveMySqlQuery = { state, queryConnection, threadId };
  activeQueries.set(queryId, activeQuery);

  try {
    let unresponsive: (error: Error) => void = () => undefined;
    const silent = new Promise<never>((_resolve, reject) => {
      unresponsive = reject;
    });
    lifecycle = createQueryLifecycle(
      undefined,
      request.timeoutSeconds,
      async () => cancelQuery(state.connection, queryId),
      () => {
        destroyConnection = true;
        queryConnection.destroy();
        unresponsive(new Error('The MySQL server did not respond to the cancel request.'));
      },
    );
    const { promise } = startQuery(queryConnection, { sql: request.sql, values: request.values });
    const result = await Promise.race([promise, silent]);
    activeQuery.finished = true;
    if (lifecycle.timedOut) {
      throw new Error('The MySQL query was stopped.');
    }
    const rows = result.rows.slice(0, request.rowLimit);
    const stats = toQueryStats(rows.length, startedAt);

    return {
      columns: toColumns(result.fields),
      rows,
      rowCount: rows.length,
      executionTimeMs: stats.executionTimeMs,
      queryId,
      truncated: result.rows.length > request.rowLimit,
      stats,
    };
  } catch (error) {
    destroyConnection ||= requiresConnectionDestroy(error);
    throw normalizeMySqlError(error, {
      timeoutSeconds: request.timeoutSeconds,
      lifecycle,
    });
  } finally {
    lifecycle?.dispose();
    // A delayed KILL QUERY must never reach the next borrower of this session.
    destroyConnection ||= activeQuery.cancelSent === true;
    activeQuery.finished = true;
    activeQueries.delete(queryId);
    releaseQueryConnection(queryConnection, destroyConnection);
    if (activeQuery.cancelSent) {
      replaceDiscardedSession(state);
    }
  }
}
