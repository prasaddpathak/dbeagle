import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAX_FETCH_ROWS, TARGET_BATCH_BYTES, nextFetchSize, rowBytes } from '../src/drivers/postgres/batches';
import { DriverRegistry } from '../src/drivers/registry';
import type { NativeBinding } from '../src/native/types';

/** A portal holding `source` rows: each read returns up to the rows asked for and records the request. */
let source: (index: number) => unknown[] = (index) => [index];
let sourceRows = 0;
let requests: number[] = [];
let stallFromRequest = Number.POSITIVE_INFINITY;
let cancels = 0;
let destroyed = 0;

class FakeCursor extends EventEmitter {
  private sent = 0;

  read(size: number, callback: (error: Error | undefined, rows: unknown[][], result: unknown) => void): void {
    requests.push(size);
    if (requests.length >= stallFromRequest) return;
    const result = { fields: [{ name: 'n', dataTypeID: 23 }] };
    const rows: unknown[][] = [];
    while (rows.length < size && this.sent < sourceRows) {
      const row = source(this.sent++);
      rows.push(row);
      this.emit('row', row, result);
      if (destroyed > 0) return;
    }
    callback(undefined, rows, result);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  pause(): void {}
  resume(): void {}
}

class FakeClient extends EventEmitter {
  readonly processID = 5;
  readonly connection = { stream: { destroy: () => { destroyed += 1; } } };
  query(query: unknown): unknown {
    if (query instanceof FakeCursor) return query;
    const text = typeof query === 'string' ? query : (query as { text: string }).text;
    return Promise.resolve({ rows: text.includes('current_database') ? [{ database_name: 'bench', schema_name: 'public' }] : [] });
  }
  release(): void {}
}

vi.mock('pg', () => ({
  Pool: class extends EventEmitter {
    connect() { return Promise.resolve(new FakeClient()); }
    end() { return Promise.resolve(); }
  },
  Client: class extends EventEmitter {
    connect() { return Promise.resolve(); }
    query() { cancels += 1; return Promise.resolve({ rows: [] }); }
    end() { return Promise.resolve(); }
  },
  DatabaseError: class extends Error {},
  types: { builtins: { INT4: 23 } },
}));
vi.mock('../src/drivers/postgres/cursor', () => ({ PostgresCursor: FakeCursor }));

const settings = { host: 'h', port: 5432, database: 'bench', user: 'u', ssl: false, timeoutSeconds: 0 };

function reset(rows: number, row: (index: number) => unknown[] = (index) => [index]) {
  sourceRows = rows;
  source = row;
  requests = [];
  stallFromRequest = Number.POSITIVE_INFINITY;
  cancels = 0;
  destroyed = 0;
}

async function open() {
  const { PostgresDriver } = await import('../src/drivers/postgresDriver');
  const driver = new PostgresDriver();
  const connection = await driver.connect({ id: 'pg', name: 'pg', driver: 'postgres', settings });
  return { driver, connection };
}

async function pages(pageSize: number, extra: { maxRows?: number; maxBytes?: number; timeoutSeconds?: number } = {}) {
  const { driver, connection } = await open();
  const result: { rows: readonly (readonly unknown[])[]; isLast: boolean; pageNumber: number; requestsBefore: number }[] = [];
  for await (const page of driver.stream(connection, { kind: 'stream', sql: 'SELECT n', pageSize, ...extra })) {
    result.push({ rows: page.rows, isLast: page.isLast, pageNumber: page.pageNumber, requestsBefore: requests.length });
  }
  return result;
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('fetch sizing', () => {
  const batch = (rows: number, perRow: number, largest = perRow) => ({ rows, bytes: rows * perRow, largestRowBytes: largest });

  it('grows by a bounded factor up to the row cap', () => {
    expect(nextFetchSize(101, batch(101, 20))).toBe(404);
    expect(nextFetchSize(6_464, batch(6_464, 20))).toBe(MAX_FETCH_ROWS);
  });

  it('shrinks at once to about 4 MiB of rows', () => {
    expect(nextFetchSize(10_000, batch(10_000, 100 * 1024))).toBe(Math.floor(TARGET_BATCH_BYTES / (100 * 1024)));
    expect(nextFetchSize(100, batch(100, 8 * TARGET_BATCH_BYTES))).toBe(1);
  });

  it('is held back by the largest row, not only the average', () => {
    const size = nextFetchSize(10_000, batch(10_000, 20, 1024 * 1024));
    expect(size).toBe(Math.floor(TARGET_BATCH_BYTES / (128 * 1024)));
  });

  it('bounds recursion while sizing deeply nested PostgreSQL JSON', () => {
    let nested: unknown = 1;
    for (let i = 0; i < 20_000; i++) nested = [nested];
    expect(rowBytes([nested])).toBeGreaterThan(0);
  });

  it('never estimates a row above the size the runtime counts', () => {
    const rows = [[1, -2.5, 'a"\\\n', 'é€𝄞', null, true, new Date(0), Buffer.from([0, 255]), { a: [1, { b: 'c' }] }, ['x'], 12n]];
    for (const row of rows) {
      const json = JSON.stringify(row, (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));
      expect(rowBytes(row)).toBeLessThanOrEqual(Buffer.byteLength(json));
    }
  });
});

describe('PostgreSQL adaptive fetch', () => {
  it.each([0, 1, 99, 100, 101, 200, 201, 12_345])('keeps the page boundaries and order for %i rows', async (count) => {
    reset(count);
    const result = await pages(100);
    const expected = Math.max(1, Math.ceil(count / 100));
    expect(result).toHaveLength(expected);
    expect(result.map((page) => page.pageNumber)).toEqual([...Array(expected).keys()]);
    expect(result.map((page) => page.isLast)).toEqual([...Array(expected).keys()].map((n) => n === expected - 1));
    expect(result.flatMap((page) => page.rows.map((row) => row[0]))).toEqual([...Array(count).keys()]);
    expect(result.slice(0, -1).every((page) => page.rows.length === 100)).toBe(true);
  });

  it('asks for one page and one row first, then far larger batches', async () => {
    reset(100_000);
    const result = await pages(100);
    expect(requests.slice(0, 5)).toEqual([101, 404, 1_616, 6_464, MAX_FETCH_ROWS]);
    // The second read is already on its way when the first page is handed over.
    expect(result[0].requestsBefore).toBe(2);
    expect(requests.length).toBeLessThan(20);
  });

  it('clamps the first read to the row cap', async () => {
    reset(25_000);
    await pages(10_000);
    expect(Math.max(...requests)).toBe(MAX_FETCH_ROWS);
    expect(requests[0]).toBe(MAX_FETCH_ROWS);
  });

  it('never reads further than one row past maxRows', async () => {
    reset(100_000);
    await pages(100, { maxRows: 1_000 });
    let total = 0;
    for (const size of requests) total += size;
    expect(requests.slice(0, 3)).toEqual([101, 404, 496]);
    expect(total).toBe(1_001);
  });

  it('shrinks the reads when rows turn wide', async () => {
    const wide = 'x'.repeat(100 * 1024);
    reset(3_000, (index) => [index < 1_000 ? index : wide]);
    await pages(100);
    const afterWide = requests.slice(requests.findIndex((size) => size > 1_000) + 1);
    // The read that straddles the change is sized from its average; every later one from wide rows alone.
    expect(Math.max(...afterWide)).toBeLessThan(100);
    const settled = Math.floor(TARGET_BATCH_BYTES / rowBytes([wide]));
    expect(afterWide.slice(1, -1).every((size) => size <= settled)).toBe(true);
  });

  it('stops a read whose rows alone exceed what can be kept', async () => {
    reset(100_000, (index) => [index, 'x'.repeat(1_000)]);
    const { driver, connection } = await open();
    const seen: unknown[] = [];
    await expect((async () => {
      for await (const page of driver.stream(connection, { kind: 'stream', sql: 'SELECT n', pageSize: 100, maxBytes: 150_000 })) {
        seen.push(...page.rows.map((row) => row[0]));
      }
    })()).rejects.toThrow('Result size limit reached');
    expect(destroyed).toBe(1);
    expect(seen.length).toBeGreaterThan(150);
    expect(seen.length).toBeLessThan(700);
    expect(seen).toEqual([...Array(seen.length).keys()]);
  });

  it('cancels while a large batch is still arriving and ends a silent one after the grace period', async () => {
    vi.useFakeTimers();
    reset(100_000);
    stallFromRequest = 3;
    const { driver, connection } = await open();
    const abort = new AbortController();
    let failure: Error | undefined;
    let received = 0;
    void (async () => {
      for await (const page of driver.stream(connection, { kind: 'stream', sql: 'SELECT n', pageSize: 100, abortSignal: abort.signal })) {
        received += page.rows.length;
      }
    })().catch((error: Error) => { failure = error; });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toEqual([101, 404, 1_616]);
    expect(received).toBe(500);
    abort.abort();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cancels).toBe(1);
    expect(destroyed).toBe(1);
    expect(failure?.message).toBe('The PostgreSQL query was cancelled.');
  });

  it('applies the timeout to a batch that stops arriving', async () => {
    vi.useFakeTimers();
    reset(100_000);
    stallFromRequest = 2;
    const { driver, connection } = await open();
    let failure: Error | undefined;
    void (async () => {
      for await (const page of driver.stream(connection, { kind: 'stream', sql: 'SELECT n', pageSize: 100, timeoutSeconds: 5 })) void page;
    })().catch((error: Error) => { failure = error; });
    await vi.advanceTimersByTimeAsync(7_000);
    expect(failure?.message).toContain('timeout of 5 seconds');
  });

  it('hands over no further buffered pages after a cancel', async () => {
    reset(100_000);
    const { driver, connection } = await open();
    const abort = new AbortController();
    const iterator = driver.stream(connection, { kind: 'stream', sql: 'SELECT n', pageSize: 100, abortSignal: abort.signal })[Symbol.asyncIterator]();
    for (let i = 0; i < 3; i += 1) await iterator.next();
    abort.abort();
    await expect(iterator.next()).rejects.toThrow('cancelled');
  });
});

describe('runtime limits with adaptive fetch', () => {
  async function run(rows: number, params: Record<string, unknown>, options: { mode?: 'agent'; maxResultBytes?: number } = {}) {
    reset(rows);
    const dataDir = await mkdtemp(path.join(tmpdir(), 'dbeagle-fetch-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const stored: unknown[] = [];
    const native: NativeBinding = {
      createResultStore: () => ({
        appendPage: (input: { rows: readonly (readonly unknown[])[] }) => stored.push(...input.rows.map((row) => row[0])),
        rowCount: () => stored.length,
        finalize: () => undefined,
      }) as unknown as ReturnType<NativeBinding['createResultStore']>,
    };
    const { PostgresDriver } = await import('../src/drivers/postgresDriver');
    const { DBeagleRuntime } = await import('../src/runtime/runtime');
    const profile = { id: 'pg', name: 'pg', driver: 'postgres', mcpEnabled: true, settings };
    const human = new DBeagleRuntime({ dataDir, registry: new DriverRegistry([new PostgresDriver()]) });
    await human.invoke('connections.save', { profile });
    const runtime = new DBeagleRuntime({
      dataDir, native, ...options,
      registry: new DriverRegistry([new PostgresDriver()]),
      parser: { check_read_only: () => JSON.stringify({ readOnly: true, statements: [{}] }) } as unknown as NonNullable<ConstructorParameters<typeof DBeagleRuntime>[0]>['parser'],
    });
    cleanups.push(() => runtime.dispose(), () => human.dispose());
    const { queryId } = await runtime.invoke('query.start', { connectionId: 'pg', sql: 'select n', ...params }) as { queryId: string };
    let status = { status: 'running', rowCount: 0, truncated: false, error: undefined as string | undefined };
    while (status.status === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 2));
      status = await runtime.invoke('query.status', { queryId }) as typeof status;
    }
    return { ...status, stored };
  }

  it.each([
    [999, false], [1_000, false], [1_001, true], [5_000, true],
  ])('truncates %i rows at maxRows 1000 exactly as before', async (rows, truncated) => {
    for (const pageSize of [100, 1001]) {
      const result = await run(rows, { pageSize, maxRows: 1_000 });
      expect(result).toMatchObject({ status: 'completed', rowCount: Math.min(rows, 1_000), truncated });
      expect(result.stored).toEqual([...Array(Math.min(rows, 1_000)).keys()]);
    }
  });

  it('keeps the agent row limit', async () => {
    const result = await run(50_000, {}, { mode: 'agent' });
    expect(result).toMatchObject({ rowCount: 100, truncated: true });
    expect(requests).toEqual([101]);
  });

  it('fails at the result quota with the same page granularity', async () => {
    // Each page of 100 small numbers is a few hundred bytes of JSON.
    const result = await run(100_000, { pageSize: 100 }, { maxResultBytes: 10_000 });
    expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('Result size limit reached') });
    expect(result.rowCount % 100).toBe(0);
    expect(result.rowCount).toBeGreaterThan(1_000);
  });
});
