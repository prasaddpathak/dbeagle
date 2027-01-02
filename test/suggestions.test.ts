import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DBeagleRuntime } from '../src/runtime/runtime';
import { DriverRegistry } from '../src/drivers/registry';
import type { ColumnInfo, ConnectionConfig, DatabaseDriver, DriverId, TableInfo } from '../src/drivers/interfaces';
import type { RuntimeParser } from '../src/runtime/bindings';
import type { MetadataScope, SuggestResult } from '../src/runtime/suggestions';
import type { NativeBinding } from '../src/native/types';

interface EngineRequest { sql: string; offset: number; dialect: string; defaultCatalog?: string; defaultSchema?: string; explicit: boolean; limit: number }
type Op = { op: string; catalog?: string; schema?: string; table?: string; names?: string[]; items?: { name: string }[] };

/**
 * Stands in for the WASM engine. The SQL is a list of scopes: `tables`, `columns:orders`, `catalogs`, `schemas`,
 * with `@catalog.schema` to leave the defaults. Items are the names applied for those scopes; the others are missing.
 */
function fakeEngine() {
  const known = new Map<string, string[]>();
  const requests: EngineRequest[] = [];
  const applied: { id: string; ops: Op[] }[] = [];
  const key = (id: string, scope: { kind: string; catalog?: string; schema?: string; table?: string }) =>
    [id, scope.kind, scope.catalog ?? '', scope.schema ?? '', scope.table ?? ''].join('|');
  const scopes = (request: EngineRequest): MetadataScope[] => request.sql.split(' ').filter(word => /^(catalogs|schemas|tables|columns)/.test(word)).map(word => {
    const [head, at] = word.split('@');
    const [kind, table] = head!.split(':');
    const [catalog = request.defaultCatalog ?? '', schema = request.defaultSchema ?? ''] = at?.split('.') ?? [];
    if (kind === 'catalogs') return { kind };
    if (kind === 'schemas') return { kind, catalog };
    if (kind === 'tables') return { kind, catalog, schema };
    return { kind: 'columns', catalog, schema, table: table! };
  });
  const parser: RuntimeParser = {
    check_read_only: () => JSON.stringify({ readOnly: true, statements: [{}] }),
    format_sql: () => '{}',
    complete_with_metadata: () => '{"items":[]}',
    suggest_apply_metadata: (id, json) => {
      const ops = JSON.parse(json) as Op[];
      applied.push({ id, ops });
      for (const op of ops) {
        if (op.op === 'reset') { for (const name of [...known.keys()]) if (name.startsWith(`${id}|`)) known.delete(name); continue; }
        known.set(key(id, { ...op, kind: op.op }), op.names ?? op.items!.map(item => item.name));
      }
    },
    suggest: (id, json) => {
      const request = JSON.parse(json) as EngineRequest;
      requests.push(request);
      const wanted = scopes(request);
      return JSON.stringify({
        replaceStart: request.offset, replaceEnd: request.offset, context: request.sql.startsWith('--') ? 'none' : 'relation', truncated: false,
        items: wanted.flatMap(scope => known.get(key(id, scope)) ?? []).map(label => ({ label })),
        missing: request.sql.startsWith('--') ? [] : wanted.filter(scope => !known.has(key(id, scope))),
      });
    },
  };
  return { parser, requests, applied };
}

function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const table = (name: string): TableInfo => ({ catalog: 'db', schema: 'app', name, type: 'table' });
const column = (name: string): ColumnInfo => ({ catalog: 'db', schema: 'app', table: 't', name, type: 'int', nullable: false });

function fakeDriver(id: DriverId) {
  const sessions = new Map<string, ConnectionConfig>();
  const driver = {
    id, displayName: id, features: { supportsCancellation: true },
    connect: vi.fn(async (config: ConnectionConfig) => { sessions.set(config.id, config); return { id: config.id, driver: id, config, connectedAt: '' }; }),
    disconnect: vi.fn(async (connection: { id: string }) => { sessions.delete(connection.id); }),
    getSessionDefaults: vi.fn((connectionId: string) => sessions.has(connectionId) ? { catalog: 'db', schema: 'app' } : undefined),
    getCatalogs: vi.fn(async () => [{ name: 'db' }, { name: 'other' }]),
    getSchemas: vi.fn(async (_c: unknown, catalog: string) => [{ catalog, name: 'app' }]),
    getTables: vi.fn(async (_c: unknown, _catalog: string, schema: string): Promise<readonly TableInfo[]> => [table(`${schema}_orders`)]),
    getColumns: vi.fn(async (_c: unknown, _catalog: string, _schema: string, name: string): Promise<readonly ColumnInfo[]> => [column(`${name}_id`)]),
    getSchemaColumns: vi.fn(async () => []),
    stream: vi.fn(async function* () { yield { columns: [], rows: [], pageNumber: 0, isLast: true }; }),
    cancel: vi.fn(), testConnection: vi.fn(),
  };
  return driver;
}

