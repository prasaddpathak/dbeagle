import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

type MockMySqlErrorOptions = {
  readonly code?: string;
  readonly errno?: number;
  readonly fatal?: boolean;
  readonly sqlMessage?: string;
};

type MockField = {
  readonly name: string;
  readonly typeName?: string;
};

type MockQueryPlan = {
  readonly expectedSql: string | RegExp;
  readonly expectedValues?: readonly unknown[];
  readonly fields?: readonly MockField[];
  readonly rows?: readonly (readonly unknown[])[];
  readonly streamRows?: readonly (readonly unknown[])[];
  readonly error?: Error;
  readonly hang?: boolean;
};

type MockPoolConnectionPlan = {
  readonly threadId: number;
  readonly queries: readonly MockQueryPlan[];
};

function textMatches(text: string, expected: string | RegExp): boolean {
  return typeof expected === 'string' ? text.includes(expected) : expected.test(text);
}

const poolConfigs: Record<string, unknown>[] = [];
const cancelConnectionConfigs: Record<string, unknown>[] = [];
const cancelStatements: string[] = [];
const poolConnectionPlans: MockPoolConnectionPlan[] = [];
const createdPoolConnections: MockPoolConnection[] = [];
const activeHangingQueries = new Set<MockQuery>();

class MockMySqlError extends Error {
  code?: string;
  errno?: number;
  fatal: boolean;
  sqlMessage?: string;

  constructor(message: string, options: MockMySqlErrorOptions = {}) {
    super(message);
    this.code = options.code;
    this.errno = options.errno;
    this.fatal = options.fatal ?? false;
    this.sqlMessage = options.sqlMessage;
  }
}

class MockQuery {
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  private pendingReject: ((reason: unknown) => void) | undefined;

  constructor(private readonly plan: MockQueryPlan) {}

  once(event: string, listener: (...args: unknown[]) => void): this {
    const wrappedListener = (...args: unknown[]) => {
      this.removeListener(event, wrappedListener);
      listener(...args);
    };

    const listeners = this.listeners.get(event) ?? [];
    listeners.push(wrappedListener);
    this.listeners.set(event, listeners);
    return this;
  }

  stream(): AsyncIterable<readonly unknown[]> {
    return {
      [Symbol.asyncIterator]: async function* (this: MockQuery) {
        if (this.plan.fields) {
          this.emit('fields', [...this.plan.fields]);
        }

        if (this.plan.hang) {
          activeHangingQueries.add(this);
          await new Promise<never>((_resolve, reject) => {
            this.pendingReject = reject;
          });
        }

        if (this.plan.error) {
          this.emit('error', this.plan.error);
          throw this.plan.error;
        }

        for (const row of this.plan.streamRows ?? []) {
          yield [...row];
        }

        this.emit('end');
      }.bind(this),
    };
  }

  startCallback(
    callback: (error: Error | null, result: unknown, fields: readonly MockField[]) => void,
  ): void {
    if (this.plan.error) {
      callback(this.plan.error, [], [...(this.plan.fields ?? [])]);
      return;
    }

    callback(null, [...(this.plan.rows ?? [])], [...(this.plan.fields ?? [])]);
  }

  fail(error: Error): void {
    if (!this.pendingReject) {
      return;
    }

    const reject = this.pendingReject;
    this.pendingReject = undefined;
    activeHangingQueries.delete(this);
    this.emit('error', error);
    reject(error);
  }

  private emit(event: string, ...args: unknown[]): void {
    const listeners = this.listeners.get(event) ?? [];
    for (const listener of listeners) {
      listener(...args);
    }
  }

  private removeListener(event: string, listener: (...args: unknown[]) => void): void {
    const listeners = this.listeners.get(event);
    if (!listeners) {
      return;
    }

    this.listeners.set(
      event,
      listeners.filter((candidate) => candidate !== listener),
    );
  }
}

class MockPoolConnection extends EventEmitter {
  readonly threadId: number;
  private readonly queries: MockQueryPlan[];
  released = false;
  destroyed = false;

  constructor(plan: MockPoolConnectionPlan) {
    super();
    this.threadId = plan.threadId;
    this.queries = [...plan.queries];
    createdPoolConnections.push(this);
  }

