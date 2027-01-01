import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DBeagleRuntime } from '../src/runtime/runtime';
import { RuntimeClient } from '../src/runtime/client';
import { RuntimeDatabaseDriver } from '../src/runtime/vscodeDriver';
import type { QueryStatus } from '../src/runtime/contracts';

const scenarios = [
  { driver: 'postgres', port: 5432, user: 'dbeagle', password: 'dbeagle', schema: 'demo' },
  { driver: 'mysql', port: 3306, user: 'dbeagle', password: 'dbeagle', schema: 'dbeagle' },
  { driver: 'mssql', port: 1433, user: 'sa', password: 'DBeagle!Passw0rd', schema: 'demo' },
  { driver: 'vertica', port: 5433, user: 'dbadmin', password: '', schema: 'demo' },
  { driver: 'trino', port: 8080, user: 'dbeagle', password: '', schema: 'demo' },
];
async function finished(runtime: { invoke(method: string, params?: unknown): Promise<unknown> }, queryId: string): Promise<QueryStatus> {
  for (let i = 0; i < 400; i++) {
    const status = await runtime.invoke('query.status', { queryId }) as QueryStatus;
    if (status.status !== 'running') return status;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Query did not finish within 10 seconds.');
}

describe.sequential('shared runtime with all five local databases', () => {
  let dir: string;
  let runtime: DBeagleRuntime;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'dbeagle-conformance-'));
    const secrets = new Map<string, string>();
    runtime = new DBeagleRuntime({ root: process.cwd(), dataDir: dir, secrets: {
      get: async ref => secrets.get(ref.name), set: async (ref, value) => { secrets.set(ref.name, value); }, delete: async ref => { secrets.delete(ref.name); },
    } });
    for (const scenario of scenarios) {
      await runtime.invoke('connections.save', { profile: {
        id: scenario.driver, name: `Conformance ${scenario.driver}`, driver: scenario.driver, mcpEnabled: true,
        settings: { host: '127.0.0.1', port: scenario.port, user: scenario.user, ssl: false, ...(scenario.driver === 'trino' ? { catalog: 'dbeagle' } : { database: 'dbeagle' }), schema: scenario.schema },
      }, ...(scenario.password ? { password: scenario.password } : {}) });
    }
  });
  afterAll(async () => { await runtime?.dispose(); if (dir) await rm(dir, { recursive: true, force: true }); });
  for (const scenario of scenarios) {
    it(`${scenario.driver}: credentials, query, paging, metadata and export`, async () => {
      expect(await runtime.invoke('connections.test', { connectionId: scenario.driver })).toMatchObject({ ok: true });
      const query = await runtime.invoke('query.start', { connectionId: scenario.driver, sql: "SELECT 1 AS n, 'hello' AS label", maxRows: 100 }) as QueryStatus;
      expect(await finished(runtime, query.queryId)).toMatchObject({ status: 'completed', rowCount: 1 });
      const page = await runtime.invoke('result.page', { queryId: query.queryId }) as { rows: unknown[][]; limit: number };
      expect(page.limit).toBe(100); expect(Number(page.rows[0][0])).toBe(1); expect(page.rows[0][1]).toBe('hello');
      const catalogs = await runtime.invoke('metadata.catalogs', { connectionId: scenario.driver }) as { name: string }[];
      expect(catalogs.some(c => c.name === 'dbeagle')).toBe(true);
      const output = path.join(dir, `${scenario.driver}.csv`);
      await runtime.invoke('result.export', { queryId: query.queryId, format: 'csv', path: output });
      expect(await readFile(output, 'utf8')).toContain('hello');
      await runtime.invoke('result.release', { queryId: query.queryId });
    }, 60_000);
  }
  it('supervised process executes and cancels independently of VS Code', async () => {
    const clientDir = await mkdtemp(path.join(tmpdir(), 'dbeagle-client-'));
    const client = new RuntimeClient({ executable: process.execPath, args: [path.resolve('dist/cli.js'), 'serve', '--stdio', '--data-dir', clientDir], env: { ...process.env, DBEAGLE_FIXTURE_PASSWORD: 'dbeagle' } });
    try {
      await client.invoke('connections.save', { profile: {
        id: 'pg', name: 'Local PostgreSQL', driver: 'postgres', mcpEnabled: true,
        secretRef: { kind: 'env', name: 'DBEAGLE_FIXTURE_PASSWORD' }, settings: { host: '127.0.0.1', port: 5432, user: 'dbeagle', database: 'dbeagle', ssl: false },
      } });
      const query = await client.invoke('query.start', { connectionId: 'pg', sql: 'SELECT pg_sleep(10)', timeoutSeconds: 30 }) as QueryStatus;
      await new Promise(resolve => setTimeout(resolve, 150));
      await client.invoke('query.cancel', { queryId: query.queryId });
      expect(await finished(client, query.queryId)).toMatchObject({ status: 'cancelled' });
      await client.invoke('result.release', { queryId: query.queryId });
      const next = await client.invoke('query.start', { connectionId: 'pg', sql: 'SELECT 2 AS n' }) as QueryStatus;
      expect(await finished(client, next.queryId)).toMatchObject({ status: 'completed', rowCount: 1 });
    } finally { await client.dispose(); await rm(clientDir, { recursive: true, force: true }); }
  }, 60_000);
  it('VS Code adapter verifies credentials and transfers wide pages with timing', async () => {
    const clientDir = await mkdtemp(path.join(tmpdir(), 'dbeagle-wide-pages-'));
    const client = new RuntimeClient({ executable: process.execPath, args: [path.resolve('dist/cli.js'), 'serve', '--stdio', '--data-dir', clientDir] });
    const adapter = new RuntimeDatabaseDriver('postgres', client);
    const config = {
      id: 'wide', name: 'Wide result fixture', driver: 'postgres' as const, password: 'dbeagle',
      settings: { host: '127.0.0.1', port: 5432, user: 'dbeagle', database: 'dbeagle', ssl: false, timeoutSeconds: 7200, maxPoolSize: 100 },
    };
    try {
      await expect(adapter.connect({ ...config, id: 'bad-password', password: 'invalid-fixture-password' })).rejects.toThrow('Could not connect');
      const connection = await adapter.connect(config);
      let rows = 0;
      let elapsed: number | undefined;
      for await (const page of adapter.stream(connection, {
        kind: 'stream', sql: "SELECT n, repeat('x', 90000) AS payload FROM generate_series(1,100) AS n", pageSize: 100, timeoutSeconds: 7200,
      })) {
        for (const row of page.rows) {
          expect(row[0]).toBe(++rows);
          expect(row[1]).toBe('x'.repeat(90000));
        }
        elapsed = page.stats?.executionTimeMs ?? elapsed;
      }
      expect(rows).toBe(100);
      expect(elapsed).toBeTypeOf('number');
      await adapter.disconnect(connection);
    } finally { await client.dispose(); await rm(clientDir, { recursive: true, force: true }); }
  }, 30_000);

});
