import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Fakes that behave like pg where it matters here: the pool keeps no error listener on a checked-out
 * client, and a dead or silent connection never calls a pending cursor read or close back.
 */
type Silent = 'settings' | 'health' | 'read' | 'close';

class FakeCursor extends EventEmitter {
  client!: FakeClient;
  constructor(readonly text: string) { super(); }

  read(_rows: number, callback: (error: Error | undefined, rows: unknown[][], result: unknown) => void): void {
    this.client.reads += 1;
    if (this.client.silent.has('read')) {
      this.client.answerRead = () => {
        this.emit('row', [1], { fields: [{ name: 'value', dataTypeID: 23 }] });
        callback(undefined, [[1]], { fields: [{ name: 'value', dataTypeID: 23 }] });
      };
      return;
    }
    const rows = this.client.batches.shift() ?? [];
    for (const row of rows) this.emit('row', row, { fields: [{ name: 'value', dataTypeID: 23 }] });
    callback(undefined, rows, { fields: [{ name: 'value', dataTypeID: 23 }] });
  }

  close(): Promise<void> {
    this.client.closes += 1;
    return this.client.silent.has('close') || this.client.destroyed ? new Promise(() => undefined) : Promise.resolve();
  }
}

class FakeClient extends EventEmitter {
  reads = 0;
  closes = 0;
  destroyed = false;
  checkedOut = false;
  releases: (Error | undefined)[] = [];
  /** Answers the read that `silent` is holding back. */
  answerRead: (() => void) | undefined;
  readonly silent: Set<Silent>;
  batches: unknown[][][];
  readonly connection = {
    stream: {
      destroy: () => {
        this.destroyed = true;
        queueMicrotask(() => this.emit('error', new Error('Connection terminated unexpectedly')));
      },
    },
  };

  constructor(readonly processID: number, options: { silent?: Silent[]; batches?: unknown[][][] } = {}) {
    super();
    this.silent = new Set(options.silent ?? []);
    this.batches = options.batches ?? [[[1]]];
  }

  query(query: unknown): unknown {
    if (query instanceof FakeCursor) {
      query.client = this;
      return query;
    }
    const text = typeof query === 'string' ? query : (query as { text: string }).text;
    const health = text.includes('current_database');
    if ((health && this.silent.has('health')) || (!health && this.silent.has('settings'))) {
      return new Promise(() => undefined);
    }
    return Promise.resolve({ rows: health ? [{ database_name: 'bench', schema_name: 'public' }] : [], fields: [] });
  }

  release(error?: Error): void {
    this.checkedOut = false;
    this.releases.push(error);
    this.on('error', () => undefined);
  }

  drop(): void {
    this.destroyed = true;
    this.emit('error', new Error('read ECONNRESET'));
  }
}

const planned: (FakeClient | 'never')[] = [];
const cancelClients: FakeCancelClient[] = [];
let cancelBehaviour: 'answer' | 'silent' | 'drop' = 'answer';
let lateConnect: ((client: FakeClient) => void) | undefined;
let poolEnds = 0;

class FakePool extends EventEmitter {
  private readonly clients: FakeClient[] = [];

  connect(): Promise<FakeClient> {
    const next = planned.shift();
    if (next === 'never') {
      return new Promise((resolve) => { lateConnect = resolve; });
    }
    if (!next) {
      throw new Error('No client planned.');
    }
    next.checkedOut = true;
    this.clients.push(next);
    return Promise.resolve(next);
  }

  end(): Promise<void> {
    poolEnds += 1;
    return new Promise((resolve) => {
      const check = () => {
        if (this.clients.every((client) => !client.checkedOut)) resolve();
        else setTimeout(check, 10);
      };
      check();
    });
  }
}

class FakeCancelClient extends EventEmitter {
  destroyed = false;
  statements: unknown[] = [];
  readonly connection = { stream: { destroy: () => { this.destroyed = true; } } };

  constructor() {
    super();
    cancelClients.push(this);
  }

  connect(): Promise<void> {
    return Promise.resolve();
  }

  query(query: unknown): Promise<unknown> {
    this.statements.push(query);
    if (cancelBehaviour === 'silent') {
      return new Promise(() => undefined);
    }
    if (cancelBehaviour === 'drop') {
      const error = new Error('read ECONNRESET');
      this.emit('error', error);
      return Promise.reject(error);
    }
    return Promise.resolve({ rows: [] });
  }

  end(): Promise<void> {
    return cancelBehaviour === 'silent' ? new Promise(() => undefined) : Promise.resolve();
  }
}

