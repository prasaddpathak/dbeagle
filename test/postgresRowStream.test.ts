import { EventEmitter } from 'node:events';

import type Cursor from 'pg-cursor';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAX_QUEUED_BYTES } from '../src/drivers/postgres/rows';

/**
 * Drives the real pg-cursor from a fake server that sends a row per turn of the event loop and, like a
 * socket, sends nothing while paused.
 */
class FakeServer extends EventEmitter {
  cursor!: Cursor<unknown[]> & {
    readonly _rows: unknown[];
    submit(connection: unknown): void;
    handleRowDescription(message: object): void;
    handleDataRow(message: object): void;
    handlePortalSuspended(): void;
    handleCommandComplete(message: object): void;
    handleReadyForQuery(): void;
  };
  sent = 0;
  paused = false;
  private resumed: (() => void) | undefined;

  readonly stream = {
    pause: () => { this.paused = true; },
    resume: () => { this.paused = false; this.resumed?.(); },
    destroy: () => undefined,
  };

  parse(): void {}
  bind(): void {}
  describe(): void {}
  flush(): void {}
  close(): void {}

  execute({ rows }: { rows: number }): void {
    void this.send(rows);
  }

  sync(): void {
    setImmediate(() => this.emit('readyForQuery'));
  }

  private async send(rows: number): Promise<void> {
    if (this.sent === 0) this.cursor.handleRowDescription({ fields: [{ name: 'v', dataTypeID: 25 }] });
    for (let i = 0; i < rows && this.sent < total; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      if (this.paused) await new Promise<void>((resolve) => { this.resumed = resolve; });
      this.cursor.handleDataRow({ fields: [this.sent < narrow ? `${this.sent++}:` : `${this.sent++}:${value}`] });
      held = Math.max(held, this.cursor._rows.length);
    }
    if (this.sent < total) {
      this.cursor.handlePortalSuspended();
    } else {
      this.cursor.handleCommandComplete({ text: 'SELECT' });
      this.cursor.handleReadyForQuery();
    }
  }
}

let total = 0;
let value = '';
let narrow = 0;
let held = 0;
let cancels = 0;
let server: FakeServer;

class FakeClient extends EventEmitter {
  readonly processID = 5;
  readonly connection = server;
  query(query: unknown): unknown {
    if (typeof query === 'object' && query !== null && 'submit' in query) {
      server.cursor = query as FakeServer['cursor'];
      server.cursor.submit(server);
      return query;
    }
    const text = typeof query === 'string' ? query : (query as { text: string }).text;
    return Promise.resolve({ rows: text.includes('current_database') ? [{ database_name: 'bench', schema_name: 'public' }] : [] });
  }
  release(): void {}
}

vi.mock('pg', async () => ({
  ...(await vi.importActual<object>('pg')),
  Pool: class extends EventEmitter {
    connect() { return Promise.resolve(new FakeClient()); }
    end() { return Promise.resolve(); }
  },
  Client: class extends EventEmitter {
    readonly connection = { stream: { destroy: () => undefined } };
    connect() { return Promise.resolve(); }
    query() { cancels += 1; return Promise.resolve({ rows: [] }); }
    end() { return Promise.resolve(); }
  },
}));

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function open(rows: number, width: number, extra: { abortSignal?: AbortSignal } = {}) {
  total = rows;
  narrow = 0;
  value = 'é'.repeat(width);
  held = 0;
  cancels = 0;
  server = new FakeServer();
  const { PostgresDriver } = await import('../src/drivers/postgresDriver');
  const driver = new PostgresDriver();
  const connection = await driver.connect({
    id: 'pg', name: 'pg', driver: 'postgres',
    settings: { host: 'h', port: 5432, database: 'bench', user: 'u', ssl: false, timeoutSeconds: 0 },
  });
  cleanups.push(() => driver.disconnect(connection));
  return driver.stream(connection, { kind: 'stream', sql: 'SELECT v', pageSize: 10, ...extra })[Symbol.asyncIterator]();
}

/** Narrow rows first, so that the reads have grown to thousands of rows when they turn wide. */
async function pullIntoWideRows(pages: AsyncIterator<{ rows: readonly (readonly unknown[])[] }>): Promise<string[]> {
  narrow = 4_000;
  const ids: string[] = [];
  while (ids.length < 4_200) {
    const { value: page } = await pages.next();
    ids.push(...page!.rows.map((row) => String(row[0]).split(':')[0]));
  }
  return ids;
}

const settle = async (turns = 6_000) => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

describe('PostgreSQL rows handed over while they arrive', () => {
  const width = 64 * 1024;
  const queued = Math.ceil(MAX_QUEUED_BYTES / width);

  it('leaves the socket unread while the consumer is behind, and keeps every row in order', async () => {
    const pages = await open(6_000, width);
    const ids = await pullIntoWideRows(pages);
    await settle();
    expect(server.paused).toBe(true);
    // At most a page and the rows that may wait, not the thousands the read asked for.
    expect(server.sent - ids.length).toBeLessThanOrEqual(queued + 11);

    for (let next = await pages.next(); !next.done; next = await pages.next()) {
      ids.push(...next.value.rows.map((row) => String(row[0]).split(':')[0]));
    }
    expect(ids).toEqual([...Array(6_000).keys()].map(String));
    expect(server.paused).toBe(false);
    // pg-cursor would otherwise keep every row of a read until the read ends.
    expect(held).toBe(1);
  });

  it('names the columns when wide rows fill a page before the first read has ended', async () => {
    const pages = await open(30, 300 * 1024);
    const ids: string[] = [];
    for (let next = await pages.next(); !next.done; next = await pages.next()) {
      expect(next.value.columns).toEqual([{ name: 'v', type: 'text' }]);
      if (ids.length === 0) expect(server.sent).toBeLessThan(10);
      ids.push(...next.value.rows.map((row) => String(row[0]).split(':')[0]));
    }
    expect(ids).toEqual([...Array(30).keys()].map(String));
  });

  it('reads the socket again on a cancel, so the server can act on it', async () => {
    const abort = new AbortController();
    const pages = await open(6_000, width, { abortSignal: abort.signal });
    await pullIntoWideRows(pages);
    await settle();
    expect(server.paused).toBe(true);
    abort.abort();
    await settle(1);
    expect(server.paused).toBe(false);
    await expect(pages.next()).rejects.toThrow('cancelled');
  });

  it('cancels rather than receives a long rest when left early', async () => {
    const pages = await open(100_000, width);
    await pullIntoWideRows(pages);
    await settle();
    const before = server.sent;
    const closing = pages.return!();
    await settle(500);
    expect(cancels).toBe(1);
    expect(server.paused).toBe(false);
    expect(server.sent - before).toBeLessThan(2 * Math.ceil((4 * 1024 * 1024) / width) + 500);
    // The fake server ignores the cancel; let it finish.
    total = server.sent;
    await closing;
  });
});
