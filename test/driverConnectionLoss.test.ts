import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Dropped and silent connections in the MySQL, SQL Server and Vertica drivers. */

class FakeMySqlQueryConnection extends EventEmitter {
  threadId = 7;
  destroyed = false;
  released = false;
  silent = false;
  /** Emitted from query() itself, as mysql2 does for a connection that is already dead. */
  deadOnQuery: Error | undefined;
  rows = new Readable({ objectMode: true, read: () => undefined });

  query(options: { readonly sql: string }, callback?: (error: null, rows: unknown[], fields: unknown[]) => void) {
    if (callback) {
      if (!this.silent) callback(null, [['bench']], [{ name: 'database_name' }]);
      return undefined;
    }
    void options;
    if (this.deadOnQuery) this.emit('error', this.deadOnQuery);
    return { once: () => undefined, stream: () => this.rows };
  }

  release() { this.released = true; }
  destroy() { this.destroyed = true; }
}

const mysqlConnections: FakeMySqlQueryConnection[] = [];
const mysqlSideConnections: FakeMySqlSideConnection[] = [];
let mysqlPoolEndAnswers = true;

class FakeMySqlSideConnection extends EventEmitter {
  destroyed = false;
  constructor() { super(); mysqlSideConnections.push(this); }
  connect(callback: (error: null) => void) { callback(null); }
  query() { /* never answered */ }
  end() { /* never answered */ }
  destroy() { this.destroyed = true; }
}

vi.mock('mysql2', () => ({
  createPool: () => ({
    getConnection: (callback: (error: null, connection: FakeMySqlQueryConnection) => void) => {
      callback(null, mysqlConnections.shift()!);
    },
    end: (callback: (error: null) => void) => { if (mysqlPoolEndAnswers) callback(null); },
  }),
  createConnection: () => new FakeMySqlSideConnection(),
}));

const verticaClients: FakeVerticaClient[] = [];

class FakeVerticaClient extends EventEmitter {
  streamDestroyed = false;
  connection = { stream: { destroy: () => { this.streamDestroyed = true; }, pause: () => undefined, resume: () => undefined } };
  constructor() { super(); verticaClients.push(this); }
  async connect() { return undefined; }
  end() { return new Promise<void>(() => undefined); }
}

vi.mock('vertica-nodejs', () => ({ Client: FakeVerticaClient, Query: class {}, DatabaseError: class extends Error {} }));

function track(promise: Promise<unknown>) {
  const state: { done: boolean; value?: unknown; error?: Error } = { done: false };
  promise.then(
    (value) => { state.done = true; state.value = value; },
    (error: Error) => { state.done = true; state.error = error; },
  );
  return state;
}
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  mysqlConnections.length = 0;
  mysqlSideConnections.length = 0;
  verticaClients.length = 0;
  mysqlPoolEndAnswers = true;
});
afterEach(() => { vi.useRealTimers(); });

const settings = { host: 'h', port: 1, user: 'u', ssl: false, timeoutSeconds: 0 };

async function connectedMySql() {
  mysqlConnections.push(new FakeMySqlQueryConnection());
  const { MySqlDriver } = await import('../src/drivers/mysqlDriver');
  const driver = new MySqlDriver();
  const connection = await driver.connect({ id: 'my', name: 'my', driver: 'mysql', settings });
  return { driver, connection };
}

it.each(['mssql', 'vertica'])('does not submit %s SQL when cancelled during pool checkout', async driver => {
  const { streamMssqlQuery } = await import('../src/drivers/mssql/execution');
  const { streamVerticaQuery } = await import('../src/drivers/vertica/execution');
  const abort = new AbortController();
  const client = {};
  const pool = { acquire: async () => client, release: vi.fn() };
  const stream = driver === 'mssql' ? streamMssqlQuery : streamVerticaQuery;
  const next = stream({
    state: { pool } as never, connection: {} as never, activeQueries: new Map(),
    request: { kind: 'stream', sql: 'SELECT 1', pageSize: 1, abortSignal: abort.signal },
    cancelQuery: async () => undefined,
  })[Symbol.asyncIterator]().next();
  abort.abort();
  await expect(next).rejects.toThrow(/cancelled/);
  expect(pool.release).toHaveBeenCalledWith(client);
});