class FakeDatabaseError extends Error {
  severity = 'ERROR';
  code?: string;
}

vi.mock('pg', () => ({
  Pool: FakePool,
  Client: FakeCancelClient,
  DatabaseError: FakeDatabaseError,
  types: { builtins: { INT4: 23 } },
}));
vi.mock('../src/drivers/postgres/cursor', () => ({ PostgresCursor: FakeCursor }));

const LOST = 'The connection to PostgreSQL was lost before the query finished';

function config(timeoutSeconds = 0) {
  return {
    id: 'pg',
    name: 'pg',
    driver: 'postgres' as const,
    settings: { host: 'h', port: 5432, database: 'bench', user: 'u', ssl: false, timeoutSeconds },
  };
}

async function connected(timeoutSeconds = 0) {
  planned.push(new FakeClient(1));
  const { PostgresDriver } = await import('../src/drivers/postgresDriver');
  const driver = new PostgresDriver();
  const connection = await driver.connect(config(timeoutSeconds));
  return { driver, connection };
}

function stream(
  driver: Awaited<ReturnType<typeof connected>>['driver'],
  connection: Awaited<ReturnType<typeof connected>>['connection'],
  options: { timeoutSeconds?: number; abortSignal?: AbortSignal } = {},
) {
  return driver.stream(connection, { kind: 'stream', sql: 'SELECT value', pageSize: 1, ...options })[Symbol.asyncIterator]();
}

