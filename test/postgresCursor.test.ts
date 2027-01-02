/** The cursor through the real `pg` client and wire parser, against a scripted server. */
import { createServer, type Server, type Socket } from 'node:net';

import { Client } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';

import { PostgresCursor } from '../src/drivers/postgres/cursor';
import { destroyPostgresSocket } from '../src/drivers/postgres/guard';

const message = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const int = (value: number, bytes: 2 | 4) => {
  const out = Buffer.alloc(bytes);
  if (bytes === 2) out.writeInt16BE(value); else out.writeInt32BE(value);
  return out;
};
const text = (value: string) => Buffer.from(`${value}\0`);

const READY = message('Z', Buffer.from('I'));
const DESCRIPTION = message('T', int(2, 2), ...['n', 'v'].map((name, index) =>
  Buffer.concat([text(name), int(0, 4), int(0, 2), int([23, 25][index]!, 4), int(-1, 2), int(-1, 4), int(0, 2)])));
const row = (...values: (string | null)[]) => message('D', int(values.length, 2), ...values.map((value) =>
  value === null ? int(-1, 4) : Buffer.concat([int(Buffer.byteLength(value), 4), Buffer.from(value)])));
const failure = (reason: string) => message('E', text('SERROR'), text('C22012'), text(`M${reason}`), Buffer.from([0]));

let server: Server;
let client: Client;
/** Every message the client sent after connecting, by type letter. */
let received: string[];