describe('MySQL connection loss', () => {
  const request = { kind: 'stream' as const, sql: 'SELECT 1', pageSize: 10 };

  it('does not start SQL if the caller cancelled during pool checkout', async () => {
    const { driver, connection } = await connectedMySql();
    const query = new FakeMySqlQueryConnection();
    const send = vi.spyOn(query, 'query');
    mysqlConnections.push(query);
    const abort = new AbortController();
    const next = track(driver.stream(connection, { ...request, abortSignal: abort.signal })[Symbol.asyncIterator]().next());
    abort.abort();
    await tick(2_000);
    expect(next.error?.message).toContain('cancelled');
    expect(send).not.toHaveBeenCalled();
    expect(query.released).toBe(true);
  });

  it('fails a streaming query when the connection drops, which mysql2 does not report to the stream', async () => {
    const { driver, connection } = await connectedMySql();
    const query = new FakeMySqlQueryConnection();
    mysqlConnections.push(query);
    const result = track(driver.stream(connection, request)[Symbol.asyncIterator]().next());
    await tick();
    query.emit('error', new Error('Connection lost: The server closed the connection.'));
    await tick();
    expect(result.error?.message).toContain('The connection to MySQL was lost before the query finished');
    expect(query.destroyed).toBe(true);
    expect(query.released).toBe(false);
    expect(() => query.emit('error', new Error('late'))).not.toThrow();
  });

  it('fails when the connection is already dead as the query is sent', async () => {
    const { driver, connection } = await connectedMySql();
    const query = new FakeMySqlQueryConnection();
    query.deadOnQuery = new Error("Can't add new command when connection is in closed state");
    mysqlConnections.push(query);
    const result = track(driver.stream(connection, request)[Symbol.asyncIterator]().next());
    await tick();
    expect(result.error?.message).toContain('closed state');
    expect(query.destroyed).toBe(true);
  });

  it('destroys a silent connection after a cancel and stops waiting for KILL QUERY', async () => {
    const { driver, connection } = await connectedMySql();
    const query = new FakeMySqlQueryConnection();
    mysqlConnections.push(query);
    const abort = new AbortController();
    const result = track(driver.stream(connection, { ...request, abortSignal: abort.signal })[Symbol.asyncIterator]().next());
    await tick();
    abort.abort();
    await tick(2_000);
    expect(result.error?.message).toBe('The MySQL query was cancelled.');
    expect(query.destroyed).toBe(true);
    await tick(6_000);
    expect(mysqlSideConnections[0].destroyed).toBe(true);
  });

  it('rejects a cancel whose side connection is silent', async () => {
    const { driver, connection } = await connectedMySql();
    mysqlConnections.push(new FakeMySqlQueryConnection());
    void driver.stream(connection, request)[Symbol.asyncIterator]().next().catch(() => undefined);
    await tick();
    const queryId = (driver as unknown as { activeQueries: Map<string, unknown> }).activeQueries.keys().next().value as string;
    const cancel = track(driver.cancel(connection, queryId));
    await tick(7_000);
    expect(cancel.error?.message).toBe('The MySQL server did not answer the cancel request.');
    expect(() => mysqlSideConnections[0].emit('error', new Error('read ECONNRESET'))).not.toThrow();
  });

  it('disconnects although the pool never finishes ending', async () => {
    const { driver, connection } = await connectedMySql();
    const query = new FakeMySqlQueryConnection();
    mysqlConnections.push(query);
    void driver.stream(connection, request)[Symbol.asyncIterator]().next().catch(() => undefined);
    await tick();
    mysqlPoolEndAnswers = false;
    const disconnected = track(driver.disconnect(connection));
    await tick(4_000);
    expect(disconnected.done).toBe(true);
    expect(query.destroyed).toBe(true);
  });
});

