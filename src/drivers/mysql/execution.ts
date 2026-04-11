import { randomUUID } from 'node:crypto';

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
  const startedAt = Date.now();
  const queryId = randomUUID();
  const threadId = queryConnection.threadId;
  let lifecycle: MySqlQueryLifecycle | undefined;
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
    lifecycle = createQueryLifecycle(
      request.abortSignal,
      async () => cancelQuery(connection, queryId),
    );

    const query = queryConnection.query({
      sql: request.sql,
      rowsAsArray: true,
      timeout: request.timeoutSeconds !== undefined && request.timeoutSeconds > 0
        ? Math.trunc(request.timeoutSeconds * 1000)
        : undefined,
    });
    const fieldsPromise = createFieldsPromise(query);
    const rowStream = query.stream({
      objectMode: true,
      highWaterMark: request.pageSize,
    }) as AsyncIterable<unknown>;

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
    destroyConnection = requiresConnectionDestroy(error);
    throw normalizeMySqlError(error, {
      timeoutSeconds: request.timeoutSeconds,
      lifecycle,
    });
  } finally {
    lifecycle?.dispose();
    activeQueries.delete(queryId);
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
    activeQueries.delete(queryId);
    releaseQueryConnection(queryConnection, destroyConnection);
  }
}