const native: NativeBinding = { createResultStore: () => ({ appendPage: () => 0, rowCount: () => 0, finalize: () => undefined }) as unknown as ReturnType<NativeBinding['createResultStore']> };
const profileFor = (id = 'pg', settings: Record<string, unknown> = {}, driver: DriverId = 'postgres') =>
  ({ id, name: id, driver, mcpEnabled: true, settings: { host: 'localhost', port: 5432, ssl: false, ...settings } });
const cleanups: (() => Promise<unknown>)[] = [];

async function setup(options: { driver?: DriverId; settings?: Record<string, unknown>; connect?: boolean; runtime?: ConstructorParameters<typeof DBeagleRuntime>[0]; parser?: RuntimeParser } = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'dbeagle-suggest-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const driver = fakeDriver(options.driver ?? 'postgres');
  const engine = fakeEngine();
  const runtime = new DBeagleRuntime({ dataDir, registry: new DriverRegistry([driver as unknown as DatabaseDriver]), native, parser: options.parser ?? engine.parser, ...options.runtime });
  cleanups.push(async () => { const done = runtime.dispose(); await vi.advanceTimersByTimeAsync(10_000); await done; });
  const open = async (id = 'pg', settings = options.settings) => {
    await runtime.invoke('connections.session', { profile: profileFor(id, settings, driver.id) });
    if (options.connect !== false) await runtime.invoke('connections.connect', { connectionId: id });
  };
  if (options.runtime?.mode !== 'agent') await open();
  const suggest = (sql: string, extra: Record<string, unknown> = {}, connectionId = 'pg') =>
    runtime.invoke('sql.suggest', { connectionId, sql, offset: sql.length, ...extra }) as Promise<SuggestResult>;
  const labels = async (sql: string, connectionId = 'pg') => ((await suggest(sql, {}, connectionId)).items as { label: string }[]).map(item => item.label);
  return { runtime, driver, engine, suggest, labels, open, dataDir };
}
/** Lets resolved fake drivers and the load bookkeeping run. */
const settle = () => vi.advanceTimersByTimeAsync(0);
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
function watch<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: unknown } = { done: false };
  void promise.then(value => { state.done = true; state.value = value; }, (error: unknown) => { state.done = true; state.error = error; });
  return state;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.useRealTimers(); });

describe('sql.suggest capability', () => {
  it('is advertised only when the parser has both functions', async () => {
    const { runtime } = await setup();
    expect(await runtime.invoke('system.info')).toMatchObject({ capabilities: expect.arrayContaining(['sql.suggest']) });
    const older = { ...fakeEngine().parser, suggest: undefined };
    const old = await setup({ parser: older });
    expect((await old.runtime.invoke('system.info') as { capabilities: string[] }).capabilities).toEqual(['filter.in', 'result.columnProfile', 'result.boundedPages']);
    await expect(old.suggest('tables')).rejects.toThrow('unsupported');
    expect(await old.runtime.invoke('metadata.invalidate', { connectionId: 'pg' })).toEqual({ invalidated: true });
    expect(await old.runtime.invoke('sql.complete', { connectionId: 'pg', sql: 'select ' })).toEqual({ items: [] });
    expect(await old.runtime.invoke('query.start', { connectionId: 'pg', sql: 'select 1' })).toMatchObject({ status: 'running' });
    await old.runtime.invoke('connections.disconnect', { connectionId: 'pg' });
  });

  it('is refused in agent mode', async () => {
    const { runtime, driver, dataDir } = await setup({ runtime: { mode: 'agent' } });
    await writeFile(path.join(dataDir, 'connections.json'), JSON.stringify([profileFor()]));
    expect((await runtime.invoke('system.info') as { capabilities: string[] }).capabilities).not.toContain('sql.suggest');
    await expect(runtime.invoke('sql.suggest', { connectionId: 'pg', sql: '', offset: 0 })).rejects.toThrow('human session');
    await expect(runtime.invoke('metadata.invalidate', { connectionId: 'pg' })).rejects.toThrow('human session');
    expect(driver.connect).not.toHaveBeenCalled();
  });

  it('rejects invalid parameters and unknown connections', async () => {
    const { runtime, suggest } = await setup();
    const call = (params: object) => runtime.invoke('sql.suggest', { connectionId: 'pg', sql: 'abc', offset: 0, ...params });
    for (const bad of [{ sql: 1 }, { sql: 'x'.repeat(1_000_001) }, { offset: 4 }, { offset: -1 }, { offset: undefined }, { limit: 0 }, { limit: 201 }, { waitMs: 2001 }, { explicit: 'yes' }]) {
      await expect(call(bad)).rejects.toThrow();
    }
    await expect(suggest('tables', {}, 'missing')).rejects.toThrow('not found');
  });
});

