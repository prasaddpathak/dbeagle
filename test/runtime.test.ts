import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DBeagleRuntime, storageFromEnvironment } from '../src/runtime/runtime';
import { DriverRegistry } from '../src/drivers/registry';
import type { DatabaseDriver } from '../src/drivers/interfaces';
import type { NativeBinding } from '../src/native/types';
const profile = { id: 'test', name: 'Test', driver: 'postgres', mcpEnabled: true, settings: { host: 'localhost', port: 5432, ssl: false } };
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function setup(extra: ConstructorParameters<typeof DBeagleRuntime>[0] = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'dbeagle-runtime-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const stream = vi.fn(async function* () { yield { columns: [{ name: 'n' }], rows: [[1], [2], [3]], pageNumber: 0, isLast: true }; });
  const driver = { id: 'postgres', connect: vi.fn(async config => ({ id: config.id, driver: 'postgres', config })), disconnect: vi.fn(), stream, cancel: vi.fn(), testConnection: vi.fn(async () => ({ ok: true })) } as unknown as DatabaseDriver;
  const stores: { finalize: Mock; dispose: Mock }[] = [];
  const native: NativeBinding = { createResultStore: () => {
    const rows: unknown[][] = []; let finalized = false;
    const store = { appendPage: page => { rows.push(...page.rows.map(r => [...r])); return rows.length; }, rowCount: () => rows.length,
      finalize: vi.fn(() => { finalized = true; }), isFinalized: () => finalized, countRows: () => rows.length,
      getPage: (offset, limit) => ({ rows: rows.slice(offset, offset + limit), columns: [{ name: 'n' }], offset, limit, totalRows: rows.length, visibleRows: rows.length, finalized }),
      chart: vi.fn(),
      columnProfile: vi.fn(() => ({ totalRows: rows.length, visibleRows: rows.length, columnIndex: 0, distinctValues: rows.length, truncated: false, values: rows.map(row => ({ value: row[0], label: String(row[0]), count: 1 })) })),
      exportCsv: vi.fn(), exportJson: vi.fn(), dispose: vi.fn() };
    stores.push(store);
    return store;
  } };
  const runtime = new DBeagleRuntime({ dataDir, registry: new DriverRegistry([driver]), native,
    parser: { check_read_only: sql => JSON.stringify({ readOnly: /^select/i.test(sql), statements: [{}] }), format_sql: () => '{}', split_statements: sql => JSON.stringify([{ index: 0, text: sql.replace(/;$/, ''), startOffset: 0, endOffset: sql.replace(/;$/, '').length, terminated: sql.endsWith(';') }]), complete_with_metadata: () => '{}' }, ...extra });
  cleanups.push(() => runtime.dispose());
  if (extra.mode !== 'agent') await runtime.invoke('connections.save', { profile });
  return { runtime, dataDir, driver, stream, stores };
}
async function finish(runtime: DBeagleRuntime, queryId: string) {
  for (let i = 0; i < 100; i++) {
    const status = await runtime.invoke('query.status', { queryId }) as { status: string };
    if (status.status !== 'running') return status;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  throw new Error('Query failed to finish');
}
describe('headless runtime', () => {
  it('runs and pages bounded results without VS Code', async () => {
    const { runtime } = await setup();
    expect(await runtime.invoke('system.info')).toMatchObject({ capabilities: expect.arrayContaining(['filter.in', 'result.columnProfile']) });
    expect(await runtime.invoke('sql.statements', { sql: 'select 1;' })).toMatchObject([{ text: 'select 1', terminated: true }]);
    const start = await runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1', maxRows: 2 }) as { queryId: string };
    expect(await finish(runtime, start.queryId)).toMatchObject({ status: 'completed', rowCount: 2, truncated: true });
    expect(await runtime.invoke('result.page', { queryId: start.queryId })).toMatchObject({ rows: [[1], [2]], limit: 100 });
    expect(await runtime.invoke('result.columnProfile', { queryId: start.queryId, request: { column: 0 } })).toMatchObject({ visibleRows: 2, distinctValues: 2 });
    expect(await runtime.invoke('result.stats', { queryId: start.queryId })).toMatchObject({ rowCount: 2, columnCount: 1, diskBytes: 0, storage: 'memory', finalized: true });
    await runtime.invoke('result.release', { queryId: start.queryId });
    await expect(runtime.invoke('query.status', { queryId: start.queryId })).rejects.toThrow('released');
  });
  it('tests draft connection settings without persisting the profile', async () => {
    const { runtime, dataDir, driver } = await setup();
    const draft = { ...profile, id: 'draft', name: 'Draft', settings: { ...profile.settings, host: 'draft.example.test' } };
    expect(await runtime.invoke('connections.test', { profile: draft, password: 'temporary' })).toMatchObject({ ok: true });
    expect(driver.testConnection).toHaveBeenCalledWith(expect.objectContaining({ id: 'draft', password: 'temporary', settings: expect.objectContaining({ host: 'draft.example.test' }) }));
    expect(await readFile(path.join(dataDir, 'connections.json'), 'utf8')).not.toContain('draft.example.test');
  });
  it('persists a connection-level write policy and defaults older profiles to read-only', async () => {
    const { runtime } = await setup();
    expect(await runtime.invoke('connections.list')).toEqual([
      expect.objectContaining({ id: 'test', allowWrites: false }),
    ]);
    await runtime.invoke('connections.save', { profile: { ...profile, allowWrites: true } });
    expect(await runtime.invoke('connections.list')).toEqual([
      expect.objectContaining({ id: 'test', allowWrites: true }),
    ]);
    await expect(runtime.invoke('connections.save', {
      profile: { ...profile, allowWrites: 'yes' },
    })).rejects.toThrow('allowWrites must be a boolean');
  });
  it('requires explicit human writes and rejects invalid limits', async () => {
    const { runtime, stream } = await setup();
    await expect(runtime.invoke('query.start', { connectionId: 'test', sql: 'delete from t' })).rejects.toThrow('Read-only');
    expect(stream).not.toHaveBeenCalled();
    await expect(runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1', pageSize: -1 })).rejects.toThrow('integer');
    const start = await runtime.invoke('query.start', { connectionId: 'test', sql: 'delete from t', allowWrites: true }) as { queryId: string };
    await finish(runtime, start.queryId); expect(stream).toHaveBeenCalledOnce();
  });
  it('agent access requires opt-in and cannot enable writes or mutate profiles', async () => {
    const { runtime: human, dataDir } = await setup();
    await human.invoke('connections.save', { profile: { ...profile, mcpEnabled: false } });
    const { runtime: agent } = await setup({ mode: 'agent', dataDir });
    expect(await agent.invoke('connections.list')).toEqual([]);
    await expect(agent.invoke('query.start', { connectionId: 'test', sql: 'select 1' })).rejects.toThrow('opted in');
    await expect(agent.invoke('connections.save', { profile })).rejects.toThrow('human');
    await human.invoke('connections.save', { profile });
    await expect(agent.invoke('query.start', { connectionId: 'test', sql: 'delete from t', allowWrites: true })).rejects.toThrow('Read-only');
    await expect(agent.invoke('connections.test', { profile })).rejects.toThrow('human session');
  });
  it('persists only secret references and rejects plaintext settings', async () => {
    const set = vi.fn(async () => undefined);
    const { runtime, dataDir } = await setup({ secrets: { set, get: vi.fn(), delete: vi.fn() } });
    await runtime.invoke('connections.save', { profile, password: 'DO-NOT-PERSIST' });
    expect(await readFile(path.join(dataDir, 'connections.json'), 'utf8')).not.toContain('DO-NOT-PERSIST');
    expect(set).toHaveBeenCalledWith({ kind: 'keychain', name: 'test:password' }, 'DO-NOT-PERSIST');
    await expect(runtime.invoke('connections.save', { profile: { ...profile, settings: { ...profile.settings, password: 'secret' } } })).rejects.toThrow('secret references');
  });
  it('enforces retained result and aggregate byte quotas', async () => {
    const { runtime } = await setup({ maxRetainedResults: 1, maxResultBytes: 1 });
    const start = await runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1' }) as { queryId: string };
    expect(await finish(runtime, start.queryId)).toMatchObject({ status: 'failed', rowCount: 0 });
    await expect(runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1' })).rejects.toThrow('Result quota');
  });
  it('bounds a page by bytes only when asked, and reads long cells in parts', async () => {
    const { runtime, stores } = await setup();
    const { queryId } = await runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1' }) as { queryId: string };
    await finish(runtime, queryId);
    const bounded = { columns: [], rows: [], clipped: [], more: true };
    const store = Object.assign(stores[0]!, { boundedPage: vi.fn(async () => bounded), cellText: vi.fn(() => ({ text: 'x', bytes: 9, next: 1 })) });
    expect(await runtime.invoke('result.page', { queryId, offset: 1, limit: 2 })).toMatchObject({ rows: [[2], [3]] });
    expect(store.boundedPage).not.toHaveBeenCalled();
    const options = { sort: [{ column: 0 }] };
    expect(await runtime.invoke('result.page', { queryId, offset: 1, limit: 2, maxBytes: 4 << 20, options })).toBe(bounded);
    expect(store.boundedPage).toHaveBeenCalledWith(1, 2, 4 << 20, options);
    await expect(runtime.invoke('result.page', { queryId, maxBytes: 9 << 20 })).rejects.toThrow('integer');
    expect(await runtime.invoke('result.cell', { queryId, row: 7, column: 0, start: 3 })).toMatchObject({ next: 1 });
    expect(store.cellText).toHaveBeenCalledWith(0, 7, 3, 1 << 20);
    for (const missing of [{ row: 7 }, { column: 0 }, { row: -1, column: 0 }]) {
      await expect(runtime.invoke('result.cell', { queryId, ...missing })).rejects.toThrow();
    }
  });
  it('reports what a result takes, and lets other requests run while it is exported', async () => {
    const { runtime, stores } = await setup();
    const { queryId } = await runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1' }) as { queryId: string };
    await finish(runtime, queryId);
    let written!: (rows: number) => void;
    const store = Object.assign(stores[0]!, { usage: () => ({ memoryBytes: 5, diskBytes: 6 }), exportAsync: vi.fn(() => new Promise<number>(resolve => { written = resolve; })) });
    expect(await runtime.invoke('result.stats', { queryId })).toMatchObject({ memoryBytes: 5, diskBytes: 6, storage: 'disk', columnCount: 1 });
    const exporting = runtime.invoke('result.export', { queryId, format: 'json', path: '/tmp/x.json' });
    expect(await runtime.invoke('query.status', { queryId })).toMatchObject({ status: 'completed' });
    written(3);
    expect(await exporting).toMatchObject({ rowCount: 3 });
    expect(store.exportAsync).toHaveBeenCalledWith(path.resolve('/tmp/x.json'), 'json', undefined);
  });
  it('fails a query whose last rows cannot be stored instead of completing it', async () => {
    const { runtime, stream, stores } = await setup();
    stream.mockImplementation(async function* () {
      yield { columns: [{ name: 'n' }], rows: [[1]], pageNumber: 0, isLast: false };
      stores[0]!.finalize.mockImplementation(() => { throw new Error('The disk is too full to keep this result.'); });
    });
    const { queryId } = await runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1' }) as { queryId: string };
    expect(await finish(runtime, queryId)).toMatchObject({ status: 'failed', error: expect.stringContaining('disk is too full') });
    expect(stores[0]!.finalize).toHaveBeenCalledOnce();
  });
  it('reads storage limits in megabytes from the environment and rejects anything else', () => {
    expect(storageFromEnvironment({})).toBeUndefined();
    expect(storageFromEnvironment({ DBEAGLE_RESULT_MEMORY_MB: '64', DBEAGLE_RESULT_DISK_MB: ' 0 ' })).toEqual({ memoryBytes: 64 << 20, diskBytes: 0 });
    for (const bad of ['-1', '1.5', 'many']) expect(() => storageFromEnvironment({ DBEAGLE_RESULT_DISK_MB: bad })).toThrow('whole number');
  });
  it('bounds agent requests centrally and denies results after opt-in is revoked', async () => {
    const { runtime: human, dataDir } = await setup();
    const { runtime: agent } = await setup({ mode: 'agent', dataDir });
    await expect(agent.invoke('query.start', { connectionId: 'test', sql: 'select 1', maxRows: 1001 })).rejects.toThrow('integer');
    await expect(agent.invoke('query.start', { connectionId: 'test', sql: 'select 1', timeoutSeconds: 61 })).rejects.toThrow('integer');
    const start = await agent.invoke('query.start', { connectionId: 'test', sql: 'select 1' }) as { queryId: string };
    await finish(agent, start.queryId);
    await human.invoke('connections.save', { profile: { ...profile, mcpEnabled: false } });
    await expect(agent.invoke('result.page', { queryId: start.queryId })).rejects.toThrow('opted in');
  });
  it('keeps cancellation pending until the driver actually settles', async () => {
    const { runtime, stream } = await setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    stream.mockImplementation(async function* () { await gate; yield { columns: [{ name: 'n' }], rows: [], pageNumber: 0, isLast: true }; });
    const start = await runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1' }) as { queryId: string };
    await new Promise(resolve => setTimeout(resolve, 1));
    expect(await runtime.invoke('query.cancel', { queryId: start.queryId })).toMatchObject({ status: 'running', cancellationRequested: true });
    release();
    expect(await finish(runtime, start.queryId)).toMatchObject({ status: 'cancelled', cancelReason: 'user' });
  });
  it('expires idle results and accepts human zero-column command completion', async () => {
    const { runtime, stream } = await setup({ resultTtlMs: 5 });
    stream.mockImplementation(async function* () { yield { columns: [], rows: [], pageNumber: 0, isLast: true }; });
    // Freeze only the clock: real timers and filesystem I/O can still settle.
    // A 5 ms wall-clock TTL can otherwise expire before Windows polls completion.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = await runtime.invoke('query.start', { connectionId: 'test', sql: 'create table t (n int)', allowWrites: true }) as { queryId: string };
      expect(await finish(runtime, start.queryId)).toMatchObject({ status: 'completed', rowCount: 0 });
      vi.setSystemTime(Date.now() + 10);
      await expect(runtime.invoke('result.page', { queryId: start.queryId })).rejects.toThrow('released');
    } finally { vi.useRealTimers(); }
  });

  it('retains SQL diagnostics while redacting resolved secrets', async () => {
    const { runtime, stream } = await setup();
    await runtime.invoke('connections.session', { profile, password: 'super-secret' });
    stream.mockImplementation(async function* () { throw new Error('Syntax near FROM; password=super-secret and super-secret'); yield { columns: [], rows: [], pageNumber: 0, isLast: true }; });
    const start = await runtime.invoke('query.start', { connectionId: 'test', sql: 'select broken' }) as { queryId: string };
    const status = await finish(runtime, start.queryId);
    expect(status).toMatchObject({ status: 'failed', error: expect.stringContaining('Syntax near FROM') });
    expect(JSON.stringify(status)).not.toContain('super-secret');
  });

  it('preserves disabled human timeouts while retaining agent timeout limits', async () => {
    const { runtime, stream } = await setup();
    await runtime.invoke('connections.save', { profile: { ...profile, settings: { ...profile.settings, timeoutSeconds: 0 } } });
    const started = await runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1', timeoutSeconds: 0 }) as { queryId: string };
    expect(await finish(runtime, started.queryId)).toMatchObject({ status: 'completed' });
    expect(stream).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ timeoutSeconds: 0 }));
  });

  it('establishes and reuses real connections without exposing credentials on failure', async () => {
    const { runtime, driver } = await setup();
    expect(await runtime.invoke('connections.connect', { connectionId: 'test' })).toEqual({ connected: true });
    await runtime.invoke('connections.connect', { connectionId: 'test' });
    expect(driver.connect).toHaveBeenCalledTimes(1);
    await runtime.invoke('connections.disconnect', { connectionId: 'test' });
    vi.mocked(driver.connect).mockRejectedValue(new Error('password=fixture-secret'));
    await expect(runtime.invoke('connections.connect', { connectionId: 'test' })).rejects.toThrow('Check connection settings and credentials');
  });
  it('accepts existing long timeouts and large pools and preserves driver timing', async () => {
    const { runtime, stream, driver } = await setup();
    await runtime.invoke('connections.save', { profile: { ...profile, settings: { ...profile.settings, timeoutSeconds: 7200, maxPoolSize: 100 } } });
    stream.mockImplementation(async function* () {
      yield { columns: [{ name: 'n' }], rows: [[1]], pageNumber: 0, isLast: true, stats: { executionTimeMs: 1234 } };
    });
    const query = await runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1', timeoutSeconds: 7200 }) as { queryId: string };
    expect(await finish(runtime, query.queryId)).toMatchObject({ status: 'completed', stats: { executionTimeMs: 1234 } });
    expect(driver.connect).toHaveBeenCalledWith(expect.objectContaining({ settings: expect.objectContaining({ maxPoolSize: 100 }) }));
    expect(stream).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ timeoutSeconds: 7200 }));
  });

  async function completed(runtime: DBeagleRuntime) {
    const { queryId } = await runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1' }) as { queryId: string };
    await finish(runtime, queryId);
    return { queryId };
  }
  /** Fakes the clock and the expiry timer; real I/O and query polling still run. */
  async function withFakeClock(work: () => Promise<void>) {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try { await work(); } finally { vi.useRealTimers(); }
  }

  it('frees a store as soon as its result is released', async () => {
    const { runtime, stores } = await setup();
    const released = await completed(runtime);
    await completed(runtime);
    await runtime.invoke('result.release', released);
    expect(stores.map(store => store.dispose.mock.calls.length)).toEqual([1, 0]);
  });

  it('disposes the same store only once for concurrent releases', async () => {
    const { runtime, stores } = await setup();
    const result = await completed(runtime);
    await Promise.all([runtime.invoke('result.release', result), runtime.invoke('result.release', result)]);
    expect(stores[0]!.dispose).toHaveBeenCalledOnce();
  });

  it('does not allocate a result after shutdown begins during profile lookup', async () => {
    const { runtime, stores } = await setup();
    const start = runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1' });
    const closing = runtime.dispose();
    await expect(start).rejects.toThrow('Runtime disposed');
    await closing;
    expect(stores).toHaveLength(0);
  });

  it('frees every store when the runtime is disposed', async () => {
    const { runtime, stores } = await setup();
    await completed(runtime);
    await completed(runtime);
    await runtime.dispose();
    expect(stores.map(store => store.dispose.mock.calls.length)).toEqual([1, 1]);
  });

  it('frees a query that outlives shutdown only after it stops using its store', async () => {
    const { runtime, stream, stores } = await setup({ shutdownTimeoutMs: 1 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    stream.mockImplementation(async function* () { await gate; yield { columns: [{ name: 'n' }], rows: [[1]], pageNumber: 0, isLast: true }; });
    await runtime.invoke('query.start', { connectionId: 'test', sql: 'select 1' });
    await vi.waitFor(() => expect(stream).toHaveBeenCalled());
    await runtime.dispose();
    expect(stores[0]!.dispose).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(stores[0]!.dispose).toHaveBeenCalledOnce());
    expect(stores[0]!.finalize.mock.invocationCallOrder[0]).toBeLessThan(stores[0]!.dispose.mock.invocationCallOrder[0]!);
  });

  it('frees expired results without waiting for another request', async () => {
    const { runtime, stores } = await setup({ resultTtlMs: 1000 });
    await withFakeClock(async () => {
      await completed(runtime);
      vi.advanceTimersByTime(1000);
      expect(stores[0]!.dispose).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1000);
      expect(stores[0]!.dispose).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('expires results after the last read, not after completion', async () => {
    const { runtime, dataDir, stores } = await setup({ resultTtlMs: 1000 });
    await withFakeClock(async () => {
      const query = await completed(runtime);
      const reads: [string, object][] = [
        ['result.page', {}], ['result.stats', {}],
        ['result.chart', { request: { chartType: 'bar', xColumn: 0, yColumn: 0 } }],
        ['result.columnProfile', { request: { column: 0 } }],
        ['result.export', { format: 'csv', path: path.join(dataDir, 'out.csv') }],
      ];
      for (const [method, params] of reads) {
        vi.advanceTimersByTime(900);
        await runtime.invoke(method, { ...query, ...params });
      }
      expect(stores[0]!.dispose).not.toHaveBeenCalled();
      vi.advanceTimersByTime(900);
      await runtime.invoke('query.status', query);
      vi.advanceTimersByTime(101);
      await expect(runtime.invoke('query.status', query)).rejects.toThrow('released');
      expect(stores[0]!.dispose).toHaveBeenCalledOnce();
    });
  });

  it('extends agent results only while the connection stays opted in', async () => {
    const { runtime: human, dataDir } = await setup();
    const { runtime: agent, stores } = await setup({ mode: 'agent', dataDir, resultTtlMs: 1000 });
    await withFakeClock(async () => {
      const query = await completed(agent);
      vi.advanceTimersByTime(900);
      await agent.invoke('result.page', query);
      vi.advanceTimersByTime(900);
      await agent.invoke('result.page', query);
      await human.invoke('connections.save', { profile: { ...profile, mcpEnabled: false } });
      vi.advanceTimersByTime(900);
      await expect(agent.invoke('result.page', query)).rejects.toThrow('opted in');
      vi.advanceTimersByTime(1100);
      expect(stores[0]!.dispose).toHaveBeenCalledOnce();
    });
  });

  it('releases and expires results held by a native module without dispose', async () => {
    const base = await setup();
    const native: NativeBinding = { createResultStore: () => ({
      appendPage: () => 0, rowCount: () => 0, finalize: () => undefined, isFinalized: () => true, countRows: () => 0,
      getPage: vi.fn(), chart: vi.fn(), columnProfile: vi.fn(), exportCsv: vi.fn(), exportJson: vi.fn(),
    }) };
    const { runtime } = await setup({ native, dataDir: base.dataDir, resultTtlMs: 1000 });
    await withFakeClock(async () => {
      const first = await completed(runtime);
      await expect(runtime.invoke('result.release', first)).resolves.toEqual({ released: true });
      const second = await completed(runtime);
      vi.advanceTimersByTime(2000);
      await expect(runtime.invoke('query.status', second)).rejects.toThrow('released');
    });
    await expect(runtime.dispose()).resolves.toBeUndefined();
  });
});
