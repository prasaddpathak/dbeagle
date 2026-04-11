import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

type MockField = {
  readonly name: string;
};

type MockQueryPlan = {
  readonly expectedText: string | RegExp;
  readonly expectedValues?: readonly unknown[];
  readonly fields?: readonly MockField[];
  readonly rows?: readonly (readonly unknown[])[];
  readonly streamRows?: readonly (readonly unknown[])[];
  readonly error?: Error;
  readonly hang?: boolean;
};

type MockClientPlan = {
  readonly connectError?: Error;
  readonly queries: readonly MockQueryPlan[];
};

function textMatches(text: string, expected: string | RegExp): boolean {
  return typeof expected === 'string' ? text.includes(expected) : expected.test(text);
}

const clientConfigs: Record<string, unknown>[] = [];
const clientPlans: MockClientPlan[] = [];

class MockDatabaseError extends Error {
  readonly code?: string;
  readonly detail?: string;
  readonly hint?: string;
  readonly position?: string;

  constructor(
    message: string,
    options: {
      readonly code?: string;
      readonly detail?: string;
      readonly hint?: string;
      readonly position?: string;
    } = {},
  ) {
    super(message);
    this.code = options.code;
    this.detail = options.detail;
    this.hint = options.hint;
    this.position = options.position;
  }
}

class MockQuery<Row = readonly unknown[]> extends EventEmitter {
  readonly text: string;
  readonly values: readonly unknown[] | undefined;
  private plan: MockQueryPlan | undefined;
  private settled = false;

  constructor(config: { readonly text?: string; readonly values?: readonly unknown[] }) {
    super();
    this.text = config.text ?? '';
    this.values = config.values ? [...config.values] : undefined;
  }

  attachPlan(plan: MockQueryPlan): void {
    this.plan = plan;
  }

  start(): void {
    queueMicrotask(() => {
      if (!this.plan || this.settled) {
        return;
      }

      if (this.plan.hang) {
        return;
      }

      if (this.plan.error) {
        this.fail(this.plan.error);
        return;
      }

      const fields = [...(this.plan.fields ?? [])];
      const rows = [...(this.plan.streamRows ?? this.plan.rows ?? [])].map((row) => [...row]) as Row[];
      for (const row of rows) {
        this.emit('row', row, { fields });
      }

      this.settled = true;
      this.emit('end', { rows, fields });
    });
  }

  fail(error: Error): void {
    if (this.settled) {
      return;
    }

    this.settled = true;
    this.emit('error', error);
  }
}

class MockClient extends EventEmitter {
  private readonly queryPlans: MockQueryPlan[];
  private activeStreamQuery: MockQuery | undefined;
  private readonly plan: MockClientPlan;

  readonly connection = {
    stream: {
      destroy: (_error?: Error) => {
        this.end();
      },
    },
  };

  constructor(config?: Record<string, unknown>) {
    super();
    clientConfigs.push(config ?? {});
    this.plan = clientPlans.shift() ?? { queries: [] };
    this.queryPlans = [...this.plan.queries];
  }

  async connect(): Promise<void> {
    if (this.plan.connectError) {
      throw this.plan.connectError;
    }
  }

  query<Row = readonly unknown[]>(
    query:
      | string
      | { readonly text?: string; readonly values?: readonly unknown[] }
      | MockQuery<Row>,
  ) {
    if (query instanceof MockQuery) {
      const plan = this.shiftPlan(query.text, query.values);
      query.attachPlan(plan);
      this.activeStreamQuery = query;
      query.once('error', () => {
        if (this.activeStreamQuery === query) {
          this.activeStreamQuery = undefined;
        }
      });
      query.once('end', () => {
        if (this.activeStreamQuery === query) {
          this.activeStreamQuery = undefined;
        }
      });
      query.start();
      return query;
    }

    const text = typeof query === 'string' ? query : query.text ?? '';
    const values = typeof query === 'string' ? undefined : query.values;
    const plan = this.shiftPlan(text, values);
    if (plan.error) {
      return Promise.reject(plan.error);
    }

    return Promise.resolve({
      rows: [...(plan.rows ?? [])].map((row) => [...row]) as Row[],
      fields: [...(plan.fields ?? [])],
    });
  }

  async end(): Promise<void> {
    this.activeStreamQuery?.fail(new Error('Connection terminated'));
    this.activeStreamQuery = undefined;
    this.emit('end');
  }

  private shiftPlan(text: string, values: readonly unknown[] | undefined): MockQueryPlan {
    const plan = this.queryPlans.shift();
    if (!plan) {
      throw new Error(`No query plan was queued for SQL: ${text}`);
    }

    if (!textMatches(text, plan.expectedText)) {
      throw new Error(`Unexpected SQL.\nExpected: ${String(plan.expectedText)}\nReceived: ${text}`);
    }

    if (plan.expectedValues && JSON.stringify(values) !== JSON.stringify(plan.expectedValues)) {
      throw new Error(
        `Unexpected query values.\nExpected: ${JSON.stringify(plan.expectedValues)}\nReceived: ${JSON.stringify(values)}`,
      );
    }

    return plan;
  }
}