describe('sql.suggest loading', () => {
  it('answers at once from the cache and loads what is missing in the background', async () => {
    const { suggest, labels, driver, engine } = await setup();
    const gate = deferred<TableInfo[]>();
    driver.getTables.mockReturnValueOnce(gate.promise);
    expect(await suggest('tables', { limit: 7, explicit: true })).toEqual({ replaceStart: 6, replaceEnd: 6, context: 'relation', items: [], truncated: false, pending: true });
    expect(engine.requests[0]).toEqual({ sql: 'tables', offset: 6, dialect: 'postgres', defaultCatalog: 'db', defaultSchema: 'app', explicit: true, limit: 7 });
    gate.resolve([table('orders')]);
    await settle();
    expect(await labels('tables')).toEqual(['orders']);
    expect((await suggest('tables')).pending).toBe(false);
    expect(driver.getTables).toHaveBeenCalledTimes(1);
  });

  it('loads once however many requests arrive during a slow load', async () => {
    const { suggest, driver, engine } = await setup();
    const gate = deferred<TableInfo[]>();
    driver.getTables.mockReturnValue(gate.promise);
    const answers = await Promise.all(Array.from({ length: 1000 }, (_, i) => suggest(`tables ${'x'.repeat(i % 7)}`)));
    expect(answers.every(answer => answer.pending)).toBe(true);
    expect(engine.requests).toHaveLength(1000);
    expect(driver.getTables).toHaveBeenCalledTimes(1);
    expect(driver.connect).toHaveBeenCalledTimes(1);
    gate.resolve([]);
    await settle();
    // Applied as empty: known, so nothing is loaded again.
    expect((await suggest('tables')).pending).toBe(false);
    expect(driver.getTables).toHaveBeenCalledTimes(1);
  });

  it('never loads anything the engine did not report missing', async () => {
    const { suggest, driver } = await setup();
    await suggest('tables');
    await settle();
    await suggest('tables');
    await settle();
    expect(driver.getTables).toHaveBeenCalledTimes(1);
    expect(driver.getColumns).not.toHaveBeenCalled();
    expect(driver.getSchemaColumns).not.toHaveBeenCalled();
    expect(driver.getSchemas).not.toHaveBeenCalled();
    expect(driver.getCatalogs).not.toHaveBeenCalled();
  });

  it('does not load for a request with nothing missing', async () => {
    const { suggest, driver } = await setup({ connect: false });
    expect((await suggest('-- tables')).pending).toBe(false);
    await settle();
    expect(driver.connect).not.toHaveBeenCalled();
  });

  it('runs two loads at once, newest needs first, and drops queued loads nobody needs', async () => {
    const { suggest, driver } = await setup();
    const gates: ReturnType<typeof deferred<ColumnInfo[]>>[] = [];
    driver.getColumns.mockImplementation(() => { const gate = deferred<ColumnInfo[]>(); gates.push(gate); return gate.promise; });
    const loaded = () => driver.getColumns.mock.calls.map(call => call[3]);
    await suggest('columns:a columns:b columns:c columns:d');
    await settle();
    expect(loaded()).toEqual(['a', 'b']);
    await suggest('columns:e columns:d');
    gates[0]!.resolve([]); await settle();
    gates[1]!.resolve([]); await settle();
    expect(loaded()).toEqual(['a', 'b', 'e', 'd']);
    gates[2]!.resolve([]); gates[3]!.resolve([]); await settle();
    expect(loaded()).not.toContain('c');
  });

  it('keeps queued loads that a waiting request needs, behind the newest ones', async () => {
    const { suggest, driver } = await setup();
    const gates: ReturnType<typeof deferred<ColumnInfo[]>>[] = [];
    driver.getColumns.mockImplementation(() => { const gate = deferred<ColumnInfo[]>(); gates.push(gate); return gate.promise; });
    await suggest('columns:a columns:b');
    const waiter = watch(suggest('columns:c', { waitMs: 2000 }));
    await settle();
    await suggest('columns:d');
    for (let i = 0; i < 4; i++) { gates[i]!.resolve([column(`c${i}`)]); await settle(); }
    expect(driver.getColumns.mock.calls.map(call => call[3])).toEqual(['a', 'b', 'd', 'c']);
    expect(waiter.value).toMatchObject({ items: [{ label: 'c3' }], pending: false });
  });

  it('keeps two connections apart', async () => {
    const { labels, suggest, open, driver, runtime } = await setup();
    await open('second');
    const gate = deferred<TableInfo[]>();
    driver.getTables.mockReturnValueOnce(gate.promise);
    await suggest('tables');
    driver.getTables.mockResolvedValueOnce([table('second_only')]);
    await suggest('tables', {}, 'second');
    await settle();
    gate.resolve([table('first_only')]);
    await settle();
    expect(await labels('tables')).toEqual(['first_only']);
    expect(await labels('tables', 'second')).toEqual(['second_only']);
    await runtime.invoke('metadata.invalidate', { connectionId: 'pg' });
    expect(await labels('tables', 'second')).toEqual(['second_only']);
  });

  it('loads catalogs, schemas and columns through their own scopes', async () => {
    const { suggest, labels } = await setup({ driver: 'mssql' });
    await suggest('catalogs schemas columns:orders');
    await settle();
    await suggest('catalogs schemas columns:orders');
    await settle();
    expect(await labels('catalogs schemas columns:orders')).toEqual(['db', 'other', 'app', 'orders_id']);
  });

  it.each(['postgres', 'vertica'] as const)('knows the one %s database without a load that could end a wait early', async id => {
    const { suggest, driver } = await setup({ driver: id });
    const gate = deferred<TableInfo[]>();
    driver.getTables.mockReturnValueOnce(gate.promise);
    const answer = watch(suggest('catalogs tables', { waitMs: 2000 }));
    await tick(100);
    expect(answer.done).toBe(false);
    gate.resolve([table('orders')]);
    await settle();
    expect(answer.value).toMatchObject({ items: [{ label: 'db' }, { label: 'orders' }], pending: false });
    expect(driver.getCatalogs).not.toHaveBeenCalled();
  });

  it('tells MySQL schemas from the database list without a query', async () => {
    const { suggest, engine, driver } = await setup({ driver: 'mysql' });
    await suggest('catalogs');
    await settle();
    expect(engine.applied.at(-1)!.ops).toEqual([{ op: 'catalogs', names: ['db', 'other'] },
      { op: 'schemas', catalog: 'db', names: ['db'] }, { op: 'schemas', catalog: 'other', names: ['other'] }]);
    expect((await suggest('schemas@other.other')).pending).toBe(false);
    expect(driver.getSchemas).not.toHaveBeenCalled();
  });

  it('marks the answer truncated when a table list hit the metadata row limit', async () => {
    const { suggest, driver } = await setup();
    driver.getTables.mockResolvedValueOnce(Array.from({ length: 10_000 }, (_, i) => table(`t${i}`)));
    await suggest('tables');
    await settle();
    expect((await suggest('tables')).truncated).toBe(true);
    // A cut list elsewhere does not taint an answer that cannot be using it.
    driver.getTables.mockResolvedValueOnce(Array.from({ length: 10_000 }, (_, i) => table(`t${i}`)));
    await suggest('tables@db.big');
    await settle();
    expect((await suggest('tables@db.big')).truncated).toBe(true);
    await suggest('tables@db.small');
    await settle();
    expect((await suggest('columns:x')).truncated).toBe(true); // the default schema's cut list
  });
});

