import { describe, expect, it, vi } from 'vitest';

import { streamTrinoQuery } from '../src/drivers/trino/execution';
import { cancelTrinoQuery, compressIfSlow, negotiateEncoding, parseTrinoResponse, runConnectCheck, runHealthCheck } from '../src/drivers/trino/runtime';
import { stripTrailingSemicolon, type TrinoRuntimeState } from '../src/drivers/trino/shared';

const connection = { id: 'c', driver: 'trino' as const, connectedAt: '', config: { id: 'c', name: 'c', driver: 'trino' as const, settings: { host: 'h', port: 1, user: 'u', ssl: false } } };

function fakeState(batches: number[][][], loopback = false) {
  let requested = 0;
  const next = vi.fn(async () => {
    const data = batches[requested++];
    return { done: data === undefined, value: { id: 'q', columns: [{ name: 'v', type: 'integer' }], data: data ?? [] } };
  });
  const clientConfig: { headers?: Record<string, string> } = { headers: { 'X-Trino-User': 'u' } };
  const state = { loopback, client: { query: async () => ({ next }), client: { clientConfig } } } as unknown as TrinoRuntimeState;
  return { state, next, clientConfig };
}

const stream = (state: TrinoRuntimeState, maxRows: number) => streamTrinoQuery({
  state, connection, cancelQuery: async () => undefined, request: { kind: 'stream', sql: 'SELECT v', pageSize: 2, maxRows },
});

