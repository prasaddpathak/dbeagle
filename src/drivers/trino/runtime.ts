import http from 'node:http';
import https from 'node:https';

import { BasicAuth, Trino, type QueryResult as TrinoQueryResult } from 'trino-client';

import type { ConnectionConfig } from '../interfaces';
import {
  buildQuery,
  formatTimeoutMessage,
  normalizeTimeoutMs,
  type QueryLifecycleState,
  toServerUrl,
  type TrinoRuntimeState,
  type TrinoWithInternals,
  trimOptional,
  throwIfQueryFailed,
  withTimeoutGuard,
} from './shared';
import { requireTrinoConnectionConfig } from './config';

const LOCAL_ROUND_TRIP_MS = 5;
/** A page (about 1 MB) that takes longer than this crosses a link on which compression pays off. */
const SLOW_PAGE_MS = 40;

// A string is matched whole, so digits inside it are never touched. A number matches only if it is an integer of 16+ digits.
const STRING_OR_LONG_INTEGER = /"[^"\\]*(?:\\.[^"\\]*)*"|(?<![\d.eE+-])-?\d{16,}(?![\d.eE])/g;

/** The length of each parsed response's text, which sizes its rows without looking at their values. */
export const responseLengths = new WeakMap<object, number>();

/** JSON numbers past 2^53 lose digits, so such integers stay as the text Trino sent. */
export function parseTrinoResponse(body: unknown): unknown {
  if (typeof body !== 'string' || body === '') return body;
  try {
    // Quoting the few long integers in the text is several times cheaper than a JSON.parse reviver.
    const exact = /[[,:]-?\d{16}/.test(body)
      ? body.replace(STRING_OR_LONG_INTEGER, (token) => token.startsWith('"') || Number.isSafeInteger(Number(token)) ? token : `"${token}"`)
      : body;
    const parsed = JSON.parse(exact) as unknown;
    if (typeof parsed === 'object' && parsed) responseLengths.set(parsed, body.length);
    return parsed;
  } catch { return body; }
}

export function createRuntimeState(config: ConnectionConfig, driverId: 'trino'): TrinoRuntimeState {
  const trinoConfig = requireTrinoConnectionConfig(config);
  const user = trimOptional(trinoConfig.settings.user);
  const password = trimOptional(trinoConfig.password);
  if (password && !user) {
    throw new Error('Trino basic authentication requires a user name.');
  }

  const httpAgent = new http.Agent({ keepAlive: true });
  const httpsAgent = new https.Agent({ keepAlive: true });
  const client = Trino.create({
    server: toServerUrl(trinoConfig),
    catalog: trimOptional(trinoConfig.settings.catalog),
    schema: trimOptional(trinoConfig.settings.schema),
    auth: password && user ? new BasicAuth(user, password) : undefined,
    session: trinoConfig.settings.properties,
    extraHeaders: trinoConfig.settings.headers,
    ssl: trinoConfig.settings.ssl
      ? { rejectUnauthorized: trinoConfig.settings.verifyServerCertificate ?? true }
      : undefined,
  }) as unknown as TrinoWithInternals;

  client.client.clientConfig.httpAgent = httpAgent;
  client.client.clientConfig.httpsAgent = httpsAgent;
  client.client.clientConfig.transformResponse = parseTrinoResponse;

  return {
    client,
    loopback: /^(localhost|127(\.\d+){3}|\[?::1\]?)$/i.test(trinoConfig.settings.host.trim()),
    httpAgent,
    httpsAgent,
    connection: {
      id: config.id,
      driver: driverId,
      config: trinoConfig,
      connectedAt: new Date().toISOString(),
    },
  };
}

/**
 * Gzip costs the server and the client more time than it saves on a local server. A loopback address alone may be
 * a tunnel to a far server, so the submit request must have answered quickly and later pages must arrive quickly.
 */
export function negotiateEncoding(state: TrinoRuntimeState, submitMs: number): void {
  setPlainResponses(state, submitMs < LOCAL_ROUND_TRIP_MS);
}

/** Call with a page requested while rows were already flowing, so its duration is transfer and not query work. */
export function compressIfSlow(state: TrinoRuntimeState, page: Promise<unknown>): void {
  const askedAt = performance.now();
  page.then(() => {
    if (performance.now() - askedAt > SLOW_PAGE_MS) setPlainResponses(state, false);
  }, () => undefined); // The caller awaits the page and sees its error.
}

/** Only a loopback server is ever asked for uncompressed responses; others keep the HTTP client's default. */
function setPlainResponses(state: TrinoRuntimeState, plain: boolean): void {
  if (!state.loopback) return;
  const clientConfig = state.client.client.clientConfig;
  const headers = { ...clientConfig.headers };
  if (plain) headers['Accept-Encoding'] = 'identity';
  else delete headers['Accept-Encoding'];
  clientConfig.headers = headers;
}

export function disposeRuntimeState(state: TrinoRuntimeState): void {
  state.httpAgent.destroy();
  state.httpsAgent.destroy();
}

/** Waits before asking again. */
const CANCEL_RETRY_MS = [0, 250, 1_000];

/**
 * Asks the server to stop a query, again if no answer comes back. After a dropped connection the HTTP agent can
 * hand out another idle socket that is just as dead, and the server would keep the query for minutes.
 */
export async function cancelTrinoQuery(state: TrinoRuntimeState, queryId: string): Promise<void> {
  for (const wait of CANCEL_RETRY_MS) {
    try {
      await state.client.cancel(queryId);
      return;
    } catch (error) {
      // The server answered, so asking again changes nothing.
      if ((error as { readonly response?: unknown }).response) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  await state.client.cancel(queryId);
}

const HEALTH_CHECK_SQL = 'SELECT 1 AS dbeagle_healthcheck';

function checkServer<T>(state: TrinoRuntimeState, timeoutSeconds: number | undefined, check: () => Promise<T>): Promise<T> {
  return withTimeoutGuard(
    withClientTimeout(state, timeoutSeconds, check),
    timeoutSeconds,
    () => {
      state.httpAgent.destroy();
      state.httpsAgent.destroy();
    },
  );
}

/** Runs a statement to its end. */
export async function runHealthCheck(
  state: TrinoRuntimeState,
  timeoutSeconds: number | undefined,
): Promise<void> {
  await checkServer(state, timeoutSeconds, async () => {
    const iterator = await state.client.query(buildQuery(state.connection.config, HEALTH_CHECK_SQL));
    const result = await iterator.next();
    if (result.value) {
      throwIfQueryFailed(result.value);
    }
  });
}

/**
 * Settles as soon as the server takes a statement, which proves the address and the credentials. Reading its
 * result takes four or more further round trips, and the first query of a connection would wait for all of
 * them. Whatever could go wrong there, that query reports itself.
 */
export async function runConnectCheck(
  state: TrinoRuntimeState,
  timeoutSeconds: number | undefined,
): Promise<void> {
  const iterator = await checkServer(state, timeoutSeconds, () =>
    state.client.query(buildQuery(state.connection.config, HEALTH_CHECK_SQL)));
  // Read to the end all the same, or the server would keep the query until it times out.
  void (async () => {
    while (!(await iterator.next()).done);
  })().catch(() => undefined);
}

export async function withClientTimeout<T>(
  state: TrinoRuntimeState,
  timeoutSeconds: number | undefined,
  action: () => Promise<T>,
): Promise<T> {
  const clientConfig = state.client.client.clientConfig;
  const previousTimeout = clientConfig.timeout;
  clientConfig.timeout = normalizeTimeoutMs(timeoutSeconds);

  try {
    return await action();
  } finally {
    clientConfig.timeout = previousTimeout;
  }
}

export async function* withClientTimeoutStream<T>(
  state: TrinoRuntimeState,
  timeoutSeconds: number | undefined,
  action: () => AsyncGenerator<T>,
): AsyncGenerator<T> {
  const clientConfig = state.client.client.clientConfig;
  const previousTimeout = clientConfig.timeout;
  clientConfig.timeout = normalizeTimeoutMs(timeoutSeconds);

  try {
    yield* action();
  } finally {
    clientConfig.timeout = previousTimeout;
  }
}

export function createQueryLifecycle(
  abortSignal: AbortSignal | undefined,
  timeoutSeconds: number | undefined,
): QueryLifecycleState & { dispose: () => void } {
  const lifecycle: QueryLifecycleState & {
    dispose: () => void;
    cancelListener: (() => void) | undefined;
    timeoutHandle?: NodeJS.Timeout;
  } = {
    cancelled: abortSignal?.aborted ?? false,
    timedOut: false,
    dispose: () => {
      if (lifecycle.cancelListener) {
        abortSignal?.removeEventListener('abort', lifecycle.cancelListener);
      }
      if (lifecycle.timeoutHandle) {
        clearTimeout(lifecycle.timeoutHandle);
      }
    },
    cancelListener: undefined,
  };

  if (abortSignal) {
    lifecycle.cancelListener = () => {
      lifecycle.cancelled = true;
    };
    abortSignal.addEventListener('abort', lifecycle.cancelListener);
  }

  if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
    lifecycle.timeoutHandle = setTimeout(() => {
      lifecycle.timedOut = true;
    }, timeoutSeconds * 1000);
  }

  return lifecycle;
}

export function captureQueryId(
  lifecycle: QueryLifecycleState,
  result: TrinoQueryResult,
  cancelQuery: (queryId: string) => Promise<void>,
): void {
  lifecycle.queryId = result.id;

  if (lifecycle.cancelled || lifecycle.timedOut) {
    void cancelQuery(result.id).catch(() => undefined);
  }
}

export function throwIfCancelledOrTimedOut(
  lifecycle: QueryLifecycleState,
  timeoutSeconds: number | undefined,
): void {
  if (lifecycle.cancelled) {
    throw new Error('The Trino query was cancelled.');
  }

  if (lifecycle.timedOut) {
    throw new Error(formatTimeoutMessage(timeoutSeconds ?? 0));
  }
}