describe('sql.suggest waitMs', () => {
  it('answers as soon as a load this request needs finishes', async () => {
    const { suggest, driver } = await setup();
    const gate = deferred<TableInfo[]>();
    driver.getTables.mockReturnValueOnce(gate.promise);
    const answer = watch(suggest('tables', { waitMs: 2000 }));
    await tick(100);
    expect(answer.done).toBe(false);
    gate.resolve([table('orders')]);
    await settle();
    expect(answer.value).toMatchObject({ items: [{ label: 'orders' }], pending: false });
  });

  it('answers after the failure of the load, without an error', async () => {
    const { suggest, driver } = await setup();
    const gate = deferred<TableInfo[]>();
    driver.getTables.mockReturnValueOnce(gate.promise);
    const answer = watch(suggest('tables', { waitMs: 2000 }));
    await tick(100);
    gate.reject(new Error('permission denied'));
    await settle();
    expect(answer.value).toMatchObject({ items: [], pending: false });
  });

  it('answers when waitMs passes, still pending, and ignores unrelated loads', async () => {
    const { suggest, driver } = await setup();
    const slow = deferred<TableInfo[]>(); const other = deferred<ColumnInfo[]>();
    driver.getTables.mockReturnValueOnce(slow.promise);
    driver.getColumns.mockReturnValueOnce(other.promise);
    await suggest('columns:x');
    const answer = watch(suggest('tables', { waitMs: 500 }));
    await tick(1);
    other.resolve([]);
    await tick(498);
    expect(answer.done).toBe(false);
    await tick(1);
    expect(answer.value).toMatchObject({ items: [], pending: true });
    slow.resolve([]);
  });

  it('connects, then loads the resolved schema, within one wait', async () => {
    const { suggest, driver, engine } = await setup({ connect: false });
    const answer = await suggest('tables', { waitMs: 1000 });
    expect(answer).toMatchObject({ items: [{ label: 'app_orders' }], pending: false });
    expect(engine.requests[0]!.defaultSchema).toBe('public');
    expect(driver.getTables.mock.calls.map(call => call[2])).toEqual(['app']);
  });

  it('holds only a few requests so that other requests keep being read', async () => {
    const { suggest, driver } = await setup();
    driver.getTables.mockReturnValue(deferred<TableInfo[]>().promise);
    const answers = Array.from({ length: 10 }, () => watch(suggest('tables', { waitMs: 2000 })));
    await settle();
    expect(answers.map(answer => answer.done)).toEqual([true, true, false, false, false, false, false, false, false, false]);
    await tick(2000);
    expect(answers.every(answer => answer.done)).toBe(true);
  });
});

