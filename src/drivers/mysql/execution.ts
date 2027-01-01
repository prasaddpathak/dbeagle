import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import type {
  DatabaseConnection,
  QueryResult,
  QueryResultPage,
  QueryRow,
  StreamQueryRequest,
} from '../interfaces';
import type {
  ActiveMySqlQuery,
  MySqlBoundedQueryRequest,
  MySqlQueryLifecycle,
  MySqlRuntimeState,
} from './shared';
import {
  createFieldsPromise,
  createQueryLifecycle,
  getPoolConnection,
  normalizeMySqlError,
  releaseQueryConnection,
  requiresConnectionDestroy,
  startQuery,
  toColumns,
  toQueryRow,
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
  let rowStream: Readable | undefined;

  if (!Number.isInteger(threadId)) {
    queryConnection.release();
    throw new Error('The MySQL connection did not expose a thread id for cancellation.');
  }

  activeQueries.set(queryId, {
    state,
    queryConnection,
    threadId,
  });

  // mysql2 reports a lost socket to the connection, never to a streaming query, so end the stream here.
  const abandon = (error: Error) => {
    failure ??= error;
    destroyConnection = true;
    rowStream?.destroy(failure);
  };
  const onConnectionError = (error: Error) => {
    abandon(new Error(`The connection to MySQL was lost before the query finished (${error.message}). It was not retried.`));
  };
  queryConnection.on('error', onConnectionError);

  try {
    lifecycle = createQueryLifecycle(
      request.abortSignal,
      async () => cancelQuery(connection, queryId),
      () => {
        abandon(new Error('The MySQL server did not respond to the cancel request.'));
        queryConnection.destroy();
      },
    );

    const query = queryConnection.query({
      sql: request.sql,
      rowsAsArray: true,
      timeout: request.timeoutSeconds !== undefined && request.timeoutSeconds > 0
        ? Math.trunc(request.timeoutSeconds * 1000)
        : undefined,
    });
    const fieldsPromise = createFieldsPromise(query);
    // The row stream reports the error first; without this the second report is unhandled and ends the process.
    fieldsPromise.catch(() => undefined);
    rowStream = query.stream({
      objectMode: true,
      highWaterMark: request.pageSize,
    }) as Readable;
    if (failure) {
      throw failure;
    }

    let columns: QueryResult['columns'] = [];
    let pageNumber = 0;
    let rowCount = 0;
    let currentPage: QueryRow[] = [];
    let readyPage: QueryRow[] | undefined;

    for await (const row of rowStream) {
      currentPage.push(toQueryRow(row));

      if (currentPage.length < request.pageSize) {
        continue;
      }

      if (readyPage) {
        if (columns.length === 0) {
          columns = toColumns(await fieldsPromise);
        }

        rowCount += readyPage.length;
        yield {
          columns,
          rows: readyPage,
          pageNumber,
          isLast: false,
          queryId,
          stats: toQueryStats(rowCount, startedAt),
        };
        pageNumber += 1;
      }

      readyPage = currentPage;
      currentPage = [];
    }

    if (columns.length === 0) {
      columns = toColumns(await fieldsPromise);
    }

    if (readyPage) {
      rowCount += readyPage.length;
      yield {
        columns,
        rows: readyPage,
        pageNumber,
        isLast: currentPage.length === 0,
        queryId,
        stats: toQueryStats(rowCount, startedAt),
      };

      if (currentPage.length > 0) {
        pageNumber += 1;
        rowCount += currentPage.length;
        yield {
          columns,
          rows: currentPage,
          pageNumber,
          isLast: true,
          queryId,
          stats: toQueryStats(rowCount, startedAt),
        };
      }

      return;
    }

    if (currentPage.length > 0) {
      rowCount += currentPage.length;
      yield {
        columns,
        rows: currentPage,
        pageNumber,
        isLast: true,
        queryId,
        stats: toQueryStats(rowCount, startedAt),
      };
      return;
    }

    yield {
      columns,
      rows: [],
      pageNumber: 0,
      isLast: true,
      queryId,
      stats: toQueryStats(0, startedAt),
    };
  } catch (error) {
    destroyConnection ||= requiresConnectionDestroy(error);
    throw normalizeMySqlError(failure ?? error, {
      timeoutSeconds: request.timeoutSeconds,
      lifecycle,
    });
  } finally {
    lifecycle?.dispose();
    // A delayed KILL QUERY must never reach the next borrower of this session.
    destroyConnection ||= activeQueries.get(queryId)?.cancelSent === true;
    activeQueries.delete(queryId);
    // A discarded connection keeps the listener: it may still report errors while closing.
    if (!destroyConnection) {
      queryConnection.removeListener('error', onConnectionError);
    }
    releaseQueryConnection(queryConnection, destroyConnection);
  }
}

export async function runBoundedMySqlQuery(options: {
  readonly state: MySqlRuntimeState;
  readonly request: MySqlBoundedQueryRequest;
  readonly activeQueries: Map<string, ActiveMySqlQuery>;
}): Promise<QueryResult> {
  const { state, request, activeQueries } = options;
  const queryConnection = await getPoolConnection(state.pool);
  const startedAt = Date.now();
  const queryId = randomUUID();
  const threadId = queryConnection.threadId;
  let destroyConnection = false;

  if (!Number.isInteger(threadId)) {
    queryConnection.release();
    throw new Error('The MySQL connection did not expose a thread id for cancellation.');
  }

  activeQueries.set(queryId, {
    state,
    queryConnection,
    threadId,
  });

  try {
    const { promise } = startQuery(queryConnection, request);
    const result = await promise;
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
    destroyConnection = requiresConnectionDestroy(error);
    throw normalizeMySqlError(error, {
      timeoutSeconds: request.timeoutSeconds,
    });
  } finally {
    // A delayed KILL QUERY must never reach the next borrower of this session.
    destroyConnection ||= activeQueries.get(queryId)?.cancelSent === true;
    activeQueries.delete(queryId);
    releaseQueryConnection(queryConnection, destroyConnection);
  }
}
