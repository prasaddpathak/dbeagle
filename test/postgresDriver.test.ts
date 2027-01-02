import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

type MockDatabaseErrorOptions = {
  readonly code?: string;
  readonly position?: string;
  readonly detail?: string;
  readonly hint?: string;
};

type MockSimpleQueryPlan = {
  readonly expectedText: string | RegExp;
  readonly rows?: readonly Record<string, unknown>[];
  readonly error?: Error;
};

type MockCursorPlan = {
  readonly expectedText: string | RegExp;
  readonly expectedValues?: readonly unknown[];
  readonly fields?: readonly { readonly name: string; readonly dataTypeID: number }[];
  readonly batches?: readonly (readonly (readonly unknown[])[])[];
  readonly error?: Error;
  readonly hang?: boolean;
};

type MockPooledClientPlan = {
  readonly processId: number;
  readonly simpleQueries?: readonly MockSimpleQueryPlan[];
  readonly cursorPlans?: readonly MockCursorPlan[];
};

function textMatches(text: string, expected: string | RegExp): boolean {
  return typeof expected === 'string' ? text.includes(expected) : expected.test(text);
}

const poolConfigs: Record<string, unknown>[] = [];
const cancelClientConfigs: Record<string, unknown>[] = [];
const cancelStatements: Array<{ readonly text: string; readonly values: readonly unknown[] | undefined }> = [];
const pooledClientPlans: MockPooledClientPlan[] = [];
const activeHangingCursors = new Set<MockCursor<readonly unknown[]>>();

class MockDatabaseError extends Error {
  code?: string;
  position?: string;
  detail?: string;
  hint?: string;

  constructor(message: string, options: MockDatabaseErrorOptions = {}) {
    super(message);
    this.code = options.code;
    this.position = options.position;
    this.detail = options.detail;
    this.hint = options.hint;
  }
}

class MockCursor<Row = unknown> extends EventEmitter {
  private readonly queryText: string;
  private readonly queryValues: readonly unknown[] | undefined;
  private fields: readonly { readonly name: string; readonly dataTypeID: number }[] = [];
  private batches: Array<readonly Row[]> = [];
  private error: Error | undefined;
  private hang = false;
  private pendingCallback:
    | ((error: Error | undefined, rows: Row[], result: { readonly fields: readonly { readonly name: string; readonly dataTypeID: number }[] }) => void)
    | undefined;

  constructor(query: string, values?: readonly unknown[]) {
    super();
    this.queryText = query;
    this.queryValues = values ? [...values] : undefined;
  }

  attachPlan(plan: MockCursorPlan): void {
    if (!textMatches(this.queryText, plan.expectedText)) {
      throw new Error(`Unexpected cursor SQL.\nExpected: ${String(plan.expectedText)}\nReceived: ${this.queryText}`);
    }

    if (plan.expectedValues && JSON.stringify(this.queryValues) !== JSON.stringify(plan.expectedValues)) {
      throw new Error(
        `Unexpected cursor values.\nExpected: ${JSON.stringify(plan.expectedValues)}\nReceived: ${JSON.stringify(this.queryValues)}`,
      );
    }

    this.fields = plan.fields ?? [{ name: 'value', dataTypeID: 23 }];
    this.batches = [...(plan.batches ?? [])] as Array<readonly Row[]>;
    this.error = plan.error;
    this.hang = plan.hang ?? false;
  }

  read(
    _maxRows: number,
    callback: (
      error: Error | undefined,
      rows: Row[],
      result: { readonly fields: readonly { readonly name: string; readonly dataTypeID: number }[] },
    ) => void,
  ): undefined {
    if (this.hang) {
      this.pendingCallback = callback;
      activeHangingCursors.add(this as MockCursor<readonly unknown[]>);
      return undefined;
    }

    if (this.error) {
      callback(this.error, [], { fields: this.fields });
      return undefined;
    }

    const rows = [...(this.batches.shift() ?? [])] as Row[];
    for (const row of rows) this.emit('row', row, { fields: this.fields });
    callback(undefined, rows, { fields: this.fields });
    return undefined;
  }

  failPendingRead(error: Error): void {
    if (!this.pendingCallback) {
      return;
    }

    const callback = this.pendingCallback;
    this.pendingCallback = undefined;
    activeHangingCursors.delete(this as MockCursor<readonly unknown[]>);
    callback(error, [], { fields: this.fields });
  }

  close(): Promise<void> {
    activeHangingCursors.delete(this as MockCursor<readonly unknown[]>);
    return Promise.resolve();
  }
}