describe('sql.suggest freshness and failures', () => {
  it('serves stale names while a single reload runs, only for scopes the SQL uses', async () => {
    const { suggest, labels, driver } = await setup();
    await suggest('columns:orders columns:users');
    await settle();
    await tick(5 * 60_000 - 1);
    expect((await suggest('columns:orders')).pending).toBe(false);
    await tick(1);
    const gate = deferred<ColumnInfo[]>();
    driver.getColumns.mockReturnValueOnce(gate.promise);
    expect(await suggest('columns:orders')).toMatchObject({ items: [{ label: 'orders_id' }], pending: true });
    expect(await suggest('columns:orders')).toMatchObject({ items: [{ label: 'orders_id' }], pending: true });
    expect(driver.getColumns).toHaveBeenCalledTimes(3);
    gate.resolve([column('new')]);
    await settle();
    expect(await labels('columns:orders')).toEqual(['new']);
    expect(driver.getColumns).toHaveBeenCalledTimes(3); // `users` is stale too but not in the SQL
  });

  it('backs a failing scope off from 5 seconds, doubling to 5 minutes, until invalidated', async () => {
    const { suggest, driver, runtime } = await setup();
    driver.getTables.mockRejectedValue(new Error('denied'));
    const attempt = async () => { const answer = await suggest('tables'); await settle(); return answer; };
    await attempt();
    let calls = 1;
    for (const delay of [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]) {
      await tick(delay - 1);
      expect((await attempt()).pending).toBe(false);
      expect(driver.getTables).toHaveBeenCalledTimes(calls);
      await tick(1);
      await attempt();
      expect(driver.getTables).toHaveBeenCalledTimes(++calls);
    }
    // Other scopes are not affected.
    await suggest('columns:a'); await settle();
    expect(driver.getColumns).toHaveBeenCalledTimes(1);
    await runtime.invoke('metadata.invalidate', { connectionId: 'pg' });
    await attempt();
    expect(driver.getTables).toHaveBeenCalledTimes(++calls);
  });

  it('keeps serving cached names when a reload fails', async () => {
    const { suggest, driver } = await setup();
    await suggest('tables'); await settle();
    await tick(5 * 60_000);
    driver.getTables.mockRejectedValueOnce(new Error('gone'));
    await suggest('tables'); await settle();
    expect(await suggest('tables')).toMatchObject({ items: [{ label: 'app_orders' }], pending: false });
    expect(driver.getTables).toHaveBeenCalledTimes(2);
  });

  it('tries an unreachable database once, not once per scope', async () => {
    const { suggest, driver } = await setup({ connect: false });
    driver.connect.mockRejectedValue(new Error('ECONNREFUSED'));
    expect((await suggest('tables', { waitMs: 2000 })).pending).toBe(false);
    for (const sql of ['columns:a', 'columns:b', 'catalogs', 'tables']) expect((await suggest(sql)).pending).toBe(false);
    await settle();
    expect(driver.connect).toHaveBeenCalledTimes(1);
    await tick(5_000);
    await suggest('tables'); await settle();
    expect(driver.connect).toHaveBeenCalledTimes(2);
  });

  it('gives up waiting on a silent connection without freeing its slots, and applies a late reply', async () => {
    const { suggest, labels, driver, runtime } = await setup();
    const gates: ReturnType<typeof deferred<ColumnInfo[]>>[] = [];
    driver.getColumns.mockImplementation(() => { const gate = deferred<ColumnInfo[]>(); gates.push(gate); return gate.promise; });
    await suggest('columns:a columns:b');
    await tick(30_000);
    expect((await suggest('columns:a columns:b')).pending).toBe(false);
    expect((await suggest('columns:c', { waitMs: 2000 })).pending).toBe(false);
    expect(driver.getColumns).toHaveBeenCalledTimes(2);
    gates[0]!.resolve([column('late')]);
    await settle();
    expect(await labels('columns:a')).toEqual(['late']);
    // Refresh is the way out: it frees the slots of loads that never answered.
    await runtime.invoke('metadata.invalidate', { connectionId: 'pg' });
    await suggest('columns:c columns:d');
    await settle();
    expect(driver.getColumns).toHaveBeenCalledTimes(4);
  });

  it('uses a shorter load deadline when the connection timeout is shorter', async () => {
    const { suggest, driver } = await setup({ settings: { timeoutSeconds: 3 } });
    driver.getTables.mockReturnValueOnce(deferred<TableInfo[]>().promise);
    await suggest('tables');
    await tick(3_000);
    expect((await suggest('tables')).pending).toBe(false);
  });
});

