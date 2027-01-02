import { randomUUID } from 'node:crypto';

import { Request } from 'tedious';

import type {
  DatabaseConnection,
  QueryResult,
  QueryResultPage,
  QueryRow,
  StreamQueryRequest,
} from '../interfaces';
import type {
  ActiveMssqlQuery,
  MssqlBoundedQueryRequest,
  MssqlQueryLifecycle,
  MssqlRuntimeState,
  TediousColumnMetadata,
} from './shared';
import {
  createAsyncQueue,
  createQueryLifecycle,
  normalizeMssqlError,
  toColumns,
  toQueryRow,
  toQueryStats,
  toTimeoutMs,
} from './shared';
import { exactnessCheck } from './exactValues';
import { executeRequest } from './runtime';
import { rowWeight } from '../mysql/rows';
import { PAGE_BYTES } from '../postgres/batches';

export async function* streamMssqlQuery(options: {
  readonly state: MssqlRuntimeState;
  readonly connection: DatabaseConnection;
  readonly request: StreamQueryRequest;
  readonly activeQueries: Map<string, ActiveMssqlQuery>;
  readonly cancelQuery: (connection: DatabaseConnection, queryId: string) => Promise<void>;
}): AsyncIterable<QueryResultPage> {
  const { state, connection, request, activeQueries, cancelQuery } = options;
  const pooledConnection = await state.pool.acquire();
  if (request.abortSignal?.aborted) {
    state.pool.release(pooledConnection);
    throw new Error('The SQL Server query was cancelled.');
  }
  const queryId = randomUUID();
  const startedAt = Date.now();
  const queue = createAsyncQueue();
  let lifecycle: MssqlQueryLifecycle | undefined;
  let completed = false;
  let requestHandle: Request | undefined;
  let requestStarted = false;
  let requestSettled = false;
  let resolveRequestSettled = () => undefined;
  let cancelRequested = false;
  let cancelActiveRequest = async () => undefined;
  const requestSettledPromise = new Promise<void>((resolve) => {
    resolveRequestSettled = () => {
      if (requestSettled) {
        return;
      }

      requestSettled = true;
      resolve();
    };
  });

  activeQueries.set(queryId, {
    state,
    pooledConnection,
  });

  try {
    let columns: QueryResult['columns'] = [];
    let resultSetCount = 0;
    let pageNumber = 0;
    let emittedRowCount = 0;
    let currentPage: QueryRow[] = [];
    let readyPage: QueryRow[] | undefined;
    let currentBytes = 0;
    let checkExact = exactnessCheck([]);
    cancelActiveRequest = async () => {
      if (cancelRequested || !requestStarted || pooledConnection.closed) {
        return;
      }

      cancelRequested = true;
      await cancelQuery(connection, queryId);
    };

    const enqueuePage = (
      rows: readonly QueryRow[],
      isLast: boolean,
      resume?: () => void,
    ) => {
      emittedRowCount += rows.length;
      queue.push({
        kind: 'page',
        page: {
          columns,
          rows,
          pageNumber,
          isLast,
          queryId,
          stats: toQueryStats(emittedRowCount, startedAt),
        },
        resume,
      });
      pageNumber += 1;
      if (isLast) {
        queue.push({ kind: 'done' });
      }
    };

    const finishWithError = (error: unknown) => {
      if (completed) {
        return;
      }

      completed = true;
      queue.push({
        kind: 'error',
        error: normalizeMssqlError(error, {
          timeoutSeconds: request.timeoutSeconds,
          lifecycle,
        }),
      });
    };

    requestHandle = new Request(request.sql, (error) => {
      resolveRequestSettled();
      if (completed) {
        return;
      }

      if (error) {
        finishWithError(error);
        return;
      }

      completed = true;
      if (readyPage) {
        enqueuePage(readyPage, currentPage.length === 0);
        if (currentPage.length > 0) {
          enqueuePage(currentPage, true);
        }
        return;
      }

      if (currentPage.length > 0) {
        enqueuePage(currentPage, true);
        return;
      }

      enqueuePage([], true);
    });

    lifecycle = createQueryLifecycle(
      request.abortSignal,
      async () => {
        await cancelActiveRequest();
      },
    );

    requestHandle.on('columnMetadata', (metadata) => {
      resultSetCount += 1;
      if (resultSetCount > 1) {
        finishWithError(new Error('SQL Server returned multiple result sets, which DBeagle does not support yet.'));
        void cancelActiveRequest().catch(() => undefined);
        return;
      }

      columns = toColumns(Array.isArray(metadata) ? metadata as readonly TediousColumnMetadata[] : Object.values(metadata));
      checkExact = exactnessCheck(columns);
    });

    requestHandle.on('row', (row) => {
      if (completed) {
        return;
      }

      const values = toQueryRow(row);
      try {
        checkExact(values);
      } catch (error) {
        finishWithError(error);
        void cancelActiveRequest().catch(() => undefined);
        return;
      }
      currentPage.push(values);
      currentBytes += rowWeight(values);

      if (currentPage.length < request.pageSize && currentBytes < PAGE_BYTES) {
        return;
      }
      currentBytes = 0;

      if (readyPage) {
        requestHandle?.pause();
        const pageToEmit = readyPage;
        readyPage = currentPage;
        currentPage = [];
        enqueuePage(pageToEmit, false, () => requestHandle?.resume());
        return;
      }

      readyPage = currentPage;
      currentPage = [];
    });

    requestHandle.on('error', (error) => {
      finishWithError(error);
    });

    requestHandle.setTimeout(toTimeoutMs(request.timeoutSeconds));
    requestStarted = true;
    pooledConnection.connection.execSql(requestHandle);
    if (lifecycle.cancelled) {
      void cancelActiveRequest().catch(() => undefined);
    }

    while (true) {
      const item = await queue.shift();
      if (item.kind === 'error') {
        throw item.error;
      }

      if (item.kind === 'done') {
        return;
      }

      yield item.page!;
      item.resume?.();
    }
  } finally {
    lifecycle?.dispose();
    if (!requestSettled && requestStarted && !pooledConnection.closed) {
      await cancelActiveRequest().catch(() => undefined);
      await requestSettledPromise;
    }
    activeQueries.delete(queryId);
    state.pool.release(pooledConnection);
  }
}

export async function runBoundedMssqlQuery(options: {
  readonly state: MssqlRuntimeState;
  readonly request: MssqlBoundedQueryRequest;
  readonly activeQueries: Map<string, ActiveMssqlQuery>;
}): Promise<QueryResult> {
  const { state, request, activeQueries } = options;
  const pooledConnection = await state.pool.acquire();
  const startedAt = Date.now();
  const queryId = randomUUID();

  activeQueries.set(queryId, {
    state,
    pooledConnection,
  });

  try {
    const result = await executeRequest(pooledConnection.connection, {
      sql: request.sql,
      timeoutSeconds: request.timeoutSeconds,
    });
    const rows = result.rows.slice(0, request.rowLimit);
    const stats = toQueryStats(rows.length, startedAt);
    return {
      columns: result.columns,
      rows,
      rowCount: rows.length,
      executionTimeMs: stats.executionTimeMs,
      queryId,
      truncated: result.rows.length > request.rowLimit,
      stats,
    };
  } catch (error) {
    throw normalizeMssqlError(error, {
      timeoutSeconds: request.timeoutSeconds,
    });
  } finally {
    activeQueries.delete(queryId);
    state.pool.release(pooledConnection);
  }
}