class MockPooledClient extends EventEmitter {
  readonly processID: number;
  private readonly simpleQueries: MockSimpleQueryPlan[];
  private readonly cursorPlans: MockCursorPlan[];
  released = false;

  constructor(plan: MockPooledClientPlan) {
    super();
    this.processID = plan.processId;
    this.simpleQueries = [...(plan.simpleQueries ?? [])];
    this.cursorPlans = [...(plan.cursorPlans ?? [])];
  }

  query(
    query:
      | string
      | { readonly text: string; readonly values?: readonly unknown[] }
      | MockCursor<readonly unknown[]>,
  ) {
    if (query instanceof MockCursor) {
      const cursorPlan = this.cursorPlans.shift();
      if (!cursorPlan) {
        throw new Error('No cursor plan was queued for this pooled client.');
      }

      query.attachPlan(cursorPlan);
      return query;
    }

    const text = typeof query === 'string' ? query : query.text;
    const plan = this.simpleQueries.shift();
    if (!plan) {
      throw new Error(`No simple query plan was queued for SQL: ${text}`);
    }

    if (!textMatches(text, plan.expectedText)) {
      throw new Error(`Unexpected simple SQL.\nExpected: ${String(plan.expectedText)}\nReceived: ${text}`);
    }

    if (plan.error) {
      return Promise.reject(plan.error);
    }

    return Promise.resolve({
      rows: [...(plan.rows ?? [])],
      fields: [],
    });
  }

  release(): void {
    this.released = true;
  }
}

class MockPool {
  ended = false;

  constructor(config: Record<string, unknown>) {
    poolConfigs.push(config);
  }

  on(_event: string, _listener: (...args: unknown[]) => void): this {
    return this;
  }

  async connect(): Promise<MockPooledClient> {
    const plan = pooledClientPlans.shift();
    if (!plan) {
      throw new Error('No pooled client plan was queued.');
    }

    return new MockPooledClient(plan);
  }

  async end(): Promise<void> {
    this.ended = true;
  }
}

class MockCancelClient extends EventEmitter {
  constructor(config: Record<string, unknown>) {
    super();
    cancelClientConfigs.push(config);
  }

  async connect(): Promise<void> {
    return undefined;
  }

  async query(query: { readonly text: string; readonly values?: readonly unknown[] }) {
    cancelStatements.push({
      text: query.text,
      values: query.values,
    });

    for (const cursor of [...activeHangingCursors]) {
      cursor.failPendingRead(
        new MockDatabaseError('canceling statement due to user request', {
          code: '57014',
        }),
      );
    }

    return {
      rows: [{ pg_cancel_backend: true }],
      fields: [],
    };
  }

  async end(): Promise<void> {
    return undefined;
  }
}

vi.mock('pg', () => ({
  Pool: MockPool,
  Client: MockCancelClient,
  DatabaseError: MockDatabaseError,
  types: {
    builtins: {
      INT4: 23,
      TEXT: 25,
      BOOL: 16,
      BYTEA: 17,
    },
  },
}));

vi.mock('../src/drivers/postgres/cursor', () => ({
  PostgresCursor: MockCursor,
}));

function createConnectionConfig(
  overrides: Partial<import('../src/drivers/interfaces').ConnectionConfig> = {},
) {
  return {
    id: 'pg-1',
    name: 'Warehouse PG',
    driver: 'postgres' as const,
    settings: {
      host: 'pg.example.com',
      port: 5432,
      database: 'warehouse',
      schema: 'analytics',
      user: 'reader',
      ssl: true,
      timeoutSeconds: 45,
    },
    password: 'secret',
    ...overrides,
  };
}

function queueHealthCheckClient(
  result: {
  readonly database: string;
  readonly schema: string | null;
},
  options: {
    readonly configuredSchema?: string | undefined;
  } = {},
): void {
  const configuredSchema = options.configuredSchema ?? result.schema ?? undefined;
  const simpleQueries: MockSimpleQueryPlan[] = [
    {
      expectedText: 'SELECT current_database() AS database_name, current_schema() AS schema_name',
      rows: [{ database_name: result.database, schema_name: result.schema }],
    },
  ];

  if (configuredSchema) {
    simpleQueries.push(
      {
        expectedText: 'FROM information_schema.schemata',
        rows: [{ schema_name: configuredSchema }],
      },
      {
        expectedText: "set_config('search_path'",
        rows: [],
      },
    );
  }

  pooledClientPlans.push({
    processId: 101,
    simpleQueries,
  });
}

