import { randomUUID } from 'node:crypto';

import { Query as VerticaQuery, type VerticaQueryResult } from 'vertica-nodejs';

import type {
  DatabaseConnection,
  QueryResult,
  QueryResultPage,
  QueryRow,
  StreamQueryRequest,
} from '../interfaces';
import type {
  ActiveVerticaQuery,
  VerticaBoundedQueryRequest,
  VerticaQueryLifecycle,
  VerticaRuntimeState,
} from './shared';
import {
  createAsyncQueue,
  createQueryLifecycle,
  formatTimeoutMessage,
  normalizeVerticaError,
  normalizeVerticaQueryResult,
  toColumns,
  toQueryRow,
  toQueryStats,
} from './shared';
import {
  applySessionSettings,
  runArrayQuery,
} from './runtime';
import { rowWeight } from '../mysql/rows';
import { PAGE_BYTES } from '../postgres/batches';

export async function* streamVerticaQuery(options: {
  readonly state: VerticaRuntimeState;
  readonly connection: DatabaseConnection;
  readonly request: StreamQueryRequest;
  readonly activeQueries: Map<string, ActiveVerticaQuery>;
  readonly cancelQuery: (connection: DatabaseConnection, queryId: string) => Promise<void>;
}): AsyncIterable<QueryResultPage> {
  const { state, connection, request, activeQueries, cancelQuery } = options;
  const managedClient = await state.pool.acquire();
  if (request.abortSignal?.aborted) {
    state.pool.release(managedClient);
    throw new Error('The Vertica query was cancelled.');
  }
  const queryId = randomUUID();
  const startedAt = Date.now();
  const queue = createAsyncQueue();
  let lifecycle: VerticaQueryLifecycle | undefined;
  let completed = false;
  let settled = false;
  let destroyClient = false;
  let transportPaused = false;
  let submitted = false;

  activeQueries.set(queryId, {
    state,
    managedClient,
  });

  try {
    let columns: QueryResult['columns'] = [];
    let pageNumber = 0;
    let emittedRowCount = 0;
    let currentPage: QueryRow[] = [];
    let readyPage: QueryRow[] | undefined;
    let currentBytes = 0;
    let waitingPages = 0;

    const pauseTransport = () => {
      if (transportPaused) {
        return;
      }

      const stream = managedClient.client.connection.stream;
      if (!stream?.pause || !stream.resume) {
        return;
      }

      stream.pause();
      transportPaused = true;
    };

    const resumeTransport = () => {
      if (!transportPaused) {
        return;
      }

      managedClient.client.connection.stream!.resume?.();
      transportPaused = false;
    };

    // One read can hold many pages, so reading resumes only when every one that waited has been taken.
    const pageTaken = () => {
      waitingPages -= 1;
      if (waitingPages === 0) resumeTransport();
    };

    const enqueuePage = (rows: readonly QueryRow[], isLast: boolean, resume?: () => void) => {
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

      settled = true;
      completed = true;
      queue.push({
        kind: 'error',
        error: normalizeVerticaError(error, {
          timeoutSeconds: request.timeoutSeconds,
          lifecycle,
        }),
      });
    };

    const stoppedError = () => new Error(lifecycle?.timedOut
      ? formatTimeoutMessage(request.timeoutSeconds)
      : 'The Vertica query was cancelled.');

    const finishWithSuccess = (rawResult: VerticaQueryResult<readonly unknown[]> | readonly VerticaQueryResult<readonly unknown[]>[]) => {
      if (completed) {
        return;
      }
      // A statement that was told to stop can still end normally (SLEEP does).
      if (managedClient.closed || lifecycle?.cancelled || lifecycle?.timedOut) {
        finishWithError(stoppedError());
        return;
      }

      let result: ReturnType<typeof normalizeVerticaQueryResult<readonly unknown[]>>;
      try {
        result = normalizeVerticaQueryResult(rawResult);
      } catch (error) {
        finishWithError(error);
        return;
      }
      settled = true;
      completed = true;
      if (columns.length === 0) {
        columns = toColumns(result.fields);
      }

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
    };

    lifecycle = createQueryLifecycle(
      request.abortSignal,
      request.timeoutSeconds,
      async () => {
        const cancelling = cancelQuery(connection, queryId);
        // The reader is told at once; stopping the statement on the server carries on behind it.
        if (submitted) finishWithError(stoppedError());
        await cancelling;
      },
    );
    // Inside the lifecycle: a cancel or timeout destroys the client, which also ends a silent SET.
    await applySessionSettings(managedClient, state, request.sql).catch((error: unknown) => {
      throw normalizeVerticaError(error, { timeoutSeconds: request.timeoutSeconds, lifecycle });
    });

    if (lifecycle.cancelled) throw new Error('The Vertica query was cancelled.');
    if (lifecycle.timedOut) throw new Error(formatTimeoutMessage(request.timeoutSeconds));

    const query = new VerticaQuery<readonly unknown[]>({
      text: request.sql,
      rowMode: 'array',
    });
    // For COPY FROM STDIN the library reads a stream that it was not given, which would end the process.
    Object.assign(query, {
      handleCopyInResponse: (connection: { sendCopyFail(reason: string): void }) => {
        connection.sendCopyFail('COPY from the client is not supported.');
      },
    });

    query.on('row', (row, result) => {
      // A cancelled statement keeps sending rows until the server has stopped it.
      if (completed || managedClient.closed) {
        return;
      }

      if (columns.length === 0) {
        columns = toColumns((result as VerticaQueryResult<readonly unknown[]>).fields);
      }

      const values = toQueryRow(row);
      currentPage.push(values);
      currentBytes += rowWeight(values);

      if (currentPage.length < request.pageSize && currentBytes < PAGE_BYTES) {
        return;
      }
      currentBytes = 0;

      if (readyPage) {
        pauseTransport();
        const pageToEmit = readyPage;
        readyPage = currentPage;
        currentPage = [];
        waitingPages += 1;
        enqueuePage(pageToEmit, false, pageTaken);
        return;
      }

      readyPage = currentPage;
      currentPage = [];
    });
    // Not once: an error event without a listener would end the process.
    query.on('error', (error) => {
      finishWithError(error);
    });
    query.once('end', (result) => {
      finishWithSuccess(result as VerticaQueryResult<readonly unknown[]> | readonly VerticaQueryResult<readonly unknown[]>[]);
    });

    submitted = true;
    managedClient.client.query(query);

    while (true) {
      const item = await queue.shift();
      if (item.kind === 'error') {
        destroyClient = true;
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
    activeQueries.delete(queryId);

    if (!settled && !managedClient.closed) {
      destroyClient = true;
    }

    if (!destroyClient && transportPaused && !managedClient.closed) {
      managedClient.client.connection.stream?.resume?.();
      transportPaused = false;
    }

    if (destroyClient && !managedClient.closed) {
      void state.pool.destroy(managedClient).catch(() => undefined);
    } else {
      state.pool.release(managedClient);
    }
  }
}

export async function runBoundedVerticaQuery(options: {
  readonly state: VerticaRuntimeState;
  readonly request: VerticaBoundedQueryRequest;
  readonly activeQueries: Map<string, ActiveVerticaQuery>;
  readonly cancelQuery: (connection: DatabaseConnection, queryId: string) => Promise<void>;
}): Promise<QueryResult> {
  const { state, request, activeQueries, cancelQuery } = options;
  const managedClient = await state.pool.acquire();
  const startedAt = Date.now();
  const queryId = randomUUID();
  let lifecycle: VerticaQueryLifecycle | undefined;
  let destroyClient = false;

  activeQueries.set(queryId, {
    state,
    managedClient,
  });

  try {
    lifecycle = createQueryLifecycle(
      undefined,
      request.timeoutSeconds,
      async () => cancelQuery(state.connection, queryId),
    );
    await applySessionSettings(managedClient, state, request.sql);
    const result = await runArrayQuery(managedClient.client, {
      sql: request.sql,
      values: request.values,
    });
    if (lifecycle.cancelled) {
      throw new Error('The Vertica query was cancelled.');
    }
    if (lifecycle.timedOut) {
      throw new Error(formatTimeoutMessage(request.timeoutSeconds));
    }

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
    if (lifecycle?.cancelled || lifecycle?.timedOut) {
      destroyClient = true;
    }

    throw normalizeVerticaError(error, {
      timeoutSeconds: request.timeoutSeconds,
      lifecycle,
    });
  } finally {
    lifecycle?.dispose();
    activeQueries.delete(queryId);
    if (destroyClient && !managedClient.closed) {
      void state.pool.destroy(managedClient).catch(() => undefined);
    } else {
      state.pool.release(managedClient);
    }
  }
}
