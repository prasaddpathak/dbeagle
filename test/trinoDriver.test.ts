import { beforeEach, describe, expect, it, vi } from 'vitest';

type MockQueryResult = {
  id: string;
  columns?: { name: string; type: string }[];
  data?: unknown[][];
  stats?: {
    processedRows: number;
    processedBytes: number;
    physicalInputBytes: number;
    elapsedTimeMillis: number;
    wallTimeMillis: number;
  };
  error?: {
    errorName: string;
    message: string;
  };
};

type WireResponse = MockQueryResult & { readonly continues: boolean };

type QueryPlan = {
  readonly expectedSql: string;
  readonly steps?: Array<IteratorResult<MockQueryResult>>;
  /** Wire responses in arrival order, starting with the POST /v1/statement answer. */
  readonly wire?: readonly WireResponse[];
};

const createdClients: Array<{ options: Record<string, unknown>; client: Record<string, unknown> }> = [];
const queryPlans: QueryPlan[] = [];
const queryMock = vi.fn(async (query: { query: string }) => {
  const plan = queryPlans.shift();
  if (!plan) {
    throw new Error(`No query plan was queued for SQL: ${query.query}`);
  }

  expect(query.query).toContain(plan.expectedSql);

  if (plan.wire) {
    // Mirrors trino-client 0.2.9 exactly: the submission response sits on
    // `iter.queryResult` and is never yielded; each continuation is yielded
    // once with done: false; the final response is then returned a second
    // time, unchanged, with done: true.
    let current: WireResponse = plan.wire[0]!;
    let index = 0;
    const iterator: { iter: { queryResult: WireResponse }; next: () => Promise<IteratorResult<WireResponse>> } = {
      iter: { queryResult: current },
      next: async () => {
        if (!current.continues) return { value: current, done: true };
        index += 1;
        current = plan.wire![index]!;
        if ((current.data?.length ?? 0) === 0 && current.continues) return iterator.next();
        return { value: current, done: false };
      },
    };
    return iterator;
  }
  const steps = [...(plan.steps ?? [])];
  return {
    next: vi.fn(async () => steps.shift() ?? { done: true, value: undefined }),
  };
});
const cancelMock = vi.fn(async (queryId: string) => ({ id: queryId }));

vi.mock('trino-client', () => {
  class BasicAuth {
    readonly type = 'basic';

    constructor(
      readonly username: string,
      readonly password?: string,
    ) {}
  }

  return {
    BasicAuth,
    Trino: {
      create: vi.fn((options: Record<string, unknown>) => {
        const client = {
          query: queryMock,
          cancel: cancelMock,
          client: {
            clientConfig: {},
          },
        };

        createdClients.push({ options, client });
        return client;
      }),
    },
  };
});

function createConnectionConfig(overrides: Partial<import('../src/drivers/interfaces').ConnectionConfig> = {}) {
  return {
    id: 'connection-1',
    name: 'Local Trino',
    driver: 'trino' as const,
    settings: {
      host: 'trino.example.com',
      port: 8080,
      user: 'analyst',
      ssl: false,
      headers: {
        'x-dbeagle-test': '1',
      },
      properties: {
        query_max_run_time: '5m',
      },
    },
    password: 'secret',
    ...overrides,
  };
}

function createResult(
  id: string,
  rows: unknown[][],
  overrides: Partial<MockQueryResult> = {},
): MockQueryResult {
  return {
    id,
    columns: [{ name: 'value', type: 'bigint' }],
    data: rows,
    stats: {
      processedRows: rows.length,
      processedBytes: rows.length * 8,
      physicalInputBytes: rows.length * 8,
      elapsedTimeMillis: 25,
      wallTimeMillis: 25,
    },
    ...overrides,
  };
}

function queueHealthCheck(): void {
  queryPlans.push({
    expectedSql: 'SELECT 1 AS dbeagle_healthcheck',
    steps: [{ done: true, value: createResult('healthcheck', [[1]]) }],
  });
}

