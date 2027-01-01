import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

type MockRequestErrorOptions = {
  readonly code?: string;
  readonly lineNumber?: number;
};

type MockColumn = {
  readonly name: string;
  readonly typeName?: string;
};

type MockResultSet = {
  readonly columns?: readonly MockColumn[];
  readonly rows?: readonly (readonly unknown[])[];
};

type MockRequestPlan = {
  readonly expectedSql: string | RegExp;
  readonly resultSets?: readonly MockResultSet[];
  readonly error?: Error;
  readonly hang?: boolean;
  readonly deferCompletion?: boolean;
};

type MockConnectionPlan = {
  readonly connectError?: Error;
  readonly requests: readonly MockRequestPlan[];
};

function textMatches(text: string, expected: string | RegExp): boolean {
  return typeof expected === 'string' ? text.includes(expected) : expected.test(text);
}

const connectionConfigs: Record<string, unknown>[] = [];
const connectionPlans: MockConnectionPlan[] = [];
const cancelCalls: number[] = [];

class MockConnectionError extends Error {
  code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

class MockRequestError extends Error {
  code?: string;
  lineNumber?: number;

  constructor(message: string, options: MockRequestErrorOptions = {}) {
    super(message);
    this.code = options.code;
    this.lineNumber = options.lineNumber;
  }
}

class MockRequest extends EventEmitter {
  timeout = 0;
  connection: MockConnection | undefined;
  private paused = false;
  private resumeWaiter: (() => void) | undefined;
  private pendingReject: ((reason: unknown) => void) | undefined;
  private pendingFailure: Error | undefined;

  constructor(
    readonly sql: string,
    readonly callback: (error: Error | null | undefined, rowCount?: number, rows?: unknown) => void,
  ) {
    super();
  }

  setTimeout(timeout: number): void {
    this.timeout = timeout;
  }

  pause(): void {
    this.paused = true;
    this.emit('pause');
  }

  resume(): void {
    this.paused = false;
    this.emit('resume');
    this.resumeWaiter?.();
    this.resumeWaiter = undefined;
  }

  cancel(): void {
    this.emit('cancel');
    this.connection?.cancel();
  }

  fail(error: Error): void {
    if (!this.pendingReject) {
      this.pendingFailure = error;
      return;
    }

    const reject = this.pendingReject;
    this.pendingReject = undefined;
    reject(error);
  }

  async run(plan: MockRequestPlan): Promise<void> {
    try {
      if (!textMatches(this.sql, plan.expectedSql)) {
        throw new Error(`Unexpected SQL.\nExpected: ${String(plan.expectedSql)}\nReceived: ${this.sql}`);
      }

      if (plan.error) {
        throw plan.error;
      }

      if (plan.hang) {
        if (this.pendingFailure) {
          throw this.pendingFailure;
        }

        await new Promise<never>((_resolve, reject) => {
          this.pendingReject = reject;
          if (this.pendingFailure) {
            const failure = this.pendingFailure;
            this.pendingFailure = undefined;
            reject(failure);
          }
        });
        return;
      }

      let totalRows = 0;
      for (const resultSet of plan.resultSets ?? [{ columns: [], rows: [] }]) {
        const columns = resultSet.columns ?? [];
        this.emit(
          'columnMetadata',
          columns.map((column) => ({
            colName: column.name,
            type: {
              name: column.typeName,
            },
          })),
        );

        for (const row of resultSet.rows ?? []) {
          if (this.paused) {
            await new Promise<void>((resolve) => {
              this.resumeWaiter = resolve;
            });
          }

          totalRows += 1;
          this.emit(
            'row',
            row.map((value, index) => ({
              value,
              metadata: {
                type: {
                  name: columns[index]?.typeName,
                },
              },
            })),
          );
        }
      }

      if (plan.deferCompletion) {
        if (this.pendingFailure) {
          throw this.pendingFailure;
        }

        await new Promise<never>((_resolve, reject) => {
          this.pendingReject = reject;
          if (this.pendingFailure) {
            const failure = this.pendingFailure;
            this.pendingFailure = undefined;
            reject(failure);
          }
        });
        return;
      }

      this.callback(undefined, totalRows);
      this.emit('requestCompleted');
    } catch (error) {
      const requestError = error as Error;
      this.emit('error', requestError);
      this.callback(requestError);
      this.emit('requestCompleted');
    }
  }
}

class MockConnection extends EventEmitter {
  private readonly requestPlans: MockRequestPlan[];
  private activeRequest: MockRequest | undefined;
  private readonly plan: MockConnectionPlan;
  private readonly identifier: number;

