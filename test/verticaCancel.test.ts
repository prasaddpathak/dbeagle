/** Stopping Vertica statements on the server, against a small TCP server that records what it receives. */
import { EventEmitter, once } from 'node:events';
import * as net from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { cancelRunningStatement, sendCancelRequest } from '../src/drivers/vertica/cancel';
import { applySessionSettings, keepsSearchPath } from '../src/drivers/vertica/runtime';
import { parseVerticaInteger } from '../src/drivers/vertica/shared';

const config = (ssl = false) => ({
  id: 'v', name: 'v', driver: 'vertica' as const,
  settings: { host: '127.0.0.1', port: 5433, database: 'd', user: 'u', ssl, timeoutSeconds: 0 },
});

const servers: net.Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

async function listen(onData: (data: Buffer, socket: net.Socket) => void) {
  const server = net.createServer((socket) => { socket.on('error', () => undefined); socket.on('data', (data) => onData(data, socket)); });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as net.AddressInfo).port;
}

const cancelPacket = (processID: number, secretKey: number) => {
  const packet = Buffer.alloc(16);
  packet.writeInt32BE(16, 0); packet.writeInt32BE(80877102, 4); packet.writeInt32BE(processID, 8); packet.writeInt32BE(secretKey, 12);
  return packet;
};

function busyClient(port: number) {
  const connection = Object.assign(new EventEmitter(), { stream: { remoteAddress: '127.0.0.1', remotePort: port, resume: () => undefined } });
  return { activeQuery: {}, processID: 41, secretKey: -7, connection };
}

describe('Vertica cancel', () => {
  it('names only its own session, and asks again until the statement ends', async () => {
    const received: Buffer[] = [];
    const session: { client?: ReturnType<typeof busyClient> } = {};
    const port = await listen((data, socket) => {
      received.push(data);
      socket.end();
      // The first request is ignored, as when it arrives before the statement has started.
      if (received.length === 2) session.client!.connection.emit('readyForQuery');
    });
    session.client = busyClient(port);

    await cancelRunningStatement(session.client as never, config());

    expect(received).toEqual([cancelPacket(41, -7), cancelPacket(41, -7)]);
  });

  it('gives up in bounded time when the server never answers', async () => {
    const port = await listen(() => undefined);
    const started = Date.now();
    await cancelRunningStatement(busyClient(port) as never, config());
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('sends nothing without the session key', async () => {
    await expect(cancelRunningStatement({ activeQuery: {}, connection: {} } as never, config())).resolves.toBeUndefined();
  });

  it('never sends the key in plain text when TLS is on and the server refuses it', async () => {
    const received: Buffer[] = [];
    const port = await listen((data, socket) => { received.push(data); socket.write('N'); });

    await sendCancelRequest({ host: '127.0.0.1', port }, config(true), 41, -7, 1_000);

    expect(Buffer.concat(received)).toEqual(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]));
  });
});

describe('Vertica search path reuse', () => {
  it('sets the path again only after SQL that may have changed it', async () => {
    const sent: string[] = [];
    const managed = { client: { query: async (sql: string) => { sent.push(sql); } }, closed: false };
    const state = { configuredSchema: 'demo' };
    for (const sql of ['SELECT 1', ' with a as (select 1) select * from a;', 'SET SEARCH_PATH TO public', 'SELECT 1', 'SELECT 2']) {
      await applySessionSettings(managed as never, state as never, sql);
    }
    expect(sent).toHaveLength(2);
    expect(keepsSearchPath('SELECT 1; SET SEARCH_PATH TO public')).toBe(false);
    expect(keepsSearchPath('/* c */ SELECT 1')).toBe(false);
  });

  it('keeps 64-bit integers exact', () => {
    expect(parseVerticaInteger('999999999999999')).toBe(999999999999999);
    expect(parseVerticaInteger('-9007199254740991')).toBe(-9007199254740991);
    expect(parseVerticaInteger('9007199254740993')).toBe('9007199254740993');
    expect(parseVerticaInteger('-9223372036854775808')).toBe('-9223372036854775808');
  });
});
