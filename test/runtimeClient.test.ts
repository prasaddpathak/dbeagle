import { describe, expect, it } from 'vitest';
import { RuntimeClient, RuntimeRpcError } from '../src/runtime/client';

// A real child process makes exit/handshake/restoration ordering observable.
const backend = `
const readline = require('node:readline');
const sessions = new Map();
let queries = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  let result;
  if (method === 'system.info') result = { protocolVersion: 1 };
  else if (method === 'connections.session') { sessions.set(params.profile.id, params); result = {}; }
  else if (method === 'connections.disconnect') { sessions.delete(params.connectionId); result = {}; }
  else if (method === 'query.start') { queries++; process.exit(9); }
  else if (method === 'result.page') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32001, message: 'Too large' } }) + '\\n');
    return;
  } else result = { sessions: [...sessions.values()], queries };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
`;

describe('runtime process recovery', () => {
  it('restores credentials before new work, never replays SQL, and forgets disconnected sessions', async () => {
    const client = new RuntimeClient({ executable: process.execPath, args: ['-e', backend] });
    const session = { profile: { id: 'active' }, password: 'fixture-password', headers: { Authorization: 'fixture-token' } };
    try {
      await client.invoke('connections.session', session);
      await client.invoke('connections.session', { profile: { id: 'removed' }, password: 'removed-fixture' });
      await client.invoke('connections.disconnect', { connectionId: 'removed' });
      await expect(client.invoke('query.start', { sql: 'SELECT 1' })).rejects.toThrow('not retried');
      const [first, second] = await Promise.all([client.invoke('fixture.inspect'), client.invoke('fixture.inspect')]);
      expect(first).toEqual({ sessions: [session], queries: 0 });
      expect(second).toEqual(first);
      await expect(client.invoke('result.page')).rejects.toBeInstanceOf(RuntimeRpcError);
      await expect(client.invoke('result.page')).rejects.toMatchObject({ code: -32001 });
    } finally { await client.dispose(); }
  });
});