describe('TrinoDriver', () => {
  beforeEach(() => {
    createdClients.length = 0;
    queryPlans.length = 0;
    queryMock.mockClear();
    cancelMock.mockClear();
    vi.useRealTimers();
  });

  it('creates keep-alive clients and infers basic auth from a saved password', async () => {
    queueHealthCheck();
    const { TrinoDriver } = await import('../src/drivers/trinoDriver');
    const driver = new TrinoDriver();

    const connection = await driver.connect(createConnectionConfig());

    expect(connection.id).toBe('connection-1');
    expect(createdClients).toHaveLength(1);
    expect(createdClients[0]?.options.server).toBe('http://trino.example.com:8080');
    expect(createdClients[0]?.options.extraHeaders).toEqual({ 'x-dbeagle-test': '1' });
    expect(createdClients[0]?.options.auth).toMatchObject({
      type: 'basic',
      username: 'analyst',
      password: 'secret',
    });
    expect(
      (createdClients[0]?.client.client.clientConfig.httpAgent as { options: { keepAlive: boolean } }).options.keepAlive,
    ).toBe(true);
    expect(
      (createdClients[0]?.client.client.clientConfig.httpsAgent as { options: { keepAlive: boolean } }).options.keepAlive,
    ).toBe(true);
  });

  it('passes TLS verification overrides into the Trino runtime config', async () => {
    queueHealthCheck();
    const { TrinoDriver } = await import('../src/drivers/trinoDriver');
    const driver = new TrinoDriver();

    await driver.connect(
      createConnectionConfig({
        settings: {
          host: 'trino.example.com',
          port: 8443,
          user: 'analyst',
          ssl: true,
          verifyServerCertificate: false,
          headers: {
            'x-dbeagle-test': '1',
          },
          properties: {
            query_max_run_time: '5m',
          },
        },
      }),
    );

    expect(createdClients[0]?.options.server).toBe('https://trino.example.com:8443');
    expect(createdClients[0]?.options.ssl).toEqual({
      rejectUnauthorized: false,
    });
  });

  it('reports useful connection details after a successful health check', async () => {
    queueHealthCheck();
    const { TrinoDriver } = await import('../src/drivers/trinoDriver');
    const driver = new TrinoDriver();

    await expect(
      driver.testConnection(
        createConnectionConfig({
          settings: {
            host: 'trino.example.com',
            port: 8080,
            catalog: 'dbeagle',
            schema: 'demo',
            user: 'dbeagle',
            ssl: false,
            headers: {
              'x-dbeagle-test': '1',
            },
            properties: {
              query_max_run_time: '5m',
            },
          },
        }),
      ),
    ).resolves.toEqual({
      ok: true,
      message: 'Connection verified. Trino is reachable at http://trino.example.com:8080 as dbeagle with default context dbeagle.demo.',
    });
  });

  it('truncates bounded queries and cancels the upstream Trino query once the limit is reached', async () => {
    queueHealthCheck();
    queryPlans.push({
      expectedSql: 'SELECT value FROM sample',
      steps: [
        {
          done: false,
          value: createResult('query-1', [[1], [2], [3]]),
        },
      ],
    });

    const { TrinoDriver } = await import('../src/drivers/trinoDriver');
    const driver = new TrinoDriver();
    const connection = await driver.connect(createConnectionConfig());
    const result = await driver.execute(connection, {
      kind: 'bounded',
      sql: 'SELECT value FROM sample',
      rowLimit: 2,
      purpose: 'metadata',
    });

    expect(result.rows).toEqual([[1], [2]]);
    expect(result.truncated).toBe(true);
    expect(cancelMock).toHaveBeenCalledWith('query-1');
  });

  it('streams Trino results into fixed-size pages and marks the last page', async () => {
    queueHealthCheck();
    queryPlans.push({
      expectedSql: 'SELECT value FROM sample_stream',
      steps: [
        {
          done: false,
          value: createResult('query-2', [[1], [2]]),
        },
        {
          done: false,
          value: createResult('query-2', [[3]]),
        },
        {
          done: true,
          value: createResult('query-2', [[4]]),
        },
      ],
    });

    const { TrinoDriver } = await import('../src/drivers/trinoDriver');
    const driver = new TrinoDriver();
    const connection = await driver.connect(createConnectionConfig());
    const pages = [];

    for await (const page of driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT value FROM sample_stream',
      pageSize: 2,
    })) {
      pages.push(page);
    }

    expect(pages).toHaveLength(2);
    expect(pages[0]?.rows).toEqual([[1], [2]]);
    expect(pages[0]?.isLast).toBe(false);
    expect(pages[1]?.rows).toEqual([[3], [4]]);
    expect(pages[1]?.isLast).toBe(true);
  });

  it('keeps the rows of the submission response instead of dropping them', async () => {
    queueHealthCheck();
    queryPlans.push({
      expectedSql: 'SELECT value FROM sample_wire',
      wire: [
        { ...createResult('query-wire-1', [[1], [2]]), continues: true },
        { ...createResult('query-wire-1', [[3]]), continues: false },
      ],
    });

    const { TrinoDriver } = await import('../src/drivers/trinoDriver');
    const driver = new TrinoDriver();
    const connection = await driver.connect(createConnectionConfig());
    const rows: unknown[][] = [];
    for await (const page of driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT value FROM sample_wire',
      pageSize: 100,
    })) {
      rows.push(...page.rows);
    }
    expect(rows).toEqual([[1], [2], [3]]);
  });

  it('reads the final Trino response once although trino-client returns it twice', async () => {
    queueHealthCheck();
    queryPlans.push({
      expectedSql: 'SELECT value FROM sample_double',
      wire: [
        { ...createResult('query-wire-2', [[1]]), continues: true },
        { ...createResult('query-wire-2', [[2]]), continues: false },
      ],
    });

    const { TrinoDriver } = await import('../src/drivers/trinoDriver');
    const driver = new TrinoDriver();
    const connection = await driver.connect(createConnectionConfig());
    const rows: unknown[][] = [];
    for await (const page of driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT value FROM sample_double',
      pageSize: 100,
    })) {
      rows.push(...page.rows);
    }
    expect(rows).toEqual([[1], [2]]);
  });

  it('keeps terminal execution stats on the last streamed page when the final Trino payload has no rows', async () => {
    queueHealthCheck();
    queryPlans.push({
      expectedSql: 'SELECT value FROM sample_terminal_stats',
      steps: [
        {
          done: false,
          value: createResult('query-3', [[1], [2]], {
            stats: {
              processedRows: 2,
              processedBytes: 16,
              physicalInputBytes: 16,
              elapsedTimeMillis: 15,
              wallTimeMillis: 15,
            },
          }),
        },
        {
          done: true,
          value: createResult('query-3', [], {
            stats: {
              processedRows: 2,
              processedBytes: 16,
              physicalInputBytes: 16,
              elapsedTimeMillis: 42,
              wallTimeMillis: 42,
            },
          }),
        },
      ],
    });

    const { TrinoDriver } = await import('../src/drivers/trinoDriver');
    const driver = new TrinoDriver();
    const connection = await driver.connect(createConnectionConfig());
    const pages = [];

    for await (const page of driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT value FROM sample_terminal_stats',
      pageSize: 2,
    })) {
      pages.push(page);
    }

    expect(pages).toHaveLength(1);
    expect(pages[0]?.isLast).toBe(true);
    expect(pages[0]?.stats).toEqual({
      rowCount: 2,
      executionTimeMs: 42,
      bytesRead: 16,
    });
  });

  it('maps schema metadata through information_schema queries', async () => {
    queueHealthCheck();
    queryPlans.push({
      expectedSql: 'SHOW CATALOGS',
      steps: [{ done: true, value: createResult('catalogs', [['system'], ['tpch']]) }],
    });
    queryPlans.push({
      expectedSql: '.information_schema.schemata',
      steps: [{ done: true, value: createResult('schemas', [['information_schema'], ['tiny']]) }],
    });
    queryPlans.push({
      expectedSql: '.information_schema.tables',
      steps: [{ done: true, value: createResult('tables', [['orders', 'BASE TABLE'], ['nation_view', 'VIEW']]) }],
    });
    queryPlans.push({
      expectedSql: '.information_schema.columns',
      steps: [{ done: true, value: createResult('columns', [['orderkey', 'bigint', 'YES']]) }],
    });

    const { TrinoDriver } = await import('../src/drivers/trinoDriver');
    const driver = new TrinoDriver();
    const connection = await driver.connect(createConnectionConfig());

    await expect(driver.getCatalogs(connection)).resolves.toEqual([{ name: 'system' }, { name: 'tpch' }]);
    await expect(driver.getSchemas(connection, 'system')).resolves.toEqual([
      { catalog: 'system', name: 'information_schema' },
      { catalog: 'system', name: 'tiny' },
    ]);
    await expect(driver.getTables(connection, 'system', 'tiny')).resolves.toEqual([
      { catalog: 'system', schema: 'tiny', name: 'orders', type: 'table' },
      { catalog: 'system', schema: 'tiny', name: 'nation_view', type: 'view' },
    ]);
    await expect(driver.getColumns(connection, 'system', 'tiny', 'orders')).resolves.toEqual([
      {
        catalog: 'system',
        schema: 'tiny',
        table: 'orders',
        name: 'orderkey',
        type: 'bigint',
        nullable: true,
      },
    ]);
  });

  it('fails health checks with a timeout when the Trino client never resolves', async () => {
    vi.useFakeTimers();
    queryMock.mockImplementationOnce(() => new Promise(() => undefined));

    const { TrinoDriver } = await import('../src/drivers/trinoDriver');
    const driver = new TrinoDriver();
    const resultPromise = driver.testConnection(
      createConnectionConfig({
        settings: {
          host: 'trino.example.com',
          port: 8080,
          user: 'analyst',
          ssl: false,
          headers: {
            'x-dbeagle-test': '1',
          },
          properties: {
            query_max_run_time: '5m',
          },
          timeoutSeconds: 1,
        },
      }),
    );

    await vi.advanceTimersByTimeAsync(1000);

    await expect(resultPromise).resolves.toEqual({
      ok: false,
      message: 'The Trino query exceeded the configured timeout of 1 seconds.',
    });
  });
});
