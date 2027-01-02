import { once } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { dispatchRpc, MAX_RPC_BYTES, type RuntimeEndpoint } from './protocol';
import { settlesWithin } from '../drivers/deadlines';

/**
 * How long requests still running when stdin closes get before shutdown starts. With the disconnect grace
 * that follows, an unresponsive server cannot hold the process much beyond the 5 s shutdown limit.
 */
const DRAIN_MS = 2_000;

/** Concurrent requests allow cancel/status to proceed while metadata is loading. */
export async function serveStdio(runtime: RuntimeEndpoint, input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
  const pending = new Set<Promise<void>>();
  let buffered = '';
  let skipping = false;
  input.setEncoding('utf8');
  const send = async (value: unknown) => {
    let text = JSON.stringify(value);
    if (Buffer.byteLength(text) > MAX_RPC_BYTES) {
      const id = (value as { id?: unknown }).id ?? null;
      text = JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32001, message: 'Response exceeds transport limit. Request fewer rows or export.' } });
    }
    if (!output.write(`${text}\n`)) await once(output, 'drain');
  };
  try {
    for await (const chunk of input) {
      buffered += String(chunk);
      let newline: number;
      while ((newline = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (!line.trim()) continue;
        if (skipping) { skipping = false; continue; }
        if (Buffer.byteLength(line) > MAX_RPC_BYTES) {
          // Oversized requests get a per-request error, never a dead runtime:
          // the id is unknowable without parsing megabytes, so answer null.
          await send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request exceeds transport limit.' } });
          continue;
        }
        let value: unknown;
        try { value = JSON.parse(line); }
        catch { await send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON.' } }); continue; }
        if (pending.size >= 32) await Promise.race(pending);
        const task = dispatchRpc(runtime, value).then(send);
        pending.add(task);
        void task.finally(() => pending.delete(task)).catch(() => undefined);
      }
      if (Buffer.byteLength(buffered) > MAX_RPC_BYTES) {
        await send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request exceeds transport limit.' } });
        // Drop the poisoned partial frame; everything up to the next newline
        // is the rest of the same oversized line.
        buffered = '';
        skipping = true;
      }
    }
    await settlesWithin(Promise.allSettled(pending), DRAIN_MS);
  } finally {
    await runtime.dispose();
  }
}