describe('PostgresDriver', () => {
  beforeEach(() => {
    poolConfigs.length = 0;
    cancelClientConfigs.length = 0;
    cancelStatements.length = 0;
    pooledClientPlans.length = 0;
    activeHangingCursors.clear();
  });

  it('creates a pooled runtime with strict TLS and keep-alive enabled', async () => {
    queueHealthCheckClient({
      database: 'warehouse',
      schema: 'analytics',
    });

    const { PostgresDriver } = await import('../src/drivers/postgresDriver');
    const driver = new PostgresDriver();
    const connection = await driver.connect(createConnectionConfig());

    expect(connection.id).toBe('pg-1');
    expect(poolConfigs).toHaveLength(1);
    expect(poolConfigs[0]).toMatchObject({
      host: 'pg.example.com',
      port: 5432,
      database: 'warehouse',
      user: 'reader',
      password: 'secret',
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      application_name: 'dbeagle',
      statement_timeout: 45_000,
      connectionTimeoutMillis: 45_000,
      ssl: {
        rejectUnauthorized: true,
      },
    });
  });

  it('passes TLS verification and pool overrides into the PostgreSQL runtime config', async () => {
    queueHealthCheckClient({
      database: 'warehouse',
      schema: 'analytics',
    });

    const { PostgresDriver } = await import('../src/drivers/postgresDriver');
    const driver = new PostgresDriver();
    await driver.connect(
      createConnectionConfig({
        settings: {
          host: 'pg.example.com',
          port: 5432,
          database: 'warehouse',
          schema: 'analytics',
          user: 'reader',
          ssl: true,
          verifyServerCertificate: false,
          timeoutSeconds: 45,
          maxPoolSize: 14,
        },
      }),
    );

    expect(poolConfigs[0]).toMatchObject({
      max: 14,
      ssl: {
        rejectUnauthorized: false,
      },
    });
  });

  it('reports useful connection details after a successful health check', async () => {
    queueHealthCheckClient({
      database: 'warehouse',
      schema: 'analytics',
    });

    const { PostgresDriver } = await import('../src/drivers/postgresDriver');
    const driver = new PostgresDriver();

    await expect(driver.testConnection(createConnectionConfig())).resolves.toEqual({
      ok: true,
      message:
        'Connection verified. PostgreSQL is reachable at pg.example.com:5432 as reader in database warehouse with default schema analytics.',
    });
  });

  it('streams PostgreSQL results into fixed-size pages and marks the last page', async () => {
    queueHealthCheckClient({
      database: 'warehouse',
      schema: 'analytics',
    });
    pooledClientPlans.push({
      processId: 102,
      simpleQueries: [
        {
          expectedText: "set_config('statement_timeout'",
          rows: [],
        },
        {
          expectedText: "set_config('search_path'",
          rows: [],
        },
      ],
      cursorPlans: [
        {
          expectedText: 'SELECT value FROM sample_stream',
          fields: [{ name: 'value', dataTypeID: 23 }],
          batches: [
            [[1], [2]],
            [[3]],
            [],
          ],
        },
      ],
    });

    const { PostgresDriver } = await import('../src/drivers/postgresDriver');
    const driver = new PostgresDriver();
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
      columns: [{ name: 'value', type: 'int4' }],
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

  it('maps schema metadata through PostgreSQL information_schema queries', async () => {
    queueHealthCheckClient({
      database: 'warehouse',
      schema: 'analytics',
    });
    pooledClientPlans.push(
      {
        processId: 103,
        simpleQueries: [
          {
            expectedText: "set_config('statement_timeout'",
            rows: [],
          },
          {
            expectedText: "set_config('search_path'",
            rows: [],
          },
        ],
        cursorPlans: [
          {
            expectedText: 'FROM information_schema.schemata',
            expectedValues: ['warehouse'],
            batches: [[['analytics'], ['information_schema']]],
          },
        ],
      },
      {
        processId: 104,
        simpleQueries: [
          {
            expectedText: "set_config('statement_timeout'",
            rows: [],
          },
          {
            expectedText: "set_config('search_path'",
            rows: [],
          },
        ],
        cursorPlans: [
          {
            expectedText: 'FROM information_schema.tables',
            expectedValues: ['warehouse', 'analytics'],
            batches: [[['orders', 'BASE TABLE'], ['orders_view', 'VIEW']]],
          },
        ],
      },
      {
        processId: 105,
        simpleQueries: [
          {
            expectedText: "set_config('statement_timeout'",
            rows: [],
          },
          {
            expectedText: "set_config('search_path'",
            rows: [],
          },
        ],
        cursorPlans: [
          {
            expectedText: 'ORDER BY table_name, ordinal_position',
            expectedValues: ['warehouse', 'analytics'],
            batches: [[['orders', 'order_id', 'bigint', 'YES']]],
          },
        ],
      },
      {
        processId: 106,
        simpleQueries: [
          {
            expectedText: "set_config('statement_timeout'",
            rows: [],
          },
          {
            expectedText: "set_config('search_path'",
            rows: [],
          },
        ],
        cursorPlans: [
          {
            expectedText: 'AND table_name =',
            expectedValues: ['warehouse', 'analytics', 'orders'],
            batches: [[['order_id', 'bigint', 'YES']]],
          },
        ],
      },
    );

    const { PostgresDriver } = await import('../src/drivers/postgresDriver');
    const driver = new PostgresDriver();
    const connection = await driver.connect(createConnectionConfig());

    await expect(driver.getCatalogs(connection)).resolves.toEqual([{ name: 'warehouse' }]);
    await expect(driver.getSchemas(connection, 'warehouse')).resolves.toEqual([
      { catalog: 'warehouse', name: 'analytics' },
      { catalog: 'warehouse', name: 'information_schema' },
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
        type: 'bigint',
        nullable: true,
      },
    ]);
    await expect(driver.getColumns(connection, 'warehouse', 'analytics', 'orders')).resolves.toEqual([
      {
        catalog: 'warehouse',
        schema: 'analytics',
        table: 'orders',
        name: 'order_id',
        type: 'bigint',
        nullable: true,
      },
    ]);
  });

  it('maps statement timeout failures into the shared timeout message', async () => {
    queueHealthCheckClient({
      database: 'warehouse',
      schema: 'analytics',
    });
    pooledClientPlans.push({
      processId: 107,
      simpleQueries: [
        {
          expectedText: "set_config('statement_timeout'",
          rows: [],
        },
        {
          expectedText: "set_config('search_path'",
          rows: [],
        },
      ],
      cursorPlans: [
        {
          expectedText: 'SELECT value FROM slow_query',
          error: new MockDatabaseError('canceling statement due to statement timeout', {
            code: '57014',
          }),
        },
      ],
    });

    const { PostgresDriver } = await import('../src/drivers/postgresDriver');
    const driver = new PostgresDriver();
    const connection = await driver.connect(createConnectionConfig());

    await expect(
      driver.execute(connection, {
        kind: 'bounded',
        sql: 'SELECT value FROM slow_query',
        rowLimit: 10,
        purpose: 'metadata',
        timeoutSeconds: 3,
      }),
    ).rejects.toThrow('The PostgreSQL query exceeded the configured timeout of 3 seconds.');
  });

  it('cancels in-flight streams through pg_cancel_backend', async () => {
    queueHealthCheckClient({
      database: 'warehouse',
      schema: 'analytics',
    });
    pooledClientPlans.push({
      processId: 108,
      simpleQueries: [
        {
          expectedText: "set_config('statement_timeout'",
          rows: [],
        },
        {
          expectedText: "set_config('search_path'",
          rows: [],
        },
      ],
      cursorPlans: [
        {
          expectedText: 'SELECT value FROM slow_stream',
          fields: [{ name: 'value', dataTypeID: 23 }],
          hang: true,
        },
      ],
    });

    const { PostgresDriver } = await import('../src/drivers/postgresDriver');
    const driver = new PostgresDriver();
    const connection = await driver.connect(createConnectionConfig());
    const abortController = new AbortController();
    const iterator = driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT value FROM slow_stream',
      pageSize: 2,
      abortSignal: abortController.signal,
    })[Symbol.asyncIterator]();

    const nextPromise = iterator.next();
    await vi.waitFor(() => expect(activeHangingCursors.size).toBe(1));
    abortController.abort();

    await expect(nextPromise).rejects.toThrow('The PostgreSQL query was cancelled.');
    expect(cancelStatements).toEqual([
      {
        text: 'SELECT pg_catalog.pg_cancel_backend($1)',
        values: [108],
      },
    ]);
    expect(cancelClientConfigs[0]).toMatchObject({
      host: 'pg.example.com',
      port: 5432,
      database: 'warehouse',
      user: 'reader',
    });
  });
});
