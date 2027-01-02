import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { dispatchRpc } from '../src/runtime/protocol';
import { serveStdio } from '../src/runtime/server';

describe('application protocol', () => {
  it('rejects malformed requests before dispatch and preserves operation errors', async () => {
    const endpoint = { invoke: vi.fn(async () => { throw new Error('Read-only policy rejected SQL.'); }), dispose: vi.fn() };
    expect(await dispatchRpc(endpoint, { method: 'query.start' })).toMatchObject({ error: { code: -32600 } });
    expect(endpoint.invoke).not.toHaveBeenCalled();
    expect(await dispatchRpc(endpoint, { jsonrpc: '2.0', id: 7, method: 'query.start', params: {} })).toMatchObject({ id: 7, error: { message: 'Read-only policy rejected SQL.' } });
  });
  it('handles fragmented input, invalid JSON, and EOF cleanup', async () => {
    const input = new PassThrough(); const output = new PassThrough(); const chunks: string[] = [];
    output.on('data', chunk => chunks.push(String(chunk)));
    const endpoint = { invoke: vi.fn(async () => ({ protocolVersion: 1 })), dispose: vi.fn(async () => undefined) };
    const serving = serveStdio(endpoint, input, output);
    input.write('{"jsonrpc":"2.0",'); input.write('"id":1,"method":"system.info"}\nno-json\n'); input.end();
    await serving;
    const messages = chunks.join('').trim().split('\n').map(line => JSON.parse(line));
    expect(messages).toContainEqual({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } });
    expect(messages).toContainEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON.' } });
    expect(endpoint.dispose).toHaveBeenCalledOnce();
  });
  it('answers oversized requests with an error and keeps serving', async () => {
    const input = new PassThrough(); const output = new PassThrough(); const chunks: string[] = [];
    output.on('data', chunk => chunks.push(String(chunk)));
    const endpoint = { invoke: vi.fn(async () => ({ protocolVersion: 1 })), dispose: vi.fn(async () => undefined) };
    const serving = serveStdio(endpoint, input, output);
    const oversized = '{"jsonrpc":"2.0","id":2,"method":"query.start","params":{"sql":"' + 'x'.repeat(9 * 1024 * 1024) + '"}}';
    input.write(oversized.slice(0, 5 * 1024 * 1024));
    input.write(oversized.slice(5 * 1024 * 1024) + '\n');
    input.write('{"jsonrpc":"2.0","id":3,"method":"system.info"}\n');
    input.end();
    await serving;
    const messages = chunks.join('').trim().split('\n').map(line => JSON.parse(line));
    expect(messages).toContainEqual({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request exceeds transport limit.' } });
    expect(messages).toContainEqual({ jsonrpc: '2.0', id: 3, result: { protocolVersion: 1 } });
  });
});
