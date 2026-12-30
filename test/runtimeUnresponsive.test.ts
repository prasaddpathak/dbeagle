import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DatabaseDriver, StreamQueryRequest } from '../src/drivers/interfaces';
import { DriverRegistry } from '../src/drivers/registry';
import type { NativeBinding } from '../src/native/types';
import { DBeagleRuntime } from '../src/runtime/runtime';
import { serveStdio } from '../src/runtime/server';

/** A driver that cannot see a cancel or a timeout: every server call it is given stays unanswered. */
const profile = { id: 'test', name: 'Test', driver: 'postgres', settings: { host: 'localhost', port: 5432, ssl: false } };
const never = () => new Promise<never>(() => undefined);
const page = (isLast: boolean) => ({ columns: [{ name: 'n' }], rows: [[1], [2]], pageNumber: 0, isLast, queryId: 'driver-1' });
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(overrides: Partial<DatabaseDriver> = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'dbeagle-unresponsive-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const driver = {
    id: 'postgres',
    connect: vi.fn(async (config: { id: string }) => ({ id: config.id, driver: 'postgres', config })),
    disconnect: vi.fn(),
    cancel: vi.fn(never),
    stream: vi.fn(async function* (_connection: unknown, request: StreamQueryRequest) {
      if (request.sql.includes('healthy')) {
        yield page(true);
        return;
      }
      await never();
    }),
    ...overrides,
  } as unknown as DatabaseDriver;
  const native: NativeBinding = {
    createResultStore: () => {
      const rows: unknown[] = [];
      return {
        appendPage: (input: { rows: readonly unknown[] }) => rows.push(...input.rows),
        rowCount: () => rows.length,
        finalize: () => undefined,
      } as unknown as ReturnType<NativeBinding['createResultStore']>;
    },
  };
  const runtime = new DBeagleRuntime({
    dataDir,
    registry: new DriverRegistry([driver]),
    native,
    parser: {
      check_read_only: () => JSON.stringify({ readOnly: true, statements: [{}] }),
    } as unknown as NonNullable<ConstructorParameters<typeof DBeagleRuntime>[0]>['parser'],
  });
  await runtime.invoke('connections.save', { profile });
  vi.useFakeTimers();
  const start = async (sql = 'select 1', extra: Record<string, unknown> = {}) =>
    (await runtime.invoke('query.start', { connectionId: 'test', sql, ...extra }) as { queryId: string }).queryId;
  const status = (queryId: string) => runtime.invoke('query.status', { queryId }) as Promise<{ status: string; error?: string; truncated: boolean }>;
  return { runtime, driver, start, status };
}

function track(promise: Promise<unknown>) {
  const state: { done: boolean; value?: unknown; error?: Error } = { done: false };
  promise.then(
    (value) => { state.done = true; state.value = value; },
    (error: Error) => { state.done = true; state.error = error; },
  );
  return state;
}

/** The profile is read from disk, so real I/O has to happen between fake timer steps. */
async function tick(ms = 0) {
  for (let i = 0; i < 20; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => process.nextTick(resolve));
  }
  await vi.advanceTimersByTimeAsync(ms);
}

describe('runtime with an unresponsive driver', () => {
  it('answers query.cancel without waiting for the driver for ever, then ends the query', async () => {
    const { runtime, driver, start, status } = await setup({
      stream: vi.fn(async function* () {
        yield page(false);
        await never();
      }) as unknown as DatabaseDriver['stream'],
    });
    const queryId = await start();
    await tick();
    const cancel = track(runtime.invoke('query.cancel', { queryId }));
    await tick(1_000);
    expect(cancel.done).toBe(true);
    expect(cancel.error).toBeUndefined();
    expect(driver.cancel).toHaveBeenCalledWith(expect.anything(), 'driver-1');
    await tick(3_000);
    expect(await status(queryId)).toMatchObject({ status: 'cancelled' });
  });

  it('releases a result whose driver never returns, and keeps other results', async () => {
    const { runtime, start, status } = await setup();
    const kept = await start('select healthy');
    const stuck = await start();
    await tick();
    const release = track(runtime.invoke('result.release', { queryId: stuck }));
    await tick(5_000);
    expect(release.value).toEqual({ released: true });
    await expect(status(stuck)).rejects.toThrow('released');
    expect(await status(kept)).toMatchObject({ status: 'completed' });
  });

  it('ends a timed-out query', async () => {
    const { start, status } = await setup();
    const queryId = await start('select 1', { timeoutSeconds: 2 });
    await tick(2_000);
    expect(await status(queryId)).toMatchObject({ status: 'running' });
    await tick(5_000);
    expect(await status(queryId)).toMatchObject({ status: 'cancelled', error: expect.stringContaining('timed out') });
  });

  it('does not end a query without a timeout or a cancel', async () => {
    const { start, status } = await setup();
    const queryId = await start('select 1', { timeoutSeconds: 0 });
    await tick(60 * 60 * 1000);
    expect(await status(queryId)).toMatchObject({ status: 'running' });
  });

  it('ends a cancelled query at once while the connection is still being made', async () => {
    const { runtime, start, status } = await setup({ connect: vi.fn(never) });
    const queryId = await start();
    await tick();
    await runtime.invoke('query.cancel', { queryId });
    await tick(1);
    expect(await status(queryId)).toMatchObject({ status: 'cancelled' });
  });

  it('completes a truncated query although its cancel is never answered', async () => {
    const { start, status } = await setup({
      stream: vi.fn(async function* () { yield page(false); }) as unknown as DatabaseDriver['stream'],
    });
    const queryId = await start('select 1', { maxRows: 1 });
    await tick(1_000);
    expect(await status(queryId)).toMatchObject({ status: 'completed', truncated: true });
  });

  it('disposes within its limit', async () => {
    const { runtime, start } = await setup();
    await start();
    await tick();
    const disposed = track(runtime.dispose());
    await tick(5_000);
    expect(disposed.done).toBe(true);
  });
});

describe('serveStdio shutdown', () => {
  it('disposes the runtime although a request never finishes', async () => {
    vi.useFakeTimers();
    const input = new PassThrough();
    const endpoint = { invoke: vi.fn(never), dispose: vi.fn(async () => undefined) };
    const serving = track(serveStdio(endpoint, input, new PassThrough()));
    input.end('{"jsonrpc":"2.0","id":1,"method":"metadata.schemas"}\n');
    await tick();
    expect(endpoint.dispose).not.toHaveBeenCalled();
    await tick(2_000);
    expect(endpoint.dispose).toHaveBeenCalledOnce();
    expect(serving.done).toBe(true);
  });
});

describe('runtime memory while streaming', () => {
  it('lets go of each driver page while the query is still running', async () => {
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    const seen: WeakRef<object>[] = [];
    let finish: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const { start, status } = await setup({
      stream: vi.fn(async function* () {
        for (let i = 0; i < 50; i += 1) {
          const next = page(false);
          seen.push(new WeakRef(next));
          yield next;
        }
        await held;
      }) as unknown as DatabaseDriver['stream'],
    });
    vi.useRealTimers();
    const queryId = await start();
    await vi.waitFor(() => expect(seen).toHaveLength(50));
    // A WeakRef keeps its target until the turn that created it has ended.
    await new Promise((resolve) => setTimeout(resolve, 10));
    collect();

    expect(await status(queryId)).toMatchObject({ status: 'running' });
    expect(seen.filter((ref) => ref.deref() !== undefined).length).toBeLessThanOrEqual(2);
    finish();
  });
});
