import { describe, expect, it, vi } from 'vitest';
import { RuntimeRpcError } from '../src/runtime/client';
import { RuntimeDatabaseDriver } from '../src/runtime/vscodeDriver';
import type { DatabaseConnection } from '../src/drivers/interfaces';
const config = { id: 'c', driver: 'postgres' as const, name: 'Connection', settings: { host: 'localhost', port: 5432, ssl: false }, password: 'private' };
const connection = { id: 'c', driver: 'postgres', config, connectedAt: '' } as DatabaseConnection;
describe('VS Code runtime driver adapter', () => {
  it('forwards explicit human write policy and releases streamed results', async () => {
    const invoke = vi.fn(async (method: string) => {
      if (method === 'query.start') return { queryId: 'q', status: 'running' };
      if (method === 'query.status') return { queryId: 'q', status: 'completed', rowCount: 1 };
      if (method === 'result.page') return { columns: [{ name: 'n' }], rows: [[1]] };
      return {};
    });
    const driver = new RuntimeDatabaseDriver('postgres', { invoke }, () => true);
    const pages = [];
    for await (const page of driver.stream(connection, { kind: 'stream', sql: 'select 1', pageSize: 100 })) pages.push(page);
    expect(pages).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith('query.start', expect.objectContaining({ allowWrites: true, pageSize: 100 }));
    expect(invoke).toHaveBeenCalledWith('result.release', { queryId: 'q' });
  });
  it('keeps MCP opt-in and passes secrets only through ephemeral session setup', async () => {
    const invoke = vi.fn(async (method: string) => method === 'connections.list' ? [{ ...config, password: undefined, mcpEnabled: true }] : {});
    const driver = new RuntimeDatabaseDriver('postgres', { invoke });
    await driver.connect(config);
    expect(invoke).toHaveBeenCalledWith('connections.session', expect.objectContaining({ password: 'private', profile: expect.objectContaining({ mcpEnabled: true }) }));
    const save = invoke.mock.calls.find(call => call[0] === 'connections.save') as unknown[] | undefined;
    if (save) expect(JSON.stringify(save[1])).not.toContain('private');
  });
  it('marks truncation only on the final retained page', async () => {
    const invoke = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'query.start') return { queryId: 'q' };
      if (method === 'query.status') return { status: 'completed', rowCount: 2, truncated: true };
      if (method === 'result.page') return { columns: [{ name: 'n' }], rows: [[(params as { offset: number }).offset + 1]] };
      return {};
    });
    const pages = [];
    for await (const page of new RuntimeDatabaseDriver('postgres', { invoke }).stream(connection, { kind: 'stream', sql: 'select 1', pageSize: 1 })) pages.push(page);
    expect(pages.map(page => ({ last: page.isLast, truncated: page.truncated }))).toEqual([{ last: false, truncated: false }, { last: true, truncated: true }]);
  });
  it('propagates cancellation as an error and releases the result', async () => {
    const invoke = vi.fn(async (method: string) => {
      if (method === 'query.start') return { queryId: 'q' };
      if (method === 'query.status') return { status: 'cancelled', rowCount: 0, error: 'Query timed out.' };
      if (method === 'result.page') return { columns: [], rows: [] };
      return {};
    });
    const stream = new RuntimeDatabaseDriver('postgres', { invoke }).stream(connection, { kind: 'stream', sql: 'select 1', pageSize: 100 });
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow('Query timed out.');
    expect(invoke).toHaveBeenCalledWith('result.release', { queryId: 'q' });
  });

  it('waits for a real connection and propagates failures', async () => {
    const invoke = vi.fn(async (method: string) => {
      if (method === 'connections.list') return [];
      if (method === 'connections.connect') throw new Error('Database unavailable');
      return {};
    });
    await expect(new RuntimeDatabaseDriver('postgres', { invoke }).connect(config)).rejects.toThrow('Database unavailable');
    expect(invoke).toHaveBeenCalledWith('connections.connect', { connectionId: 'c' });
  });
  it('retries only oversized pages without losing or duplicating rows', async () => {
    const data = [[1], [2], [3], [4], [5]];
    const stats = { executionTimeMs: 1234, bytesRead: 9000000 };
    const invoke = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'query.start') return { queryId: 'q' };
      if (method === 'query.status') return { status: 'completed', rowCount: data.length, stats };
      if (method === 'result.page') {
        const { offset, limit } = params as { offset: number; limit: number };
        if (limit > 2) throw new RuntimeRpcError('Response exceeds transport limit.', -32001);
        return { columns: [{ name: 'n' }], rows: data.slice(offset, offset + limit) };
      }
      return {};
    });
    const pages = [];
    for await (const page of new RuntimeDatabaseDriver('postgres', { invoke }).stream(connection, { kind: 'stream', sql: 'select n', pageSize: 5 })) pages.push(page);
    expect(pages.flatMap(p => p.rows)).toEqual(data);
    expect(pages.at(-1)).toMatchObject({ isLast: true, stats });
    expect(invoke.mock.calls.filter(c => c[0] === 'query.start')).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith('result.release', { queryId: 'q' });
  });
  it('fails explicitly when one row cannot fit and still releases it', async () => {
    const invoke = vi.fn(async (method: string) => {
      if (method === 'query.start') return { queryId: 'q' };
      if (method === 'query.status') return { status: 'completed', rowCount: 1 };
      if (method === 'result.page') throw new RuntimeRpcError('Response exceeds transport limit.', -32001);
      return {};
    });
    const stream = new RuntimeDatabaseDriver('postgres', { invoke }).stream(connection, { kind: 'stream', sql: 'select n', pageSize: 1 });
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow('transport limit');
    expect(invoke).toHaveBeenCalledWith('result.release', { queryId: 'q' });
  });

});