describe('sql.suggest and connection changes', () => {
  it('discards the reply of a load that was running during invalidation', async () => {
    const { suggest, labels, driver, runtime, engine } = await setup();
    const old = deferred<TableInfo[]>();
    driver.getTables.mockReturnValueOnce(old.promise);
    const waiter = watch(suggest('tables', { waitMs: 2000 }));
    await settle();
    driver.getTables.mockResolvedValueOnce([table('new')]);
    expect(await runtime.invoke('metadata.invalidate', { connectionId: 'pg' })).toEqual({ invalidated: true });
    await settle();
    expect(waiter.done).toBe(true);
    old.resolve([table('old')]);
    await settle();
    expect(await labels('tables')).toEqual(['new']);
    expect(engine.applied.flatMap(call => call.ops).flatMap(op => op.items ?? [])).not.toContainEqual(expect.objectContaining({ name: 'old' }));
  });

  it.each(['connections.disconnect', 'connections.session', 'connections.save', 'connections.remove'])('drops the cache on %s and ignores the late reply', async method => {
    const { suggest, driver, runtime, engine } = await setup({ runtime: { secrets: { get: vi.fn(), set: vi.fn(), delete: vi.fn() } } });
    await suggest('tables'); await settle();
    const late = deferred<ColumnInfo[]>();
    driver.getColumns.mockReturnValueOnce(late.promise);
    const waiter = watch(suggest('columns:a', { waitMs: 2000 }));
    await settle();
    await runtime.invoke(method, { connectionId: 'pg', profile: profileFor() });
    await settle();
    expect(waiter.value).toMatchObject({ pending: false });
    expect(engine.applied.at(-1)!.ops).toEqual([{ op: 'reset' }]);
    const before = engine.applied.length;
    late.resolve([column('late')]);
    await settle();
    expect(engine.applied).toHaveLength(before);
    expect(driver.disconnect).toHaveBeenCalledTimes(1);
    expect(driver.connect).toHaveBeenCalledTimes(1);
  });

  it('does not reconnect for a load that was still reading its credential at disconnect', async () => {
    const credential = deferred<string>();
    const get = vi.fn(() => credential.promise);
    const { suggest, driver, runtime } = await setup({ connect: false, runtime: { secrets: { get, set: vi.fn(), delete: vi.fn() } } });
    await runtime.invoke('connections.session', { profile: { ...profileFor(), secretRef: { kind: 'env', name: 'X' } } });
    await suggest('tables');
    await runtime.invoke('connections.disconnect', { connectionId: 'pg' }).catch(() => undefined);
    credential.resolve('secret');
    await settle();
    expect(driver.connect).not.toHaveBeenCalled();
  });

  it('closes a connection without waiting long for a load stuck on it', async () => {
    const { suggest, driver, runtime, open } = await setup();
    driver.getTables.mockReturnValueOnce(deferred<TableInfo[]>().promise);
    driver.disconnect.mockReturnValueOnce(deferred<void>().promise);
    await suggest('tables');
    await settle();
    const closed = watch(runtime.invoke('connections.disconnect', { connectionId: 'pg' }));
    await settle();
    // While closing, requests answer but start nothing.
    expect((await suggest('columns:a')).pending).toBe(false);
    expect(closed.done).toBe(false);
    await tick(1_000);
    expect(closed.value).toEqual({ disconnected: true });
    expect(driver.getColumns).not.toHaveBeenCalled();
    // The closed connection is forgotten: the next use opens a new one.
    await open();
    expect(driver.connect).toHaveBeenCalledTimes(2);
  });

  it('does not let a late close take down a newer connection', async () => {
    const { suggest, driver, runtime } = await setup({ connect: false });
    const slow = deferred<Awaited<ReturnType<typeof driver.connect>>>();
    driver.connect.mockReturnValueOnce(slow.promise);
    await suggest('tables');
    await settle();
    const closed = watch(runtime.invoke('connections.disconnect', { connectionId: 'pg' }));
    await tick(1_000);
    expect(closed.done).toBe(true);
    await runtime.invoke('connections.session', { profile: profileFor() });
    await runtime.invoke('connections.connect', { connectionId: 'pg' });
    slow.resolve({ id: 'pg', driver: 'postgres', config: {} as ConnectionConfig, connectedAt: '' });
    await settle();
    expect(driver.disconnect).not.toHaveBeenCalled();
    expect(driver.getTables).not.toHaveBeenCalled();
  });

  it('waits for the driver to close as before when nothing is loading', async () => {
    const { driver, runtime } = await setup();
    const gate = deferred<void>();
    driver.disconnect.mockReturnValueOnce(gate.promise);
    const closed = watch(runtime.invoke('connections.disconnect', { connectionId: 'pg' }));
    await tick(5_000);
    expect(closed.done).toBe(false);
    gate.resolve();
    await settle();
    expect(closed.done).toBe(true);
  });

  it('does not let a stuck load delay a query that reconnects with new settings', async () => {
    const { suggest, driver, runtime, dataDir, labels } = await setup({ connect: false });
    const save = (database: string) => writeFile(path.join(dataDir, 'connections.json'), JSON.stringify([profileFor('file', { database })]));
    await save('one');
    await runtime.invoke('connections.connect', { connectionId: 'file' });
    driver.getTables.mockReturnValueOnce(deferred<TableInfo[]>().promise);
    driver.disconnect.mockReturnValueOnce(deferred<void>().promise);
    await suggest('tables', {}, 'file');
    await settle();
    await save('two'); // edited by another process
    const connected = watch(runtime.invoke('connections.connect', { connectionId: 'file' }));
    await vi.waitFor(() => expect(driver.disconnect).toHaveBeenCalled());
    await tick(1_000);
    expect(connected.value).toEqual({ connected: true });
    // The next request sees new settings and starts from an empty cache.
    expect(await labels('tables', 'file')).toEqual([]);
  });

  it('never returns a third profile to a caller waiting for the old connection to close', async () => {
    const { driver, runtime, dataDir } = await setup({ connect: false });
    const save = (database: string) => writeFile(path.join(dataDir, 'connections.json'), JSON.stringify([profileFor('file', { database })]));
    const connect = () => runtime.invoke('connections.connect', { connectionId: 'file' });
    await save('one');
    await connect();
    const closing = deferred<void>();
    driver.disconnect.mockReturnValueOnce(closing.promise);
    await save('two');
    const pending = connect();
    await vi.waitFor(() => expect(driver.disconnect).toHaveBeenCalledTimes(1));
    await save('three');
    await connect();
    closing.resolve();
    await expect(pending).rejects.toThrow('Could not connect to the database');
    expect(driver.connect).toHaveBeenCalledTimes(2);
  });

  it('does not reissue an old metadata request against a replacement profile', async () => {
    const { suggest, driver, runtime, dataDir } = await setup({ connect: false });
    const save = (database: string) => writeFile(path.join(dataDir, 'connections.json'), JSON.stringify([profileFor('file', { database })]));
    await save('one');
    await runtime.invoke('connections.connect', { connectionId: 'file' });
    driver.getTables.mockReturnValueOnce(deferred<TableInfo[]>().promise);
    const old = watch(suggest('tables', { waitMs: 2000 }, 'file'));
    await vi.waitFor(() => expect(driver.getTables).toHaveBeenCalledTimes(1));
    await save('two');
    await suggest('--', {}, 'file');
    await settle();
    expect(old.value).toMatchObject({ pending: false, items: [] });
    expect(driver.getTables).toHaveBeenCalledTimes(1);
    expect(driver.connect).toHaveBeenCalledTimes(1);
  });

  it('replaces the cache when another process edits the connection', async () => {
    const { suggest, labels, runtime, dataDir } = await setup();
    const save = (database: string) => writeFile(path.join(dataDir, 'connections.json'), JSON.stringify([profileFor('file', { database })]));
    await save('one');
    await suggest('tables', { waitMs: 2000 }, 'file');
    expect(await labels('tables', 'file')).toEqual(['app_orders']);
    await save('two');
    expect((await suggest('tables', {}, 'file')).items).toEqual([]);
    await runtime.invoke('connections.disconnect', { connectionId: 'file' });
  });

  it('releases waiting requests and starts nothing once shutting down', async () => {
    const { suggest, driver, runtime } = await setup();
    driver.getTables.mockReturnValue(deferred<TableInfo[]>().promise);
    driver.disconnect.mockReturnValue(deferred<void>().promise);
    const waiter = watch(suggest('tables tables@db.a tables@db.b', { waitMs: 2000 }));
    await settle();
    const disposed = watch(runtime.dispose());
    await settle();
    expect(waiter.value).toMatchObject({ pending: false });
    await tick(5_000);
    expect(disposed.done).toBe(true);
    expect(driver.getTables).toHaveBeenCalledTimes(2);
  });
});