  query(
    options: string | { readonly sql: string; readonly values?: readonly unknown[] },
    callback?: (error: Error | null, result: unknown, fields: readonly MockField[]) => void,
  ): MockQuery {
    const sql = typeof options === 'string' ? options : options.sql;
    const values = typeof options === 'string' ? undefined : options.values;
    const plan = this.queries.shift();
    if (!plan) {
      throw new Error(`No query plan was queued for SQL: ${sql}`);
    }

    if (!textMatches(sql, plan.expectedSql)) {
      throw new Error(`Unexpected SQL.\nExpected: ${String(plan.expectedSql)}\nReceived: ${sql}`);
    }

    if (plan.expectedValues && JSON.stringify(values) !== JSON.stringify(plan.expectedValues)) {
      throw new Error(
        `Unexpected query values.\nExpected: ${JSON.stringify(plan.expectedValues)}\nReceived: ${JSON.stringify(values)}`,
      );
    }

    const query = new MockQuery(plan);
    if (callback) {
      query.startCallback(callback);
    }

    return query;
  }

  release(): void {
    this.released = true;
  }

  destroy(): void {
    this.destroyed = true;
  }
}

class MockPool {
  constructor(config: Record<string, unknown>) {
    poolConfigs.push(config);
  }

  getConnection(
    callback: (error: NodeJS.ErrnoException | null, connection: MockPoolConnection) => void,
  ): void {
    const plan = poolConnectionPlans.shift();
    if (!plan) {
      throw new Error('No pool connection plan was queued.');
    }

    callback(null, new MockPoolConnection(plan));
  }

  end(callback: (error: NodeJS.ErrnoException | null) => void): void {
    callback(null);
  }
}

class MockCancelConnection extends EventEmitter {
  constructor(config: Record<string, unknown>) {
    super();
    cancelConnectionConfigs.push(config);
  }

  connect(callback: (error: NodeJS.ErrnoException | null) => void): void {
    callback(null);
  }

  query(
    sql: string,
    callback: (error: Error | null, result: unknown, fields: readonly MockField[]) => void,
  ): void {
    cancelStatements.push(sql);

    for (const query of [...activeHangingQueries]) {
      query.fail(
        new MockMySqlError('Query execution was interrupted', {
          code: 'ER_QUERY_INTERRUPTED',
          errno: 1317,
          fatal: false,
        }),
      );
    }

    callback(null, { affectedRows: 0 }, []);
  }

  end(callback: (error: NodeJS.ErrnoException | null) => void): void {
    callback(null);
  }
}

vi.mock('mysql2', () => ({
  createPool: (config: Record<string, unknown>) => new MockPool(config),
  createConnection: (config: Record<string, unknown>) => new MockCancelConnection(config),
}));

function createConnectionConfig(
  overrides: Partial<import('../src/drivers/interfaces').ConnectionConfig> = {},
) {
  return {
    id: 'mysql-1',
    name: 'Warehouse MySQL',
    driver: 'mysql' as const,
    settings: {
      host: 'mysql.example.com',
      port: 3306,
      database: 'warehouse',
      user: 'reader',
      ssl: true,
      timeoutSeconds: 45,
    },
    password: 'secret',
    ...overrides,
  };
}

function queueHealthCheck(database: string | null = 'warehouse'): void {
  poolConnectionPlans.push({
    threadId: 101,
    queries: [
      {
        expectedSql: 'SELECT DATABASE() AS database_name',
        fields: [{ name: 'database_name', typeName: 'VAR_STRING' }],
        rows: database === null ? [[null]] : [[database]],
      },
    ],
  });
}