describe('SQL Server silent server', () => {
  function fakeConnection() {
    const connection = {
      request: undefined as { callback: (error?: Error) => void } | undefined,
      cancelled: 0,
      closed: 0,
      execSql(request: { callback: (error?: Error) => void }) { connection.request = request; },
      cancel() { connection.cancelled += 1; },
      close() { connection.closed += 1; },
    };
    return connection;
  }
  async function run(timeoutSeconds: number) {
    const { executeRequest } = await import('../src/drivers/mssql/runtime');
    const connection = fakeConnection();
    const result = track(executeRequest(connection as never, { sql: 'SELECT 1', timeoutSeconds }));
    return { connection, result };
  }

  it('cancels and then closes a metadata or health request at the timeout', async () => {
    const { connection, result } = await run(3);
    await tick(3_000);
    expect(connection.cancelled).toBe(1);
    expect(result.done).toBe(false);
    await tick(2_000);
    expect(connection.closed).toBe(1);
    expect(result.error?.message).toBe('The SQL Server query exceeded the configured timeout of 3 seconds.');
  });

  it('reports a timeout, not a cancel, when the server answers the cancel', async () => {
    const { connection, result } = await run(3);
    await tick(3_000);
    connection.request!.callback(new Error('Canceled.'));
    await tick(5_000);
    expect(result.error?.message).toContain('timeout of 3 seconds');
    expect(connection.closed).toBe(0);
  });

  it('imposes no limit without a timeout', async () => {
    const { connection, result } = await run(0);
    await tick(60 * 60 * 1000);
    expect(result.done).toBe(false);
    expect(connection.cancelled).toBe(0);
  });
});

describe('Vertica silent server', () => {
  const config = (timeoutSeconds: number) => ({ id: 'v', name: 'v', driver: 'vertica' as const, settings: { ...settings, timeoutSeconds } });

  it('times out a health check the server never answers', async () => {
    const { runHealthCheck } = await import('../src/drivers/vertica/runtime');
    let fail: (error: Error) => void = () => undefined;
    const managed = { client: { query: () => new Promise((_, reject) => { fail = reject; }) }, closed: false };
    const pool = {
      acquire: async () => managed,
      release: () => undefined,
      destroy: async () => fail(new Error('Connection terminated')),
    };
    const result = track(runHealthCheck(pool as never, config(2)));
    await tick(2_000);
    expect(result.error?.message).toBe('The Vertica query exceeded the configured timeout of 2 seconds.');
  });

  it('applies cancel and timeout while SET SEARCH_PATH is unanswered', async () => {
    const { streamVerticaQuery } = await import('../src/drivers/vertica/execution');
    let fail: (error: Error) => void = () => undefined;
    const managedClient = { client: { query: () => new Promise((_, reject) => { fail = reject; }) }, closed: false };
    let destroyed = 0;
    const state = {
      configuredSchema: 'public',
      pool: { acquire: async () => managedClient, release: () => undefined, destroy: async () => { destroyed += 1; } },
    };
    const activeQueries = new Map();
    const result = track(streamVerticaQuery({
      state: state as never,
      connection: {} as never,
      request: { kind: 'stream', sql: 'SELECT 1', pageSize: 10, timeoutSeconds: 1 },
      activeQueries,
      cancelQuery: async () => fail(new Error('Connection terminated')),
    })[Symbol.asyncIterator]().next());
    await tick(1_000);
    expect(result.error?.message).toContain('timeout of 1 seconds');
    expect(destroyed).toBe(1);
    expect(activeQueries.size).toBe(0);
  });

  it('closes a pool whose idle clients never say goodbye', async () => {
    const { VerticaConnectionPool } = await import('../src/drivers/vertica/runtime');
    const pool = new VerticaConnectionPool(config(0));
    const first = await pool.acquire();
    const second = await pool.acquire();
    pool.release(first);
    pool.release(second);
    const closed = track(pool.close());
    await tick(1_000);
    expect(closed.done).toBe(true);
    expect(verticaClients.map((client) => client.streamDestroyed)).toEqual([true, true]);
  });
});
