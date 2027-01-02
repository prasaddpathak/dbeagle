import { setImmediate as nextEventLoopTurn } from 'node:timers/promises';

import type { QueryResult as TrinoQueryResult } from 'trino-client';

import type {
  BoundedQueryRequest,
  DatabaseConnection,
  QueryResult,
  QueryResultPage,
  StreamQueryRequest,
} from '../interfaces';
import {
  buildQuery,
  toColumns,
  toPage,
  toQueryStats,
  toRows,
  throwIfQueryFailed,
  type TrinoRuntimeState,
} from './shared';
import {
  captureQueryId,
  compressIfSlow,
  createQueryLifecycle,
  negotiateEncoding,
  responseLengths,
  throwIfCancelledOrTimedOut,
  withClientTimeout,
  withClientTimeoutStream,
} from './runtime';
import { requireTrinoDatabaseConnection } from './config';
import { PAGE_BYTES } from '../postgres/batches';

export async function executeTrinoQuery(options: {
  readonly state: TrinoRuntimeState;
  readonly connection: DatabaseConnection;
  readonly request: BoundedQueryRequest;
  readonly cancelQuery: (queryId: string) => Promise<void>;
}): Promise<QueryResult> {
  const connection = requireTrinoDatabaseConnection(options.connection);
  const timeoutSeconds = options.request.timeoutSeconds ?? connection.config.settings.timeoutSeconds;

  return withClientTimeout(options.state, timeoutSeconds, async () => {
    const iterator = await options.state.client.query(buildQuery(connection.config, options.request.sql));
    const lifecycle = createQueryLifecycle(undefined, timeoutSeconds);
    const columnsFallback: QueryResult['columns'] = [];
    const rows: (readonly unknown[])[] = [];
    let columns = columnsFallback;
    let lastResult: TrinoQueryResult | undefined;
    let truncated = false;
    // trino-client 0.2.9 never yields the submission response: the first
    // next() call already fetches the continuation. Its rows would be lost,
    // so feed it to the loop first.
    const submitted = (iterator as unknown as { iter?: { queryResult?: TrinoQueryResult } }).iter?.queryResult;
    let seeded: IteratorResult<TrinoQueryResult> | undefined = submitted ? { value: submitted, done: false } : undefined;

    try {
      while (true) {
        const nextResult = seeded ?? (await iterator.next());
        seeded = undefined;
        const result = nextResult.value;
        if (!result) {
          break;
        }

        captureQueryId(lifecycle, result, options.cancelQuery);
        throwIfQueryFailed(result);
        // The final response then comes back once more with done: true, the
        // same object — reading it again would duplicate its rows.
        if (nextResult.done && result === lastResult) {
          break;
        }
        columns = toColumns(result) ?? columns;
        lastResult = result;

        for (const row of toRows(result)) {
          rows.push(row);
          if (rows.length >= options.request.rowLimit) {
            truncated = !nextResult.done;
            if (truncated) {
              await options.cancelQuery(result.id);
            }
            break;
          }
        }

        if (truncated || nextResult.done) {
          break;
        }

        throwIfCancelledOrTimedOut(lifecycle, timeoutSeconds);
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

export async function* streamTrinoQuery(options: {
  readonly state: TrinoRuntimeState;
  readonly connection: DatabaseConnection;
  readonly request: StreamQueryRequest;
  readonly cancelQuery: (queryId: string) => Promise<void>;
}): AsyncGenerator<QueryResultPage> {
  const connection = requireTrinoDatabaseConnection(options.connection);
  const timeoutSeconds = options.request.timeoutSeconds ?? connection.config.settings.timeoutSeconds;
  const streamPages = async function* (): AsyncGenerator<QueryResultPage> {
    const submittedAt = performance.now();
    const iterator = await options.state.client.query(buildQuery(connection.config, options.request.sql));
    negotiateEncoding(options.state, performance.now() - submittedAt);
    const lifecycle = createQueryLifecycle(options.request.abortSignal, timeoutSeconds);
    const submittedId = (iterator as unknown as { iter?: { queryResult?: { id?: string } } }).iter?.queryResult?.id;
    const cancelSubmitted = () => {
      if (submittedId) void options.cancelQuery(submittedId).catch(() => undefined);
    };
    options.request.abortSignal?.addEventListener('abort', cancelSubmitted, { once: true });
    if (options.request.abortSignal?.aborted) cancelSubmitted();
    const bufferedRows: (readonly unknown[])[] = [];
    let columns: QueryResult['columns'] = [];
    let pageNumber = 0;
    let producedPage = false;
    let pendingFullPage: QueryResultPage | undefined;
    let lastResult: TrinoQueryResult | undefined;
    // trino-client 0.2.9 never yields the submission response: the first
    // next() call already fetches the continuation. Its rows would be lost,
    // so feed it to the loop first.
    const submitted = (iterator as unknown as { iter?: { queryResult?: TrinoQueryResult } }).iter?.queryResult;
    let prefetched: ReturnType<typeof iterator.next> | undefined = submitted
      ? Promise.resolve({ value: submitted, done: false })
      : undefined;
    let receivedRows = 0;
    let bufferedLength = 0;
    let ended = false;

    try {
      while (true) {
        const nextResult = await (prefetched ?? iterator.next());
        prefetched = undefined;
        ended = nextResult.done === true;
        const result = nextResult.value;
        if (!result) {
          break;
        }

        captureQueryId(lifecycle, result, options.cancelQuery);
        throwIfQueryFailed(result);
        // The final response then comes back once more with done: true, the
        // same object — reading it again would duplicate its rows.
        if (nextResult.done && result === lastResult) {
          break;
        }
        columns = toColumns(result) ?? columns;
        lastResult = result;

        const rows = toRows(result);
        receivedRows += rows.length;
        // Ask for one page ahead while this one is processed, unless this one already ends the result for the caller.
        const pastLimit = receivedRows > (options.request.maxRows ?? Infinity);
        if (!nextResult.done && !pastLimit && !lifecycle.cancelled && !lifecycle.timedOut) {
          prefetched = iterator.next();
          prefetched.catch(() => undefined); // Awaited above, unless the caller stops early.
          if (rows.length > 0) compressIfSlow(options.state, prefetched);
        }

        if (pendingFullPage && rows.length > 0) {
          yield pendingFullPage;
          producedPage = true;
          pendingFullPage = undefined;
        }

        const rowLength = (responseLengths.get(result) ?? 0) / rows.length;
        for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
          bufferedRows.push(rows[rowIndex]);
          bufferedLength += rowLength;
          if (bufferedRows.length !== options.request.pageSize && bufferedLength < PAGE_BYTES) {
            continue;
          }
          bufferedLength = 0;

          // Pages are consumed without leaving the microtask queue; a turn lets the request go out and data arrive.
          if (prefetched) await nextEventLoopTurn();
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

        throwIfCancelledOrTimedOut(lifecycle, timeoutSeconds);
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
      options.request.abortSignal?.removeEventListener('abort', cancelSubmitted);
      lifecycle.dispose();
      // Left early, for example by a result that grew too large: the server would keep the query and its memory.
      const id = submittedId ?? lifecycle.queryId;
      if (!ended && id && !options.request.abortSignal?.aborted) void options.cancelQuery(id).catch(() => undefined);
    }
  };

  yield* withClientTimeoutStream(options.state, timeoutSeconds, streamPages);
}