/** `reply` sees each message and writes what a server would. */
async function connect(reply: (type: string, body: Buffer, socket: Socket) => void): Promise<void> {
  received = [];
  server = createServer((socket) => {
    let buffered = Buffer.alloc(0);
    let started = false;
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= (started ? 5 : 4)) {
        const length = buffered.readInt32BE(started ? 1 : 0) + (started ? 1 : 0);
        if (buffered.length < length) return;
        const packet = buffered.subarray(0, length);
        buffered = buffered.subarray(length);
        if (!started) {
          started = true;
          socket.write(Buffer.concat([message('R', int(0, 4)), message('K', int(7, 4), int(9, 4)), READY]));
          continue;
        }
        const type = String.fromCharCode(packet[0]!);
        received.push(type);
        reply(type, packet.subarray(5), socket);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  client = new Client({ host: '127.0.0.1', port: (server.address() as { port: number }).port, user: 'u', database: 'd' });
  client.on('error', () => undefined);
  await client.connect();
}

const read = (cursor: PostgresCursor, size: number) => new Promise<{ rows: unknown[][]; fields: string[] }>((resolve, reject) => {
  cursor.read(size, (error, rows, result) => {
    if (error) reject(error); else resolve({ rows, fields: result.fields.map((field) => field.name) });
  });
});

/** A portal of `total` rows. */
function portal(total: number) {
  let sent = 0;
  return (type: string, body: Buffer, socket: Socket) => {
    if (type === 'D') socket.write(Buffer.concat([message('1'), message('2'), DESCRIPTION]));
    if (type === 'C') socket.write(message('3'));
    if (type === 'S') socket.write(READY);
    if (type !== 'E') return;
    const wanted = body.readInt32BE(body.length - 4);
    for (let index = 0; index < wanted && sent < total; index += 1) socket.write(row(String(sent++), sent === 2 ? null : 'é'));
    socket.write(sent < total ? message('s') : message('C', text('SELECT 3')));
  };
}

afterEach(async () => {
  destroyPostgresSocket(client);
  await new Promise((resolve) => server.close(resolve));
});

describe('the PostgreSQL cursor', () => {
  it('reads in parts, converts values and leaves the connection ready for the next query', async () => {
    await connect(portal(3));
    const cursor = client.query(new PostgresCursor('SELECT'));
    expect(await read(cursor, 2)).toEqual({ rows: [[0, 'é'], [1, null]], fields: ['n', 'v'] });
    expect(await read(cursor, 2)).toEqual({ rows: [[2, 'é']], fields: ['n', 'v'] });
    expect(await read(cursor, 2)).toEqual({ rows: [], fields: ['n', 'v'] });
    await cursor.close();
    expect(received.filter((type) => type === 'S')).toHaveLength(1);
    expect(await read(client.query(new PostgresCursor('SELECT')), 5)).toMatchObject({ rows: [] });
  });

  it('keeps a value verbatim when its type parser throws instead of dying', async () => {
    await connect((type, _body, socket) => {
      if (type === 'D') socket.write(Buffer.concat([message('1'), message('2'),
        message('T', int(1, 2), Buffer.concat([text('j'), int(0, 4), int(0, 2), int(114, 4), int(-1, 2), int(-1, 4), int(0, 2)]))]));
      if (type === 'E') socket.write(Buffer.concat([row('not json'), message('C', text('SELECT 1'))]));
      if (type === 'S') socket.write(READY);
    });
    const cursor = client.query(new PostgresCursor('SELECT'));
    expect(await read(cursor, 5)).toEqual({ rows: [['not json']], fields: ['j'] });
    expect(await read(cursor, 5)).toEqual({ rows: [], fields: ['j'] });
  });

  it('hands rows to a listener and keeps none of them', async () => {
    await connect(portal(3));
    const cursor = client.query(new PostgresCursor('SELECT'));
    const seen: unknown[] = [];
    cursor.on('row', (values, result) => seen.push([...values, result.fields.length]));
    expect((await read(cursor, 10)).rows).toEqual([]);
    expect(seen).toEqual([[0, 'é', 2], [1, null, 2], [2, 'é', 2]]);
  });

  it('closes a portal that still has rows', async () => {
    await connect(portal(100));
    const cursor = client.query(new PostgresCursor('SELECT'));
    await read(cursor, 2);
    await cursor.close();
    expect(received.slice(-2)).toEqual(['C', 'S']);
    expect((await read(cursor, 2)).rows).toEqual([]);
  });

  it.each([['before the rows', 0], ['between them', 1]])('reports an error %s once and stays usable', async (_, rows) => {
    await connect((type, _body, socket) => {
      if (type === 'D') socket.write(Buffer.concat([message('1'), message('2'), DESCRIPTION]));
      if (type === 'E') socket.write(Buffer.concat([...Array.from({ length: rows }, () => row('1', 'x')), failure('division by zero')]));
      if (type === 'S') socket.write(READY);
    });
    const cursor = client.query(new PostgresCursor('SELECT'));
    await expect(read(cursor, 5)).rejects.toThrow('division by zero');
    await expect(read(cursor, 5)).rejects.toThrow('division by zero');
    await cursor.close();
    expect(received.filter((type) => type === 'S')).toHaveLength(1);
    await expect(read(client.query(new PostgresCursor('SELECT')), 1)).rejects.toThrow('division by zero');
  });

  it('accepts a statement without rows and an empty one', async () => {
    for (const end of [message('C', text('SET')), message('I')]) {
      await connect((type, _body, socket) => {
        if (type === 'D') socket.write(Buffer.concat([message('1'), message('2'), message('n')]));
        if (type === 'E') socket.write(end);
        if (type === 'S') socket.write(READY);
      });
      expect(await read(client.query(new PostgresCursor('SET x')), 5)).toEqual({ rows: [], fields: [] });
      if (end.length > 6) { destroyPostgresSocket(client); await new Promise((resolve) => server.close(resolve)); }
    }
  });

  it('refuses COPY instead of failing inside the client', async () => {
    await connect((type, _body, socket) => {
      if (type === 'E') socket.write(message('G', Buffer.from([0]), int(0, 2)));
      if (type === 'f') socket.write(failure('COPY from stdin failed'));
      if (type === 'S') socket.write(READY);
    });
    await expect(read(client.query(new PostgresCursor('COPY t FROM STDIN')), 5)).rejects.toThrow('COPY from stdin failed');

    destroyPostgresSocket(client);
    await new Promise((resolve) => server.close(resolve));
    await connect((type, _body, socket) => {
      if (type === 'E') socket.write(Buffer.concat([message('H', Buffer.from([0]), int(0, 2)), message('d', Buffer.from('1\n')), message('c'), message('C', text('COPY 1'))]));
      if (type === 'S') socket.write(READY);
    });
    await expect(read(client.query(new PostgresCursor('COPY t TO STDOUT')), 5)).rejects.toThrow('COPY to the client is not supported');
  });
});

describe('the one undocumented part of pg still used', () => {
  it('is there: a client has a socket to destroy when the server is silent', async () => {
    await connect(() => undefined);
    expect(typeof (client as unknown as { connection: { stream: { destroy: unknown } } }).connection.stream.destroy).toBe('function');
    const ended = new Promise((resolve) => client.once('end', resolve));
    destroyPostgresSocket(client);
    await ended;
  });

  it('falls back to the documented way without it', () => {
    let ended = 0;
    destroyPostgresSocket({ end: () => { ended += 1; } });
    destroyPostgresSocket({ connection: {}, end: () => { ended += 1; } });
    expect(ended).toBe(2);
  });
});
