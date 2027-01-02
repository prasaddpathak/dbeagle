/** Wide and large results through the runtime and its native store, on all five local databases. */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DBeagleRuntime } from '../src/runtime/runtime';
import type { QueryStatus } from '../src/runtime/contracts';
import { MAX_RPC_BYTES } from '../src/runtime/protocol';
import type { NativeBoundedPageResponse, NativeCellText, NativeColumnProfileResponse } from '../src/native/types';

const ROWS = 250;
const MAX_BYTES = 4 << 20;
const letter = (n: number) => String.fromCharCode(97 + (n % 26));
const orders = (schema: string, text: string) => `SELECT order_id AS n, ${text} AS body FROM ${schema}dummy_orders WHERE order_id <= ${ROWS} ORDER BY order_id`;

/** Row n is its letter `size` times, then `|n`. */
const scenarios = [
  { driver: 'postgres', port: 5432, user: 'dbeagle', password: 'dbeagle', schema: 'demo', size: 100_000,
    sql: orders('demo.', "repeat(chr((97 + order_id % 26)::int), 100000) || '|' || order_id") },
  { driver: 'mysql', port: 3306, user: 'dbeagle', password: 'dbeagle', schema: 'dbeagle', size: 100_000,
    sql: orders('dbeagle.', "CONCAT(REPEAT(SUBSTRING('abcdefghijklmnopqrstuvwxyz', order_id % 26 + 1, 1), 100000), '|', order_id)") },
  { driver: 'mssql', port: 1433, user: 'sa', password: 'DBeagle!Passw0rd', schema: 'demo', size: 100_000,
    sql: orders('demo.', "REPLICATE(CAST(CHAR(97 + order_id % 26) AS varchar(max)), 100000) + '|' + CAST(order_id AS varchar(20))") },
  { driver: 'vertica', port: 5433, user: 'dbadmin', password: '', schema: 'demo', size: 60_000,
    sql: orders('demo.', "REPEAT(CHR((97 + order_id % 26)::int), 60000) || '|' || order_id::varchar") },
  { driver: 'trino', port: 8080, user: 'dbeagle', password: '', schema: 'demo', size: 100_000,
    sql: orders('demo.', "array_join(repeat(rpad('', 1000, chr(97 + order_id % 26)), 100), '') || '|' || CAST(order_id AS varchar)") },
];