describe('sql.suggest pool use', () => {
  it.each([[1, 0, 1], [2, 0, 1], [3, 0, 2], [3, 1, 1], [undefined, 4, 2], [2, 1, 0], [1, 1, 0]])(
    'with pool size %s and %s running queries loads %s at once', async (maxPoolSize, queries, expected) => {
      const { suggest, driver, runtime } = await setup({ settings: maxPoolSize ? { maxPoolSize } : {} });
      const gate = deferred<void>();
      driver.stream.mockImplementation(async function* () { await gate.promise; yield { columns: [], rows: [], pageNumber: 0, isLast: true }; });
      for (let i = 0; i < queries; i++) await runtime.invoke('query.start', { connectionId: 'pg', sql: 'select 1' });
      driver.getColumns.mockReturnValue(deferred<ColumnInfo[]>().promise);
      const answer = await suggest('columns:a columns:b columns:c');
      await settle();
      expect(driver.getColumns).toHaveBeenCalledTimes(expected);
      expect(answer.pending).toBe(expected > 0);
      gate.resolve();
      await settle();
      // Held back loads continue when a query ends.
      if (expected === 0) expect(driver.getColumns).toHaveBeenCalledTimes(1);
    });
});

describe('sql.suggest defaults', () => {
  const cases: [DriverId, Record<string, unknown>, boolean, string | undefined, string | undefined][] = [
    ['postgres', {}, false, undefined, 'public'],
    ['postgres', { database: 'set', schema: 's' }, false, 'set', 's'],
    ['postgres', { database: 'set' }, true, 'db', 'app'],
    ['vertica', {}, false, undefined, 'public'],
    ['vertica', {}, true, 'db', 'app'],
    ['mssql', {}, false, undefined, 'dbo'],
    ['mssql', {}, true, 'db', 'app'],
    ['mysql', { database: 'shop', schema: 'ignored' }, false, 'shop', 'shop'],
    ['mysql', {}, true, 'db', 'db'],
    ['mysql', {}, false, undefined, undefined],
    ['trino', { catalog: 'hive', schema: 'web' }, true, 'hive', 'web'],
    ['trino', {}, true, undefined, undefined],
  ];
  it.each(cases)('%s %j connected=%s', async (driver, settings, connect, catalog, schema) => {
    const { suggest, engine } = await setup({ driver, settings, connect });
    await suggest('x');
    expect(engine.requests[0]!.dialect).toBe(driver);
    expect([engine.requests[0]!.defaultCatalog, engine.requests[0]!.defaultSchema]).toEqual([catalog, schema]);
  });
});