  constructor(config: Record<string, unknown>) {
    super();
    connectionConfigs.push(config);
    this.plan = connectionPlans.shift() ?? { requests: [] };
    this.requestPlans = [...this.plan.requests];
    this.identifier = connectionConfigs.length;
  }

  connect(callback?: (error?: Error) => void): void {
    callback?.(this.plan.connectError);
  }

  execSql(request: MockRequest): void {
    if (this.activeRequest) {
      throw new Error('The connection already has an active SQL Server request.');
    }

    const plan = this.requestPlans.shift();
    if (!plan) {
      throw new Error(`No request plan was queued for SQL: ${request.sql}`);
    }

    request.connection = this;
    this.activeRequest = request;
    void request.run(plan).finally(() => {
      if (this.activeRequest === request) {
        this.activeRequest = undefined;
      }
    });
  }

  cancel(): boolean {
    cancelCalls.push(this.identifier);
    this.activeRequest?.fail(new MockRequestError('Canceled.', { code: 'ECANCEL' }));
    return true;
  }

  close(): void {
    this.emit('end');
  }
}

vi.mock('tedious', () => ({
  Connection: MockConnection,
  Request: MockRequest,
  ConnectionError: MockConnectionError,
  RequestError: MockRequestError,
}));

function createConnectionConfig(
  overrides: Partial<import('../src/drivers/interfaces').ConnectionConfig> = {},
) {
  return {
    id: 'mssql-1',
    name: 'Warehouse SQL Server',
    driver: 'mssql' as const,
    settings: {
      host: 'sql.example.com',
      port: 1433,
      database: 'warehouse',
      schema: 'analytics',
      user: 'reader',
      ssl: true,
      timeoutSeconds: 45,
      trustServerCertificate: false,
    },
    password: 'secret',
    ...overrides,
  };
}

function queueHealthCheck(database = 'warehouse', schema = 'analytics'): void {
  connectionPlans.push({
    requests: [
      {
        expectedSql: 'SELECT DB_NAME() AS database_name',
        resultSets: [
          {
            columns: [
              { name: 'database_name', typeName: 'NVARCHAR' },
              { name: 'schema_name', typeName: 'NVARCHAR' },
            ],
            rows: [[database, 'dbo']],
          },
        ],
      },
      {
        expectedSql: `FROM [${database}].information_schema.schemata`,
        resultSets: [
          {
            columns: [{ name: 'schema_name', typeName: 'NVARCHAR' }],
            rows: [[schema]],
          },
        ],
      },
    ],
  });
}

describe('MssqlDriver', () => {
  beforeEach(() => {
    connectionConfigs.length = 0;
    connectionPlans.length = 0;
    cancelCalls.length = 0;
  });

  it('preserves scalar and object row payloads in the shared row normalizer', async () => {
    const { toQueryRow } = await import('../src/drivers/mssql/shared');

    expect(toQueryRow('value')).toEqual(['value']);
    expect(
      toQueryRow({
        order_id: { value: 7 },
        status: { value: 'paid' },
      }),
    ).toEqual([7, 'paid']);
    expect(toQueryRow([{ value: 1 }, { value: 'ready' }])).toEqual([1, 'ready']);
  });

  it('honors the configured TLS certificate validation mode', async () => {
    queueHealthCheck();

    const { MssqlDriver } = await import('../src/drivers/mssqlDriver');
    const driver = new MssqlDriver();
    const connection = await driver.connect(
      createConnectionConfig({
        settings: {
          ...createConnectionConfig().settings,
          trustServerCertificate: true,
        },
      }),
    );

    expect(connection.id).toBe('mssql-1');
    expect(connectionConfigs).toHaveLength(1);
    expect(connectionConfigs[0]).toMatchObject({
      server: 'sql.example.com',
      authentication: {
        type: 'default',
        options: {
          userName: 'reader',
          password: 'secret',
        },
      },
      options: {
        port: 1433,
        database: 'warehouse',
        encrypt: true,
        trustServerCertificate: true,
        serverName: 'sql.example.com',
        connectTimeout: 45_000,
        requestTimeout: 45_000,
        rowCollectionOnDone: false,
        rowCollectionOnRequestCompletion: false,
        useColumnNames: false,
        appName: 'dbeagle',
      },
    });
  });

  it('limits runtime pool growth with the configured max pooled connections', async () => {
    queueHealthCheck();
    connectionPlans[0]?.requests.push(
      {
        expectedSql: 'SELECT value FROM stream_one',
        hang: true,
      },
      {
        expectedSql: 'SELECT value FROM stream_three',
        resultSets: [
          {
            columns: [{ name: 'value', typeName: 'INT' }],
            rows: [[3]],
          },
        ],
      },
    );
    connectionPlans.push({
      requests: [
        {
          expectedSql: 'SELECT value FROM stream_two',
          hang: true,
        },
      ],
    });

    const { MssqlDriver } = await import('../src/drivers/mssqlDriver');
    const driver = new MssqlDriver();
    const connection = await driver.connect(
      createConnectionConfig({
        settings: {
          ...createConnectionConfig().settings,
          maxPoolSize: 2,
        },
      }),
    );

    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const firstIterator = driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT value FROM stream_one',
      pageSize: 10,
      abortSignal: firstAbort.signal,
    })[Symbol.asyncIterator]();
    const secondIterator = driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT value FROM stream_two',
      pageSize: 10,
      abortSignal: secondAbort.signal,
    })[Symbol.asyncIterator]();
    const thirdIterator = driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT value FROM stream_three',
      pageSize: 10,
    })[Symbol.asyncIterator]();

    const firstNext = firstIterator.next();
    const secondNext = secondIterator.next();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(connectionConfigs).toHaveLength(2);

    const thirdNext = thirdIterator.next();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(connectionConfigs).toHaveLength(2);

    firstAbort.abort();
    await expect(firstNext).rejects.toThrow('The SQL Server query was cancelled.');
    await expect(thirdNext).resolves.toMatchObject({
      done: false,
      value: {
        rows: [[3]],
      },
    });

    secondAbort.abort();
    await expect(secondNext).rejects.toThrow('The SQL Server query was cancelled.');
  });

  it('reports useful connection details after a successful health check', async () => {
    queueHealthCheck();

    const { MssqlDriver } = await import('../src/drivers/mssqlDriver');
    const driver = new MssqlDriver();

    await expect(driver.testConnection(createConnectionConfig())).resolves.toEqual({
      ok: true,
      message:
        'Connection verified. SQL Server is reachable at sql.example.com:1433 as reader in database warehouse with default schema analytics.',
    });
  });

  it('streams SQL Server results into fixed-size pages and marks the last page', async () => {
    queueHealthCheck();
    connectionPlans[0]?.requests.push({
      expectedSql: 'SELECT value FROM sample_stream',
      resultSets: [
        {
          columns: [{ name: 'value', typeName: 'INT' }],
          rows: [[1], [2], [3]],
        },
      ],
    });

    const { MssqlDriver } = await import('../src/drivers/mssqlDriver');
    const driver = new MssqlDriver();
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
    expect(pages[0]).toMatchObject({
      columns: [{ name: 'value', type: 'int' }],
      rows: [[1], [2]],
      pageNumber: 0,
      isLast: false,
    });
    expect(pages[1]).toMatchObject({
      rows: [[3]],
      pageNumber: 1,
      isLast: true,
    });
  });

  it('ends a page of wide rows by size', async () => {
    queueHealthCheck();
    connectionPlans[0]?.requests.push({
      expectedSql: 'SELECT value FROM sample_wide',
      resultSets: [{ columns: [{ name: 'value', typeName: 'NVarChar' }], rows: Array.from({ length: 7 }, () => ['x'.repeat(100 * 1024)]) }],
    });

    const { MssqlDriver } = await import('../src/drivers/mssqlDriver');
    const driver = new MssqlDriver();
    const connection = await driver.connect(createConnectionConfig());
    const pages = [];
    for await (const page of driver.stream(connection, { kind: 'stream', sql: 'SELECT value FROM sample_wide', pageSize: 100 })) {
      pages.push([page.rows.length, page.isLast]);
    }

    expect(pages).toEqual([[3, false], [3, false], [1, true]]);
  });

  it('maps schema metadata across multiple SQL Server databases', async () => {
    queueHealthCheck();
    connectionPlans[0]?.requests.push(
      {
        expectedSql: 'FROM sys.databases',
        resultSets: [
          {
            columns: [{ name: 'name', typeName: 'NVARCHAR' }],
            rows: [['master'], ['warehouse']],
          },
        ],
      },
      {
        expectedSql: 'FROM [warehouse].information_schema.schemata',
        resultSets: [
          {
            columns: [{ name: 'schema_name', typeName: 'NVARCHAR' }],
            rows: [['analytics'], ['dbo']],
          },
        ],
      },
      {
        expectedSql: 'FROM [warehouse].information_schema.tables',
        resultSets: [
          {
            columns: [
              { name: 'table_name', typeName: 'NVARCHAR' },
              { name: 'table_type', typeName: 'NVARCHAR' },
            ],
            rows: [['orders', 'BASE TABLE'], ['orders_view', 'VIEW']],
          },
        ],
      },
      {
        expectedSql: 'FROM [warehouse].information_schema.columns',
        resultSets: [
          {
            columns: [
              { name: 'table_name', typeName: 'NVARCHAR' },
              { name: 'column_name', typeName: 'NVARCHAR' },
              { name: 'data_type', typeName: 'NVARCHAR' },
              { name: 'is_nullable', typeName: 'NVARCHAR' },
            ],
            rows: [['orders', 'order_id', 'int', 'NO']],
          },
        ],
      },
      {
        expectedSql: "AND table_name = N'orders'",
        resultSets: [
          {
            columns: [
              { name: 'column_name', typeName: 'NVARCHAR' },
              { name: 'data_type', typeName: 'NVARCHAR' },
              { name: 'is_nullable', typeName: 'NVARCHAR' },
            ],
            rows: [['order_id', 'int', 'NO']],
          },
        ],
      },
    );

    const { MssqlDriver } = await import('../src/drivers/mssqlDriver');
    const driver = new MssqlDriver();
    const connection = await driver.connect(createConnectionConfig());

    await expect(driver.getCatalogs(connection)).resolves.toEqual([{ name: 'master' }, { name: 'warehouse' }]);
    await expect(driver.getSchemas(connection, 'warehouse')).resolves.toEqual([
      { catalog: 'warehouse', name: 'analytics' },
      { catalog: 'warehouse', name: 'dbo' },
    ]);
    await expect(driver.getTables(connection, 'warehouse', 'analytics')).resolves.toEqual([
      { catalog: 'warehouse', schema: 'analytics', name: 'orders', type: 'table' },
      { catalog: 'warehouse', schema: 'analytics', name: 'orders_view', type: 'view' },
    ]);
    await expect(driver.getSchemaColumns(connection, 'warehouse', 'analytics')).resolves.toEqual([
      {
        catalog: 'warehouse',
        schema: 'analytics',
        table: 'orders',
        name: 'order_id',
        type: 'int',
        nullable: false,
      },
    ]);
    await expect(driver.getColumns(connection, 'warehouse', 'analytics', 'orders')).resolves.toEqual([
      {
        catalog: 'warehouse',
        schema: 'analytics',
        table: 'orders',
        name: 'order_id',
        type: 'int',
        nullable: false,
      },
    ]);
  });

  it('maps timeout failures into the shared timeout message', async () => {
    queueHealthCheck();
    connectionPlans[0]?.requests.push({
      expectedSql: 'SELECT value FROM slow_query',
      error: new MockRequestError('Timeout: Request failed to complete in 3000ms', {
        code: 'ETIMEOUT',
      }),
    });

    const { MssqlDriver } = await import('../src/drivers/mssqlDriver');
    const driver = new MssqlDriver();
    const connection = await driver.connect(createConnectionConfig());

    await expect(
      driver.execute(connection, {
        kind: 'bounded',
        sql: 'SELECT value FROM slow_query',
        rowLimit: 10,
        purpose: 'metadata',
        timeoutSeconds: 3,
      }),
    ).rejects.toThrow('The SQL Server query exceeded the configured timeout of 3 seconds.');
  });

  it('cancels in-flight streams through the active pooled connection', async () => {
    queueHealthCheck();
    connectionPlans[0]?.requests.push({
      expectedSql: 'SELECT value FROM slow_stream',
      hang: true,
    });

    const { MssqlDriver } = await import('../src/drivers/mssqlDriver');
    const driver = new MssqlDriver();
    const connection = await driver.connect(createConnectionConfig());
    const abortController = new AbortController();
    const iterator = driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT value FROM slow_stream',
      pageSize: 2,
      abortSignal: abortController.signal,
    })[Symbol.asyncIterator]();

    const sent = vi.spyOn(MockConnection.prototype, 'execSql');
    const nextPromise = iterator.next();
    await vi.waitFor(() => expect(sent).toHaveBeenCalled());
    sent.mockRestore();
    abortController.abort();

    await expect(nextPromise).rejects.toThrow('The SQL Server query was cancelled.');
    expect(cancelCalls).toEqual([1]);
  });

  it('waits for an early-exited stream to settle before reusing the pooled connection', async () => {
    queueHealthCheck();
    connectionPlans[0]?.requests.push(
      {
        expectedSql: 'SELECT value FROM busy_stream',
        deferCompletion: true,
        resultSets: [
          {
            columns: [{ name: 'value', typeName: 'INT' }],
            rows: [[1], [2]],
          },
        ],
      },
      {
        expectedSql: 'SELECT 42 AS answer',
        resultSets: [
          {
            columns: [{ name: 'answer', typeName: 'INT' }],
            rows: [[42]],
          },
        ],
      },
    );

    const { MssqlDriver } = await import('../src/drivers/mssqlDriver');
    const driver = new MssqlDriver();
    const connection = await driver.connect(createConnectionConfig());
    const iterator = driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT value FROM busy_stream',
      pageSize: 1,
    })[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: {
        rows: [[1]],
      },
    });
    await expect(iterator.return?.()).resolves.toEqual({
      done: true,
      value: undefined,
    });

    await expect(
      driver.execute(connection, {
        kind: 'bounded',
        sql: 'SELECT 42 AS answer',
        rowLimit: 10,
        purpose: 'metadata',
        timeoutSeconds: 5,
      }),
    ).resolves.toMatchObject({
      rows: [[42]],
    });
    expect(cancelCalls).toEqual([1]);
  });

  it('rejects multiple result sets until the shared runtime can surface them', async () => {
    queueHealthCheck();
    connectionPlans[0]?.requests.push({
      expectedSql: 'SELECT 1; SELECT 2',
      resultSets: [
        {
          columns: [{ name: 'value', typeName: 'INT' }],
          rows: [[1]],
        },
        {
          columns: [{ name: 'other_value', typeName: 'INT' }],
          rows: [[2]],
        },
      ],
    });

    const { MssqlDriver } = await import('../src/drivers/mssqlDriver');
    const driver = new MssqlDriver();
    const connection = await driver.connect(createConnectionConfig());

    await expect(
      driver.execute(connection, {
        kind: 'bounded',
        sql: 'SELECT 1; SELECT 2',
        rowLimit: 10,
        purpose: 'metadata',
        timeoutSeconds: 5,
      }),
    ).rejects.toThrow('SQL Server returned multiple result sets, which DBeagle does not support yet.');
  });

  it('rejects multiple result sets in the streaming path until the shared runtime can surface them', async () => {
    queueHealthCheck();
    connectionPlans[0]?.requests.push({
      expectedSql: 'SELECT 1; SELECT 2',
      resultSets: [
        {
          columns: [{ name: 'value', typeName: 'INT' }],
          rows: [[1]],
        },
        {
          columns: [{ name: 'other_value', typeName: 'INT' }],
          rows: [[2]],
        },
      ],
    });

    const { MssqlDriver } = await import('../src/drivers/mssqlDriver');
    const driver = new MssqlDriver();
    const connection = await driver.connect(createConnectionConfig());
    const iterator = driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT 1; SELECT 2',
      pageSize: 10,
    })[Symbol.asyncIterator]();

    await expect(iterator.next()).rejects.toThrow(
      'SQL Server returned multiple result sets, which DBeagle does not support yet.',
    );
  });

  it('finds nested request errors through standard cause chains', async () => {
    queueHealthCheck();
    connectionPlans[0]?.requests.push({
      expectedSql: 'SELECT value FROM wrapped_timeout',
      error: new Error('outer wrapper', {
        cause: new MockRequestError('Timeout: Request failed to complete in 3000ms', {
          code: 'ETIMEOUT',
        }),
      }),
    });

    const { MssqlDriver } = await import('../src/drivers/mssqlDriver');
    const driver = new MssqlDriver();
    const connection = await driver.connect(createConnectionConfig());

    await expect(
      driver.execute(connection, {
        kind: 'bounded',
        sql: 'SELECT value FROM wrapped_timeout',
        rowLimit: 10,
        purpose: 'metadata',
        timeoutSeconds: 3,
      }),
    ).rejects.toThrow('The SQL Server query exceeded the configured timeout of 3 seconds.');
  });
});