describe.sequential('wide and large results on the local databases', () => {
  let folder: string;
  let runtime: DBeagleRuntime;
  const invoke = <T>(method: string, params: object) => runtime.invoke(method, params) as Promise<T>;

  beforeAll(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'dbeagle-large-'));
    const secrets = new Map(scenarios.map(({ driver, password }) => [driver, password]));
    runtime = new DBeagleRuntime({
      root: process.cwd(), dataDir: folder,
      // Small enough that every result here goes to disk.
      resultStorage: { memoryBytes: 4 << 20, directory: folder },
      secrets: { get: async (ref) => secrets.get(ref.name), set: async () => undefined, delete: async () => undefined },
    });
    for (const { driver, port, user, password, schema } of scenarios) {
      await invoke('connections.save', { profile: {
        id: driver, name: driver, driver, mcpEnabled: false, ...(password ? { secretRef: { kind: 'keychain', name: driver } } : {}),
        settings: { host: '127.0.0.1', port, user, ssl: false, schema, ...(driver === 'trino' ? { catalog: 'dbeagle' } : { database: 'dbeagle' }) },
      } });
    }
  });
  afterAll(async () => { await runtime?.dispose(); if (folder) await rm(folder, { recursive: true, force: true }); });

  async function run(connectionId: string, sql: string, extra: object = {}): Promise<QueryStatus> {
    const { queryId } = await invoke<QueryStatus>('query.start', { connectionId, sql, ...extra });
    while (true) {
      const status = await invoke<QueryStatus>('query.status', { queryId });
      if (status.status !== 'running') return status;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async function cell(queryId: string, column: number, row: number): Promise<string> {
    let text = '';
    let start: number | undefined = 0;
    while (start !== undefined) {
      const part: NativeCellText = await invoke('result.cell', { queryId, column, row, start });
      text += part.text;
      start = part.next;
    }
    return text;
  }

  /** `limit` rows put together from as many pages as they take, with every value whole. */
  async function rows(queryId: string, offset: number, limit: number, options: object = {}): Promise<unknown[][]> {
    const all: unknown[][] = [];
    while (true) {
      const page: NativeBoundedPageResponse = await invoke('result.page', { queryId, offset: offset + all.length, limit: limit - all.length, maxBytes: MAX_BYTES, options });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(MAX_RPC_BYTES);
      const part = page.rows.map((row) => [...row]);
      for (const cut of page.clipped) {
        const whole = await cell(queryId, cut.column, cut.source);
        expect(Buffer.byteLength(whole)).toBe(cut.bytes);
        expect(whole.startsWith(part[cut.row]![cut.column] as string)).toBe(true);
        part[cut.row]![cut.column] = whole;
      }
      all.push(...part);
      if (!page.more) return all;
      expect(page.rows.length).toBeGreaterThan(0);
    }
  }

  for (const { driver, sql, size } of scenarios) {
    it(`${driver}: pages, sorts, filters and exports rows too wide for one reply`, async () => {
      const expected = Array.from({ length: ROWS }, (_, index) => [index + 1, `${letter(index + 1).repeat(size)}|${index + 1}`] as const);
      const status = await run(driver, sql);
      expect(status).toMatchObject({ status: 'completed', rowCount: ROWS, truncated: false });
      const { queryId } = status;
      expect(await invoke('result.stats', { queryId })).toMatchObject({ rowCount: ROWS, columnCount: 2, finalized: true });
      const same = (actual: unknown[][], wanted: readonly (readonly [number, string])[]) => {
        expect(actual.map((row) => Number(row[0]))).toEqual(wanted.map((row) => row[0]));
        expect(actual.every((row, index) => row[1] === wanted[index]![1])).toBe(true);
      };
      same(await rows(queryId, 0, 100), expected.slice(0, 100));
      same(await rows(queryId, 200, 100), expected.slice(200));
      const sorted = [...expected].sort((left, right) => (left[1] < right[1] ? -1 : 1));
      same(await rows(queryId, 0, 30, { sort: [{ column: 1, direction: 'asc' }] }), sorted.slice(0, 30));

      const profile: NativeColumnProfileResponse = await invoke('result.columnProfile', { queryId, request: { column: 1, limit: 5, clip: true } });
      expect(profile.distinctValues).toBe(ROWS);
      const { source, bytes } = profile.values[0]!;
      expect(bytes).toBeGreaterThan(size);
      same(await rows(queryId, 0, 10, { filters: [{ column: 1, operator: 'in', sameAs: [source], caseSensitive: true }] }), [expected[source!]!]);

      const file = path.join(folder, `${driver}.csv`);
      expect(await invoke('result.export', { queryId, format: 'csv', path: file })).toMatchObject({ rowCount: ROWS });
      const lines = (await readFile(file, 'utf8')).trimEnd().split('\n').slice(1);
      expect(lines.length === ROWS && lines.every((line, index) => line === expected[index]!.join(','))).toBe(true);
      await invoke('result.release', { queryId });
    }, 120_000);
  }

  it('postgres: keeps a result larger than the former 256 MB limit, outside memory and without a file to find', async () => {
    const before = process.memoryUsage().rss;
    // Hex does not compress, so this is its real size.
    const status = await run('postgres', `SELECT i AS n, (SELECT string_agg(md5((i * 10000 + k)::text), '') FROM generate_series(1, 3200) k) AS body FROM generate_series(1, 3000) i`);
    expect(status).toMatchObject({ status: 'completed', rowCount: 3000 });
    const { queryId } = status;
    const stats = await invoke<{ retainedBytes: number; memoryBytes: number; diskBytes: number; storage: string }>('result.stats', { queryId });
    expect(stats.retainedBytes).toBeGreaterThan(300e6);
    expect(stats.storage).toBe('disk');
    expect(stats.memoryBytes).toBeLessThan(20e6);
    expect(before).toBeGreaterThan(0);
    const last = await rows(queryId, 2999, 100);
    expect(last).toHaveLength(1);
    expect(last[0]![1]).toMatch(/^[0-9a-f]{102400}$/);
    expect((await readdir(folder)).filter((name) => name !== 'connections.json' && !name.endsWith('.csv'))).toEqual([]);
    await invoke('result.release', { queryId });
  }, 120_000);

  it('refuses to copy through the client without losing the runtime', async () => {
    for (const [driver, sql] of [
      ['postgres', 'COPY demo.categories TO STDOUT'], ['postgres', 'COPY demo.categories FROM STDIN'],
      ['vertica', 'COPY demo.categories FROM STDIN'], ['mysql', "LOAD DATA LOCAL INFILE '/nowhere.csv' INTO TABLE dbeagle.categories"],
    ] as const) {
      expect(await run(driver, sql, { allowWrites: true, timeoutSeconds: 10 })).toMatchObject({ status: 'failed', error: expect.not.stringContaining('timed out') });
      expect(await run(driver, 'SELECT 42 AS n')).toMatchObject({ status: 'completed', rowCount: 1 });
    }
  }, 60_000);
});