describe('MySqlDriver', () => {
  beforeEach(() => {
    poolConfigs.length = 0;
    cancelConnectionConfigs.length = 0;
    cancelStatements.length = 0;
    poolConnectionPlans.length = 0;
    createdPoolConnections.length = 0;
    activeHangingQueries.clear();
  });

  it('creates a pooled runtime with strict TLS and keep-alive enabled', async () => {
    queueHealthCheck();

    const { MySqlDriver } = await import('../src/drivers/mysqlDriver');
    const driver = new MySqlDriver();
    const connection = await driver.connect(createConnectionConfig());

    expect(connection.id).toBe('mysql-1');
    expect(poolConfigs).toHaveLength(1);
    expect(poolConfigs[0]).toMatchObject({
      host: 'mysql.example.com',
      port: 3306,
      database: 'warehouse',
      user: 'reader',
      password: 'secret',
      waitForConnections: true,
      connectionLimit: 6,
      maxIdle: 6,
      idleTimeout: 60_000,
      queueLimit: 0,
      connectTimeout: 45_000,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10_000,
      ssl: {
        rejectUnauthorized: true,
      },
    });
  });

  it('passes TLS verification and pool overrides into the MySQL runtime config', async () => {
    queueHealthCheck();

    const { MySqlDriver } = await import('../src/drivers/mysqlDriver');
    const driver = new MySqlDriver();
    await driver.connect(
      createConnectionConfig({
        settings: {
          host: 'mysql.example.com',
          port: 3306,
          database: 'warehouse',
          user: 'reader',
          ssl: true,
          verifyServerCertificate: false,
          timeoutSeconds: 45,
          maxPoolSize: 12,
        },
      }),
    );

    expect(poolConfigs[0]).toMatchObject({
      connectionLimit: 12,
      maxIdle: 12,
      ssl: {
        rejectUnauthorized: false,
      },
    });
  });

  it('reports useful connection details after a successful health check', async () => {
    queueHealthCheck();

    const { MySqlDriver } = await import('../src/drivers/mysqlDriver');
    const driver = new MySqlDriver();

    await expect(driver.testConnection(createConnectionConfig())).resolves.toEqual({
      ok: true,
      message:
        'Connection verified. MySQL is reachable at mysql.example.com:3306 as reader using database warehouse.',
    });
  });

  it('streams MySQL results into fixed-size pages and marks the last page', async () => {
    queueHealthCheck();
    poolConnectionPlans.push({
      threadId: 102,
      queries: [
        {
          expectedSql: 'SELECT value FROM sample_stream',
          fields: [{ name: 'value', typeName: 'LONG' }],
          streamRows: [[1], [2], [3]],
        },
      ],
    });

    const { MySqlDriver } = await import('../src/drivers/mysqlDriver');
    const driver = new MySqlDriver();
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
      columns: [{ name: 'value', type: 'long' }],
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

  it('maps schema metadata through MySQL information_schema queries', async () => {
    queueHealthCheck();
    poolConnectionPlans.push(
      {
        threadId: 103,
        queries: [
          {
            expectedSql: 'FROM information_schema.schemata ORDER BY schema_name',
            fields: [{ name: 'schema_name', typeName: 'VAR_STRING' }],
            rows: [['warehouse'], ['analytics']],
          },
        ],
      },
      {
        threadId: 104,
        queries: [
          {
            expectedSql: 'WHERE schema_name = ?',
            expectedValues: ['warehouse'],
            fields: [{ name: 'schema_name', typeName: 'VAR_STRING' }],
            rows: [['warehouse']],
          },
        ],
      },
      {
        threadId: 105,
        queries: [
          {
            expectedSql: 'FROM information_schema.tables',
            expectedValues: ['warehouse'],
            fields: [
              { name: 'table_name', typeName: 'VAR_STRING' },
              { name: 'table_type', typeName: 'VAR_STRING' },
            ],
            rows: [['orders', 'BASE TABLE'], ['orders_view', 'VIEW']],
          },
        ],
      },
      {
        threadId: 106,
        queries: [
          {
            expectedSql: 'FROM information_schema.columns',
            expectedValues: ['warehouse'],
            fields: [
              { name: 'table_name', typeName: 'VAR_STRING' },
              { name: 'column_name', typeName: 'VAR_STRING' },
              { name: 'data_type', typeName: 'VAR_STRING' },
              { name: 'is_nullable', typeName: 'VAR_STRING' },
            ],
            rows: [['orders', 'order_id', 'bigint', 'YES']],
          },
        ],
      },
      {
        threadId: 107,
        queries: [
          {
            expectedSql: 'AND table_name = ?',
            expectedValues: ['warehouse', 'orders'],
            fields: [
              { name: 'column_name', typeName: 'VAR_STRING' },
              { name: 'data_type', typeName: 'VAR_STRING' },
              { name: 'is_nullable', typeName: 'VAR_STRING' },
            ],
            rows: [['order_id', 'bigint', 'YES']],
          },
        ],
      },
    );

    const { MySqlDriver } = await import('../src/drivers/mysqlDriver');
    const driver = new MySqlDriver();
    const connection = await driver.connect(createConnectionConfig());

    await expect(driver.getCatalogs(connection)).resolves.toEqual([{ name: 'warehouse' }, { name: 'analytics' }]);
    await expect(driver.getSchemas(connection, 'warehouse')).resolves.toEqual([
      { catalog: 'warehouse', name: 'warehouse' },
    ]);
    await expect(driver.getTables(connection, 'warehouse', 'warehouse')).resolves.toEqual([
      { catalog: 'warehouse', schema: 'warehouse', name: 'orders', type: 'table' },
      { catalog: 'warehouse', schema: 'warehouse', name: 'orders_view', type: 'view' },
    ]);
    await expect(driver.getSchemaColumns(connection, 'warehouse', 'warehouse')).resolves.toEqual([
      {
        catalog: 'warehouse',
        schema: 'warehouse',
        table: 'orders',
        name: 'order_id',
        type: 'bigint',
        nullable: true,
      },
    ]);
    await expect(driver.getColumns(connection, 'warehouse', 'warehouse', 'orders')).resolves.toEqual([
      {
        catalog: 'warehouse',
        schema: 'warehouse',
        table: 'orders',
        name: 'order_id',
        type: 'bigint',
        nullable: true,
      },
    ]);
  });

  it('maps query timeout failures into the shared timeout message and destroys the query connection', async () => {
    queueHealthCheck();
    poolConnectionPlans.push({
      threadId: 108,
      queries: [
        {
          expectedSql: 'SELECT value FROM slow_query',
          error: new MockMySqlError('Query inactivity timeout', {
            code: 'PROTOCOL_SEQUENCE_TIMEOUT',
            fatal: true,
          }),
        },
      ],
    });

    const { MySqlDriver } = await import('../src/drivers/mysqlDriver');
    const driver = new MySqlDriver();
    const connection = await driver.connect(createConnectionConfig());

    await expect(
      driver.execute(connection, {
        kind: 'bounded',
        sql: 'SELECT value FROM slow_query',
        rowLimit: 10,
        purpose: 'metadata',
        timeoutSeconds: 3,
      }),
    ).rejects.toThrow('The MySQL query exceeded the configured timeout of 3 seconds.');

    expect(createdPoolConnections.at(-1)).toMatchObject({
      destroyed: true,
      released: false,
    });
  });

  it('cancels in-flight streams through KILL QUERY', async () => {
    queueHealthCheck();
    poolConnectionPlans.push({
      threadId: 109,
      queries: [
        {
          expectedSql: 'SELECT value FROM slow_stream',
          fields: [{ name: 'value', typeName: 'LONG' }],
          hang: true,
        },
      ],
    });

    const { MySqlDriver } = await import('../src/drivers/mysqlDriver');
    const driver = new MySqlDriver();
    const connection = await driver.connect(createConnectionConfig());
    const abortController = new AbortController();
    const iterator = driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT value FROM slow_stream',
      pageSize: 2,
      abortSignal: abortController.signal,
    })[Symbol.asyncIterator]();

    const nextPromise = iterator.next();
    await vi.waitFor(() => expect(activeHangingQueries.size).toBe(1));
    abortController.abort();

    await expect(nextPromise).rejects.toThrow('The MySQL query was cancelled.');
    expect(cancelStatements).toEqual(['KILL QUERY 109']);
    expect(cancelConnectionConfigs[0]).toMatchObject({
      host: 'mysql.example.com',
      port: 3306,
      database: 'warehouse',
      user: 'reader',
      password: 'secret',
    });
  });
});
