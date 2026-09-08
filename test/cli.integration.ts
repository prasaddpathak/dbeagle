import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'dbeagle-cli-conformance-'));
  await writeFile(path.join(dir, 'connections.json'), JSON.stringify([{ id: 'pg', name: 'Local PostgreSQL', driver: 'postgres', mcpEnabled: false, secretRef: { kind: 'env', name: 'DBEAGLE_TEST_PASSWORD' }, settings: { host: '127.0.0.1', port: 5432, user: 'dbeagle', database: 'dbeagle', ssl: false } }]), { mode: 0o600 });
  return dir;
}
describe('bundled CLI process integration', () => {
  it('streams NDJSON rows before completion and emits final status', async () => {
    const dir = await fixture();
    const child = spawn(process.execPath, [path.resolve('dist/cli.js'), 'query', '--connection', 'pg', '--data-dir', dir, '--sql', 'SELECT n, pg_sleep(0.01) FROM generate_series(1,100) AS n', '--format', 'ndjson', '--page-size', '10'], { env: { ...process.env, DBEAGLE_TEST_PASSWORD: 'dbeagle' } });
    let stdout = ''; let stderr = ''; let firstRowAt = 0;
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); if (!firstRowAt && stdout.includes('"type":"row"')) firstRowAt = Date.now(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    try {
      const code = await new Promise<number | null>((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
      const finishedAt = Date.now();
      expect(code, stderr).toBe(0);
      const events = stdout.trim().split('\n').map(line => JSON.parse(line));
      expect(events[0]).toMatchObject({ type: 'schema' });
      expect(events.filter(event => event.type === 'row')).toHaveLength(100);
      expect(events.at(-1)).toMatchObject({ type: 'status', status: 'completed', rowCount: 100 });
      expect(firstRowAt).toBeGreaterThan(0);
      expect(finishedAt - firstRowAt).toBeGreaterThan(100);
    } finally { child.kill(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
  it('exits 130 after SIGINT during a running query', async () => {
    const dir = await fixture();
    const child = spawn(process.execPath, [path.resolve('dist/cli.js'), 'query', '--connection', 'pg', '--data-dir', dir, '--sql', 'SELECT pg_sleep(20)', '--format', 'ndjson'], { env: { ...process.env, DBEAGLE_TEST_PASSWORD: 'dbeagle' }, stdio: ['ignore', 'ignore', 'ignore'] });
    const exit = new Promise<number | null>((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
    try {
      await new Promise(resolve => setTimeout(resolve, 500)); child.kill('SIGINT');
      expect(await exit).toBe(130);
    } finally { child.kill(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
});
