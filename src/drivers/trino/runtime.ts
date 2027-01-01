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

/** JSON numbers past 2^53 lose digits, so such integers stay as the text Trino sent. */
export function parseTrinoResponse(body: unknown): unknown {
  if (typeof body !== 'string' || body === '') return body;
  try {
    if (!/\d{16}/.test(body)) return JSON.parse(body) as unknown;
    const exact = (_key: string, value: unknown, context?: { source?: string }) =>
      typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '') ? context!.source : value;
    return JSON.parse(body, exact as (key: string, value: unknown) => unknown) as unknown;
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

export function disposeRuntimeState(state: TrinoRuntimeState): void {
  state.httpAgent.destroy();
  state.httpsAgent.destroy();
}

export async function runHealthCheck(
  state: TrinoRuntimeState,
  timeoutSeconds: number | undefined,
): Promise<void> {
  await withTimeoutGuard(
    withClientTimeout(state, timeoutSeconds, async () => {
      const iterator = await state.client.query(
        buildQuery(state.connection.config, 'SELECT 1 AS dbeagle_healthcheck'),
      );
      const result = await iterator.next();
      if (result.value) {
        throwIfQueryFailed(result.value);
      }
    }),
    timeoutSeconds,
    () => {
      state.httpAgent.destroy();
      state.httpsAgent.destroy();
    },
  );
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