/** Tracks settlement without leaving a rejection unhandled. */
function track(promise: Promise<unknown>) {
  const state: { done: boolean; error?: Error; value?: unknown } = { done: false };
  promise.then(
    (value) => { state.done = true; state.value = value; },
    (error: Error) => { state.done = true; state.error = error; },
  );
  return state;
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe('PostgreSQL connection loss', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    planned.length = 0;
    cancelClients.length = 0;
    cancelBehaviour = 'answer';
    lateConnect = undefined;
    poolEnds = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fails a streaming query with a clear message, discards the client and runs the next query', async () => {
    const { driver, connection } = await connected();
    const broken = new FakeClient(2, { silent: ['read'] });
    planned.push(broken);
    const first = track(stream(driver, connection).next());
    await tick();
    broken.drop();
    await tick();

    expect(first.error?.message).toContain(LOST);
    expect(first.error?.message).toContain('ECONNRESET');
    expect(broken.releases).toHaveLength(1);
    expect(broken.releases[0]).toBeInstanceOf(Error);
    expect(broken.closes).toBe(0);

    planned.push(new FakeClient(3, { batches: [[[7]]] }));
    await expect(stream(driver, connection).next()).resolves.toMatchObject({ value: { rows: [[7]] } });
  });

  it('notices a drop between two pages instead of reporting a short result', async () => {
    const { driver, connection } = await connected();
    const client = new FakeClient(2, { batches: [[[1]], [[2]], [[3]]] });
    planned.push(client);
    const pages = stream(driver, connection);
    await pages.next();
    client.drop();
    await expect(pages.next()).rejects.toThrow(LOST);
    expect(client.releases[0]).toBeInstanceOf(Error);
  });

  it('keeps other running queries working when one connection drops', async () => {
    const { driver, connection } = await connected();
    const broken = new FakeClient(2, { silent: ['read'] });
    const healthy = new FakeClient(3, { batches: [[[1]], [[2]]] });
    planned.push(broken, healthy);
    const failing = track(stream(driver, connection).next());
    const pages = stream(driver, connection);
    await tick();
    await expect(pages.next()).resolves.toMatchObject({ value: { rows: [[1]] } });
    broken.drop();
    await expect(pages.next()).resolves.toMatchObject({ value: { rows: [[2]], isLast: true } });
    await tick();
    expect(failing.error?.message).toContain(LOST);
  });

  it('fails a metadata call on a dropped connection', async () => {
    const { driver, connection } = await connected();
    const broken = new FakeClient(2, { silent: ['read'] });
    planned.push(broken);
    const call = track(driver.getSchemas(connection, 'bench'));
    await tick();
    broken.drop();
    await tick();
    expect(call.error?.message).toContain(LOST);
    expect(broken.releases[0]).toBeInstanceOf(Error);
  });

  it('reports a drop during the health check', async () => {
    const { PostgresDriver } = await import('../src/drivers/postgresDriver');
    const driver = new PostgresDriver();
    for (const call of [() => driver.connect(config()), () => driver.testConnection(config())]) {
      const client = new FakeClient(1, { silent: ['health'] });
      planned.push(client);
      const result = track(call());
      await tick();
      client.drop();
      await tick(100);
      const message = result.error?.message ?? (result.value as { message: string }).message;
      expect(message).toContain(LOST);
      expect(client.releases[0]).toBeInstanceOf(Error);
    }
  });

  it('discards a client after a FATAL server error even before the socket closes', async () => {
    const { driver, connection } = await connected();
    const client = new FakeClient(2);
    const fatal = Object.assign(new FakeDatabaseError('terminating connection due to administrator command'), { severity: 'FATAL' });
    client.query = (query: unknown) => {
      if (query instanceof FakeCursor) {
        query.read = (_rows, callback) => callback(fatal, [], {});
        query.client = client;
        return query;
      }
      return Promise.resolve({ rows: [] });
    };
    planned.push(client);
    await expect(stream(driver, connection).next()).rejects.toThrow('administrator command');
    expect(client.releases).toEqual([fatal]);
  });

  it('survives a dropped cancel connection', async () => {
    const { driver, connection } = await connected();
    planned.push(new FakeClient(2, { silent: ['read'] }));
    const abort = new AbortController();
    const running = track(stream(driver, connection, { abortSignal: abort.signal }).next());
    await tick();
    cancelBehaviour = 'drop';
    abort.abort();
    await tick(5_000);
    expect(cancelClients).toHaveLength(1);
    expect(running.error?.message).toBe('The PostgreSQL query was cancelled.');
  });

  it('ends a timed-out query on a silent server after a short grace period', async () => {
    const { driver, connection } = await connected();
    const client = new FakeClient(2, { silent: ['read'] });
    planned.push(client);
    const result = track(stream(driver, connection, { timeoutSeconds: 5 }).next());
    await tick(5_000);
    expect(cancelClients).toHaveLength(1);
    expect(result.done).toBe(false);
    expect(client.destroyed).toBe(false);
    await tick(2_000);
    expect(client.destroyed).toBe(true);
    expect(result.error?.message).toBe('The PostgreSQL query exceeded the configured timeout of 5 seconds.');
    expect(client.releases[0]).toBeInstanceOf(Error);
  });

  it('applies the timeout while the session settings are unanswered', async () => {
    const { driver, connection } = await connected();
    const client = new FakeClient(2, { silent: ['settings'] });
    planned.push(client);
    const result = track(stream(driver, connection, { timeoutSeconds: 1 }).next());
    await tick(3_000);
    expect(result.error?.message).toContain('timeout of 1 seconds');
    expect(client.destroyed).toBe(true);
  });

  it('times out a silent metadata call using the connection timeout', async () => {
    const { driver, connection } = await connected(3);
    const client = new FakeClient(2, { silent: ['read'] });
    planned.push(client);
    const call = track(driver.getSchemas(connection, 'bench'));
    await tick(5_000);
    expect(call.error?.message).toContain('timeout of 3 seconds');
    expect(client.destroyed).toBe(true);
  });

  it('times out a silent health check', async () => {
    const { PostgresDriver } = await import('../src/drivers/postgresDriver');
    const client = new FakeClient(1, { silent: ['health'] });
    planned.push(client);
    const result = track(new PostgresDriver().connect(config(2)));
    await tick(4_000);
    expect(result.error?.message).toContain('timeout of 2 seconds');
    expect(client.destroyed).toBe(true);
  });

  it('imposes no limit without a timeout or a cancel', async () => {
    const { driver, connection } = await connected(0);
    const client = new FakeClient(2, { silent: ['read'] });
    planned.push(client);
    const result = track(stream(driver, connection, { timeoutSeconds: 0 }).next());
    await tick(60 * 60 * 1000);
    expect(result.done).toBe(false);
    expect(client.destroyed).toBe(false);
  });

  it('ends a cancelled query on a silent server', async () => {
    const { driver, connection } = await connected();
    const client = new FakeClient(2, { silent: ['read'] });
    planned.push(client);
    const abort = new AbortController();
    const result = track(stream(driver, connection, { abortSignal: abort.signal }).next());
    await tick();
    abort.abort();
    await tick(2_000);
    expect(result.error?.message).toBe('The PostgreSQL query was cancelled.');
    expect(client.destroyed).toBe(true);
  });

  it('runs nothing for a query cancelled before it reaches the server', async () => {
    const { driver, connection } = await connected();
    const client = new FakeClient(2);
    planned.push(client);
    const abort = new AbortController();
    const result = track(stream(driver, connection, { abortSignal: abort.signal }).next());
    abort.abort();
    await tick();
    expect(result.error?.message).toBe('The PostgreSQL query was cancelled.');
    expect(client.reads).toBe(0);
    expect(client.releases).toEqual([undefined]);
  });

  it('cancels a query still waiting for a pool client and returns the late client', async () => {
    const { driver, connection } = await connected();
    planned.push('never');
    const abort = new AbortController();
    const result = track(stream(driver, connection, { abortSignal: abort.signal }).next());
    await tick();
    abort.abort();
    await tick();
    expect(result.error?.message).toBe('The PostgreSQL query was cancelled.');
    const late = new FakeClient(9);
    lateConnect!(late);
    await tick();
    expect(late.releases).toEqual([undefined]);
  });

  it('does not wait for ever to close a cursor on a silent server', async () => {
    const { driver, connection } = await connected();
    const client = new FakeClient(2, { silent: ['close'], batches: [[[1]], [[2]], [[3]]] });
    planned.push(client);
    const pages = stream(driver, connection);
    await pages.next();
    const closed = track(pages.return!());
    await tick(1_000);
    expect(closed.done).toBe(true);
    expect(client.destroyed).toBe(true);
    expect(client.releases[0]).toBeInstanceOf(Error);
  });

  const activeQueryId = (driver: unknown) =>
    (driver as { activeQueries: Map<string, unknown> }).activeQueries.keys().next().value as string;

  it('retires a cancelled backend and does not send duplicate cancellation requests', async () => {
    const { driver, connection } = await connected();
    const client = new FakeClient(2, { silent: ['read'] });
    planned.push(client);
    const pages = stream(driver, connection);
    const running = track(pages.next());
    await tick();
    const id = activeQueryId(driver);
    await Promise.all([driver.cancel(connection, id), driver.cancel(connection, id)]);
    client.silent.delete('read');
    client.answerRead!();
    await tick();
    await pages.return?.();
    expect(running.done).toBe(true);
    expect(client.releases[0]).toBeInstanceOf(Error);
    expect(cancelClients).toHaveLength(1);
  });

  it('cancels between pages without a server cancel, keeps the session and stops the stream', async () => {
    const { driver, connection } = await connected();
    const client = new FakeClient(2, { batches: [[[1]], [[2]], [[3]]] });
    planned.push(client);
    const pages = stream(driver, connection);
    const id = (await pages.next()).value.queryId;
    await driver.cancel(connection, id);
    await expect(pages.next()).rejects.toThrow('The PostgreSQL query was cancelled.');
    expect(cancelClients).toHaveLength(0);
    expect(client.releases).toEqual([undefined]);
  });

  it('does not send a delayed cancel for a backend that has already returned to the pool', async () => {
    const { driver, connection } = await connected();
    const client = new FakeClient(2, { silent: ['read'] });
    planned.push(client);
    const pages = stream(driver, connection);
    const running = track(pages.next());
    await tick();
    let resume!: () => void;
    const connect = vi.spyOn(FakeCancelClient.prototype, 'connect').mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
    const cancellation = driver.cancel(connection, activeQueryId(driver));
    client.drop();
    await tick();
    expect(running.done).toBe(true);
    resume();
    await cancellation.finally(() => connect.mockRestore());
    expect(cancelClients[0].statements).toEqual([]);
  });

  it('gives up on a silent cancel connection', async () => {
    const { driver, connection } = await connected();
    planned.push(new FakeClient(2, { silent: ['read'] }));
    const pages = stream(driver, connection);
    const running = track(pages.next());
    await tick();
    cancelBehaviour = 'silent';
    const queryIds = (driver as unknown as { activeQueries: Map<string, unknown> }).activeQueries.keys();
    const cancel = track(driver.cancel(connection, queryIds.next().value as string));
    await tick(6_000);
    expect(cancel.error?.message).toBe('The PostgreSQL server did not answer the cancel request.');
    expect(cancelClients[0].destroyed).toBe(true);
    expect(running.done).toBe(false);
  });

  it('disconnects even when a checked-out connection is silent', async () => {
    const { driver, connection } = await connected();
    const client = new FakeClient(2, { silent: ['read'] });
    planned.push(client);
    const running = track(driver.getSchemas(connection, 'bench'));
    await tick();
    const disconnected = track(driver.disconnect(connection));
    await tick(5_000);
    expect(disconnected.done).toBe(true);
    expect(disconnected.error).toBeUndefined();
    expect(poolEnds).toBe(1);
    expect(client.destroyed).toBe(true);
    expect(running.error?.message).toBe('The PostgreSQL connection was closed.');
  });
});
