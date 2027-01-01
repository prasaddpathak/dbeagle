import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseDriver } from '../src/drivers/interfaces';
import { DriverRegistry } from '../src/drivers/registry';
import type { NativeBinding } from '../src/native/types';
import { collectGarbage } from '../src/runtime/memory';
import { DBeagleRuntime } from '../src/runtime/runtime';

const profile = { id: 'test', name: 'Test', driver: 'postgres', mcpEnabled: true, settings: { host: 'localhost', port: 5432, ssl: false } };
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A runtime whose stored pages count as `pageBytes` each, and whose stream can be held open. */
async function setup(pageBytes: number) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'dbeagle-trim-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  let finish: () => void = () => undefined;
  let held = Promise.resolve();
  const stream = async function* () {
    yield { columns: [{ name: 'n' }], rows: [[1]], pageNumber: 0, isLast: false };
    await held;
  };
  const driver = { id: 'postgres', connect: async () => ({ id: 'test', driver: 'postgres', config: profile }), disconnect: vi.fn(), stream, cancel: vi.fn() } as unknown as DatabaseDriver;
  const native = { createResultStore: () => {
    let rows = 0;
    return { preparePage: () => ({ jsonBytes: pageBytes, append: () => (rows += 1) }), rowCount: () => rows, finalize: vi.fn(), dispose: vi.fn() };
  } } as unknown as NativeBinding;
  const trimMemory = vi.fn();
  const runtime = new DBeagleRuntime({ dataDir, registry: new DriverRegistry([driver]), native, trimMemory,
    parser: { check_read_only: () => JSON.stringify({ readOnly: true, statements: [{}] }) } as never });
  cleanups.push(() => runtime.dispose());
  await runtime.invoke('connections.save', { profile });
  const start = async () => (await runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1' }) as { queryId: string }).queryId;
  const status = async (queryId: string) => (await runtime.invoke('query.status', { queryId }) as { status: string }).status;
  const completed = async (queryId: string) => { await vi.waitFor(async () => expect(await status(queryId)).toBe('completed')); };
  const hold = () => { held = new Promise<void>(resolve => { finish = resolve; }); };
  return { runtime, trimMemory, start, completed, hold, finish: () => finish() };
}

const LARGE = 40 * 1024 * 1024;

describe('trimming memory while idle', () => {
  it('trims once after a large result, and again after releasing it', async () => {
    const { runtime, trimMemory, start, completed } = await setup(LARGE);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const queryId = await start();
    await completed(queryId);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(trimMemory).toHaveBeenCalledTimes(1);
    await runtime.invoke('result.release', { queryId });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(trimMemory).toHaveBeenCalledTimes(2);
  });

  it('leaves small results alone', async () => {
    const { runtime, trimMemory, start, completed } = await setup(1024);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const queryId = await start();
    await completed(queryId);
    await runtime.invoke('result.release', { queryId });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(trimMemory).not.toHaveBeenCalled();
  });

  it('waits for running queries and for a quiet period between requests', async () => {
    const { runtime, trimMemory, start, completed, hold, finish } = await setup(LARGE);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    hold();
    const queryId = await start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(trimMemory).not.toHaveBeenCalled();
    finish();
    await completed(queryId);
    for (let index = 0; index < 5; index += 1) {
      await vi.advanceTimersByTimeAsync(300);
      await runtime.invoke('query.status', { queryId });
    }
    expect(trimMemory).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(trimMemory).toHaveBeenCalledOnce();
  });
});

it('collects garbage without leaving gc behind for other code', () => {
  collectGarbage();
  collectGarbage();
  expect((globalThis as { gc?: unknown }).gc).toBeUndefined();
});
