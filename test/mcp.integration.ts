import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { describe, expect, it } from 'vitest';

describe('official MCP client against bundled CLI over stdio', () => {
  it('discovers tools, enforces opt-in/read-only policy, pages and releases PostgreSQL results', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dbeagle-mcp-conformance-'));
    const profile = { name: 'Local PostgreSQL', driver: 'postgres', secretRef: { kind: 'env', name: 'DBEAGLE_TEST_PASSWORD' }, settings: { host: '127.0.0.1', port: 5432, user: 'dbeagle', database: 'dbeagle', ssl: false } };
    await writeFile(path.join(dir, 'connections.json'), JSON.stringify([{ ...profile, id: 'enabled', mcpEnabled: true }, { ...profile, id: 'disabled', mcpEnabled: false }]), { mode: 0o600 });
    const client = new Client({ name: 'dbeagle-integration', version: '1.0.0' });
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve('dist/cli.js'), 'mcp', 'serve', '--data-dir', dir], env: { ...env, DBEAGLE_TEST_PASSWORD: 'dbeagle' }, stderr: 'pipe' });
    const call = async (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['dbeagle_query', 'dbeagle_result', 'dbeagle_release']));
      const connections = await call('dbeagle_connections');
      expect(connections.structuredContent).toMatchObject({ items: [{ id: 'enabled' }] });
      expect((await call('dbeagle_query', { connectionId: 'disabled', sql: 'SELECT 1' })).isError).toBe(true);
      expect((await call('dbeagle_query', { connectionId: 'enabled', sql: 'DELETE FROM demo.dummy_orders' })).isError).toBe(true);
      expect((await call('dbeagle_query', { connectionId: 'enabled', sql: 'SELECT 1; SELECT 2' })).isError).toBe(true);
      const started = await call('dbeagle_query', { connectionId: 'enabled', sql: 'SELECT n FROM generate_series(1,150) AS n' });
      expect(started.isError).not.toBe(true);
      const queryId = (started.structuredContent as { queryId: string }).queryId;
      let status: Record<string, unknown> = {};
      for (let i = 0; i < 200; i++) {
        const response = await call('dbeagle_status', { queryId });
        status = response.structuredContent as Record<string, unknown>;
        if (status.status !== 'running') break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(status).toMatchObject({ status: 'completed', rowCount: 100, truncated: true });
      const result = await call('dbeagle_result', { queryId, offset: 95, limit: 10 });
      expect(result.structuredContent).toMatchObject({ rows: [[96], [97], [98], [99], [100]], limit: 10 });
      expect((await call('dbeagle_release', { queryId })).structuredContent).toMatchObject({ released: true });
      expect((await call('dbeagle_result', { queryId })).isError).toBe(true);
    } finally { await client.close(); await rm(dir, { recursive: true, force: true }); }
  }, 30_000);
});