describe('Trino statement protocol', () => {
  it('asks again to cancel when the connection fails, but not when the server answers', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn(async () => ({ id: 'q' })).mockRejectedValueOnce(new Error('socket hang up')).mockRejectedValueOnce(new Error('read ECONNRESET'));
      const state = { client: { cancel } } as unknown as TrinoRuntimeState;
      const cancelled = cancelTrinoQuery(state, 'q');
      await vi.runAllTimersAsync();
      await cancelled;
      expect(cancel).toHaveBeenCalledTimes(3);

      cancel.mockClear().mockRejectedValueOnce(Object.assign(new Error('403'), { response: { status: 403 } }));
      await expect(cancelTrinoQuery(state, 'q')).rejects.toThrow('403');
      expect(cancel).toHaveBeenCalledTimes(1);

      cancel.mockReset().mockRejectedValue(new Error('connect ECONNREFUSED'));
      const refused = expect(cancelTrinoQuery(state, 'q')).rejects.toThrow('ECONNREFUSED');
      await vi.runAllTimersAsync();
      await refused;
      expect(cancel).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('connects once the server has taken a statement, and reads its result without being waited for', async () => {
    const agents = { httpAgent: { destroy: vi.fn() }, httpsAgent: { destroy: vi.fn() } };
    let answer!: (result: unknown) => void;
    const next = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; })).mockResolvedValueOnce({ done: true, value: { id: 'q' } });
    const query = vi.fn(async () => ({ next }));
    const state = { ...agents, connection, client: { query, client: { clientConfig: {} } } } as unknown as TrinoRuntimeState;
    await runConnectCheck(state, 5);
    expect(next).toHaveBeenCalledTimes(1);
    answer({ done: false, value: { id: 'q' } });
    await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(2));

    // A result that cannot be read does not surface here, and testing a connection still waits for it.
    next.mockRejectedValueOnce(new Error('gone'));
    await runConnectCheck(state, 5);
    next.mockRejectedValueOnce(new Error('gone'));
    await expect(runHealthCheck(state, 5)).rejects.toThrow('gone');

    query.mockRejectedValueOnce(new Error('Request failed with status code 401'));
    await expect(runConnectCheck(state, 5)).rejects.toThrow('401');
  });

  it('asks for one result ahead of the rows being consumed, never two', async () => {
    const { state, next } = fakeState([[[1], [2], [3], [4]], [[5]], [[6]]]);
    const pages = stream(state, 100);
    await pages.next();
    expect(next).toHaveBeenCalledTimes(2);
    const rows = [];
    for await (const page of pages) rows.push(...page.rows);
    expect(rows).toEqual([[3], [4], [5], [6]]);
  });

  it('hands wide rows over before a page is full, without losing the last-page mark', async () => {
    const wide = 'x'.repeat(100 * 1024);
    const pagesOf = async (...batches: string[][]) => {
      const results = batches.map((data) => parseTrinoResponse(JSON.stringify({ id: 'q', columns: [{ name: 'v', type: 'varchar' }], data: data.map((v) => [v]) })));
      let requested = 0;
      const next = async () => ({ done: requested === results.length - 1, value: results[requested++] });
      const state = { client: { query: async () => ({ next }), client: { clientConfig: {} } } } as unknown as TrinoRuntimeState;
      const pages = [];
      for await (const page of streamTrinoQuery({
        state, connection, cancelQuery: async () => undefined, request: { kind: 'stream', sql: 'SELECT v', pageSize: 100 },
      })) pages.push([page.pageNumber, page.rows.length, page.isLast]);
      return pages;
    };
    expect(await pagesOf([wide, wide, wide, wide], ['a', 'b'], [])).toEqual([[0, 3, false], [1, 3, true]]);
    // Handed over at the end of the last response that has rows.
    expect(await pagesOf([wide, wide, wide], [])).toEqual([[0, 3, true]]);
  });

  it('cancels the query on the server when left early, and only then', async () => {
    const cancelQuery = vi.fn(async () => undefined);
    const open = () => streamTrinoQuery({
      state: fakeState([[[1], [2], [3], [4]], [[5]]]).state, connection, cancelQuery, request: { kind: 'stream', sql: 'SELECT v', pageSize: 2 },
    });
    for await (const page of open()) expect(page.rows.length).toBeGreaterThan(0);
    expect(cancelQuery).not.toHaveBeenCalled();
    const left = open();
    await left.next();
    await left.return(undefined);
    expect(cancelQuery).toHaveBeenCalledExactlyOnceWith('q');
  });

  it('does not ask ahead once the row limit is exceeded', async () => {
    const { state, next } = fakeState([[[1], [2], [3], [4]], [[5]]]);
    const pages = stream(state, 3);
    await pages.next();
    expect(next).toHaveBeenCalledTimes(1);
    await pages.return(undefined);
  });

  it('turns compression off only for a loopback server that answers like a local one', () => {
    const remote = fakeState([]);
    negotiateEncoding(remote.state, 1);
    const tunnel = fakeState([], true);
    negotiateEncoding(tunnel.state, 40);
    const local = fakeState([], true);
    negotiateEncoding(local.state, 1);
    expect(remote.clientConfig.headers).not.toHaveProperty('Accept-Encoding');
    expect(tunnel.clientConfig.headers).not.toHaveProperty('Accept-Encoding');
    expect(local.clientConfig.headers).toEqual({ 'X-Trino-User': 'u', 'Accept-Encoding': 'identity' });
  });

  it('goes back to compression when a page arrives slowly', async () => {
    const local = fakeState([], true);
    negotiateEncoding(local.state, 1);
    compressIfSlow(local.state, Promise.resolve());
    await Promise.resolve();
    expect(local.clientConfig.headers).toHaveProperty('Accept-Encoding');
    const slow = new Promise((resolve) => setTimeout(resolve, 60));
    compressIfSlow(local.state, slow);
    await slow;
    expect(local.clientConfig.headers).toEqual({ 'X-Trino-User': 'u' });
  });

  it('keeps long integers exact without touching strings or fractions', () => {
    expect(parseTrinoResponse(String.raw`{"data":[[-9223372036854775808,0.1234567890123456,1.234567890123456E-19,"a \" ,9223372036854775807",[1234567890123456,18446744073709551615]]]}`))
      .toEqual({ data: [['-9223372036854775808', 0.1234567890123456, 1.234567890123456e-19, 'a " ,9223372036854775807', [1234567890123456, '18446744073709551615']]] });
  });

  it('removes one trailing statement terminator and nothing inside strings or comments', () => {
    const cases: [string, string][] = [
      ['SELECT 1;', 'SELECT 1'],
      ['SELECT 1 ; \n', 'SELECT 1'],
      ['SELECT 1; -- done;', 'SELECT 1 -- done;'],
      ["SELECT ';' /* ; */;", "SELECT ';' /* ; */"],
      ['SELECT 1 -- ;', 'SELECT 1 -- ;'],
      ['SELECT 1 /* ; */', 'SELECT 1 /* ; */'],
      ["SELECT 'it''s;'", "SELECT 'it''s;'"],
      ['SELECT ";" FROM t', 'SELECT ";" FROM t'],
      ["SELECT ';", "SELECT ';"],
      ['SELECT 1;;', 'SELECT 1;'],
      ['SELECT 1; SELECT 2', 'SELECT 1; SELECT 2'],
    ];
    for (const [sql, expected] of cases) expect(stripTrailingSemicolon(sql)).toBe(expected);
  });
});