vi.mock('vertica-nodejs', () => ({
  Client: MockClient,
  DatabaseError: MockDatabaseError,
  Query: MockQuery,
}));

function createConfig(
  overrides: Partial<import('../src/drivers/interfaces').ConnectionConfig> = {},
) {
  return {
    id: 'vertica-1',
    name: 'Warehouse Vertica',
    driver: 'vertica' as const,
    settings: {
      host: 'vertica.example.com',
      port: 5433,
      database: 'warehouse',
      schema: 'demo',
      user: 'dbadmin',
      ssl: true,
      timeoutSeconds: 30,
    },
    ...overrides,
  } as import('../src/drivers/interfaces').ConnectionConfig;
}

describe('VerticaDriver', () => {
  beforeEach(() => {
    clientConfigs.length = 0;
    clientPlans.length = 0;
  });

  it('tests connections and reports the resolved database/schema', async () => {
    clientPlans.push({
      queries: [
        {
          expectedText: 'SELECT CURRENT_DATABASE() AS database_name, CURRENT_SCHEMA() AS schema_name',
          fields: [{ name: 'database_name' }, { name: 'schema_name' }],
          rows: [['warehouse', 'public']],
        },
        {
          expectedText: 'FROM v_catalog.schemata',
          expectedValues: ['demo'],
          fields: [{ name: 'schema_name' }],
          rows: [['demo']],
        },
        {
          expectedText: 'SET SEARCH_PATH TO "demo"',
          rows: [],
        },
      ],
    });

    const { VerticaDriver } = await import('../src/drivers/verticaDriver');
    const driver = new VerticaDriver();
    const result = await driver.testConnection(createConfig());

    expect(result).toEqual({
      ok: true,
      message:
        'Connection verified. Vertica is reachable at vertica.example.com:5433 as dbadmin in database warehouse with default schema demo.',
    });
    expect(clientConfigs[0]).toMatchObject({
      host: 'vertica.example.com',
      port: 5433,
      database: 'warehouse',
      user: 'dbadmin',
      tls_mode: 'require',
    });
  });

  it('connects and runs bounded queries with schema search_path applied', async () => {
    clientPlans.push({
      queries: [
        {
          expectedText: 'SELECT CURRENT_DATABASE() AS database_name, CURRENT_SCHEMA() AS schema_name',
          fields: [{ name: 'database_name' }, { name: 'schema_name' }],
          rows: [['warehouse', 'public']],
        },
        {
          expectedText: 'FROM v_catalog.schemata',
          expectedValues: ['demo'],
          fields: [{ name: 'schema_name' }],
          rows: [['demo']],
        },
        {
          expectedText: 'SET SEARCH_PATH TO "demo"',
          rows: [],
        },
        {
          expectedText: 'SET SEARCH_PATH TO "demo"',
          rows: [],
        },
        {
          expectedText: 'SELECT order_id, customer_name FROM demo.orders',
          fields: [{ name: 'order_id' }, { name: 'customer_name' }],
          rows: [
            [1, 'Ada Lovelace'],
            [2, 'Grace Hopper'],
            [3, 'Margaret Hamilton'],
          ],
        },
      ],
    });

    const { VerticaDriver } = await import('../src/drivers/verticaDriver');
    const driver = new VerticaDriver();
    const config = createConfig();
    const connection = await driver.connect(config);
    const result = await driver.execute(connection, {
      kind: 'bounded',
      sql: 'SELECT order_id, customer_name FROM demo.orders',
      rowLimit: 2,
      purpose: 'metadata',
      timeoutSeconds: 30,
    });

    expect(result.columns).toEqual([{ name: 'order_id' }, { name: 'customer_name' }]);
    expect(result.rows).toEqual([
      [1, 'Ada Lovelace'],
      [2, 'Grace Hopper'],
    ]);
    expect(result.rowCount).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it('maps Vertica metadata into the shared catalog/schema/table model', async () => {
    clientPlans.push({
      queries: [
        {
          expectedText: 'SELECT CURRENT_DATABASE() AS database_name, CURRENT_SCHEMA() AS schema_name',
          fields: [{ name: 'database_name' }, { name: 'schema_name' }],
          rows: [['warehouse', 'public']],
        },
        {
          expectedText: 'FROM v_catalog.schemata',
          fields: [{ name: 'schema_name' }],
          rows: [['analytics'], ['demo']],
        },
        {
          expectedText: 'FROM (  SELECT table_name, \'table\' AS relation_type',
          expectedValues: ['demo', 'demo'],
          fields: [{ name: 'table_name' }, { name: 'relation_type' }],
          rows: [['orders', 'table'], ['orders_view', 'view']],
        },
        {
          expectedText: 'FROM v_catalog.columns WHERE table_schema = ? AND is_system_table = false',
          expectedValues: ['demo'],
          fields: [
            { name: 'table_name' },
            { name: 'column_name' },
            { name: 'data_type' },
            { name: 'is_nullable' },
          ],
          rows: [
            ['orders', 'order_id', 'int', false],
            ['orders', 'customer_name', 'varchar', true],
          ],
        },
        {
          expectedText: 'FROM v_catalog.columns WHERE table_schema = ? AND table_name = ?',
          expectedValues: ['demo', 'orders'],
          fields: [{ name: 'column_name' }, { name: 'data_type' }, { name: 'is_nullable' }],
          rows: [['order_id', 'int', false], ['customer_name', 'varchar', true]],
        },
      ],
    });

    const { VerticaDriver } = await import('../src/drivers/verticaDriver');
    const driver = new VerticaDriver();
    const connection = await driver.connect(
      createConfig({
        settings: {
          host: 'vertica.example.com',
          port: 5433,
          database: 'warehouse',
          user: 'dbadmin',
          ssl: true,
          timeoutSeconds: 30,
        },
      }),
    );

    expect(await driver.getCatalogs(connection)).toEqual([{ name: 'warehouse' }]);
    expect(await driver.getSchemas(connection, 'warehouse')).toEqual([
      { catalog: 'warehouse', name: 'analytics' },
      { catalog: 'warehouse', name: 'demo' },
    ]);
    expect(await driver.getTables(connection, 'warehouse', 'demo')).toEqual([
      { catalog: 'warehouse', schema: 'demo', name: 'orders', type: 'table' },
      { catalog: 'warehouse', schema: 'demo', name: 'orders_view', type: 'view' },
    ]);
    expect(await driver.getSchemaColumns(connection, 'warehouse', 'demo')).toEqual([
      { catalog: 'warehouse', schema: 'demo', table: 'orders', name: 'order_id', type: 'int', nullable: false },
      { catalog: 'warehouse', schema: 'demo', table: 'orders', name: 'customer_name', type: 'varchar', nullable: true },
    ]);
    expect(await driver.getColumns(connection, 'warehouse', 'demo', 'orders')).toEqual([
      { catalog: 'warehouse', schema: 'demo', table: 'orders', name: 'order_id', type: 'int', nullable: false },
      { catalog: 'warehouse', schema: 'demo', table: 'orders', name: 'customer_name', type: 'varchar', nullable: true },
    ]);
  });

  it('streams pages from row events', async () => {
    clientPlans.push({
      queries: [
        {
          expectedText: 'SELECT CURRENT_DATABASE() AS database_name, CURRENT_SCHEMA() AS schema_name',
          fields: [{ name: 'database_name' }, { name: 'schema_name' }],
          rows: [['warehouse', 'public']],
        },
        {
          expectedText: 'SELECT order_id FROM demo.orders',
          fields: [{ name: 'order_id' }],
          streamRows: [[1], [2], [3]],
        },
      ],
    });

    const { VerticaDriver } = await import('../src/drivers/verticaDriver');
    const driver = new VerticaDriver();
    const connection = await driver.connect(
      createConfig({
        settings: {
          host: 'vertica.example.com',
          port: 5433,
          database: 'warehouse',
          user: 'dbadmin',
          ssl: true,
          timeoutSeconds: 30,
        },
      }),
    );

    const pages: import('../src/drivers/interfaces').QueryResultPage[] = [];
    for await (const page of driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT order_id FROM demo.orders',
      pageSize: 2,
    })) {
      pages.push(page);
    }

    expect(pages).toHaveLength(2);
    expect(pages[0]).toMatchObject({
      columns: [{ name: 'order_id' }],
      rows: [[1], [2]],
      pageNumber: 0,
      isLast: false,
    });
    expect(pages[1]).toMatchObject({
      columns: [{ name: 'order_id' }],
      rows: [[3]],
      pageNumber: 1,
      isLast: true,
    });
    expect(pages[0]?.queryId).toBeTruthy();
    expect(pages[0]?.queryId).toBe(pages[1]?.queryId);
  });

  it('cancels hanging streamed queries via the abort signal', async () => {
    clientPlans.push({
      queries: [
        {
          expectedText: 'SELECT CURRENT_DATABASE() AS database_name, CURRENT_SCHEMA() AS schema_name',
          fields: [{ name: 'database_name' }, { name: 'schema_name' }],
          rows: [['warehouse', 'public']],
        },
        {
          expectedText: 'SELECT * FROM demo.orders',
          fields: [{ name: 'order_id' }],
          hang: true,
        },
      ],
    });

    const { VerticaDriver } = await import('../src/drivers/verticaDriver');
    const driver = new VerticaDriver();
    const connection = await driver.connect(
      createConfig({
        settings: {
          host: 'vertica.example.com',
          port: 5433,
          database: 'warehouse',
          user: 'dbadmin',
          ssl: true,
          timeoutSeconds: 30,
        },
      }),
    );

    const abortController = new AbortController();
    const iterator = driver.stream(connection, {
      kind: 'stream',
      sql: 'SELECT * FROM demo.orders',
      pageSize: 2,
      abortSignal: abortController.signal,
    })[Symbol.asyncIterator]();

    const nextPage = iterator.next();
    await new Promise((resolve) => setTimeout(resolve, 0));
    abortController.abort();

    await expect(nextPage).rejects.toThrow('The Vertica query was cancelled.');
  });
});
