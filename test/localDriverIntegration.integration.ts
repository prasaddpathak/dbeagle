import { describe, expect, it } from 'vitest';

import type {
  BoundedQueryRequest,
  ConnectionConfig,
  DatabaseConnection,
  DatabaseDriver,
  QueryResultPage,
  StreamQueryRequest,
} from '../src/drivers/interfaces';
import { MssqlDriver } from '../src/drivers/mssqlDriver';
import { MySqlDriver } from '../src/drivers/mysqlDriver';
import { PostgresDriver } from '../src/drivers/postgresDriver';
import { TrinoDriver } from '../src/drivers/trinoDriver';
import { VerticaDriver } from '../src/drivers/verticaDriver';

interface DriverScenario {
  readonly name: string;
  readonly driver: DatabaseDriver;
  readonly config: ConnectionConfig;
  readonly catalog: string;
  readonly schema: string;
  readonly table: string;
  readonly boundedSql: string;
  readonly streamSql: string;
  readonly cancelSql: string;
}

const DEFAULT_TIMEOUT_SECONDS = 60;

const DRIVER_SCENARIOS: readonly DriverScenario[] = [
  {
    name: 'Trino',
    driver: new TrinoDriver(),
    config: {
      id: 'local-trino',
      name: 'Local Trino',
      driver: 'trino',
      settings: {
        host: 'localhost',
        port: 8080,
        catalog: 'dbeagle',
        schema: 'demo',
        user: 'dbeagle',
        ssl: false,
        timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
      },
    },
    catalog: 'dbeagle',
    schema: 'demo',
    table: 'dummy_orders',
    boundedSql: 'SELECT order_id, order_status FROM dbeagle.demo.dummy_orders ORDER BY order_id DESC LIMIT 20',
    streamSql: 'SELECT order_id, order_status FROM dbeagle.demo.dummy_orders ORDER BY order_id DESC LIMIT 120',
    cancelSql: 'SELECT a.order_id, b.order_id FROM dbeagle.demo.dummy_orders a CROSS JOIN dbeagle.demo.dummy_orders b',
  },
  {
    name: 'PostgreSQL',
    driver: new PostgresDriver(),
    config: {
      id: 'local-postgres',
      name: 'Local PostgreSQL',
      driver: 'postgres',
      password: 'dbeagle',
      settings: {
        host: 'localhost',
        port: 5432,
        database: 'dbeagle',
        schema: 'demo',
        user: 'dbeagle',
        ssl: false,
        timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
      },
    },
    catalog: 'dbeagle',
    schema: 'demo',
    table: 'dummy_orders',
    boundedSql: 'SELECT order_id, order_status FROM demo.dummy_orders ORDER BY order_id DESC LIMIT 20',
    streamSql: 'SELECT order_id, order_status FROM demo.dummy_orders ORDER BY order_id DESC LIMIT 120',
    cancelSql: 'SELECT a.order_id, b.order_id FROM demo.dummy_orders a CROSS JOIN demo.dummy_orders b',
  },
  {
    name: 'MySQL',
    driver: new MySqlDriver(),
    config: {
      id: 'local-mysql',
      name: 'Local MySQL',
      driver: 'mysql',
      password: 'dbeagle',
      settings: {
        host: 'localhost',
        port: 3306,
        database: 'dbeagle',
        user: 'dbeagle',
        ssl: false,
        timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
      },
    },
    catalog: 'dbeagle',
    schema: 'dbeagle',
    table: 'dummy_orders',
    boundedSql: 'SELECT order_id, order_status FROM dbeagle.dummy_orders ORDER BY order_id DESC LIMIT 20',
    streamSql: 'SELECT order_id, order_status FROM dbeagle.dummy_orders ORDER BY order_id DESC LIMIT 120',
    cancelSql: 'SELECT a.order_id, b.order_id FROM dbeagle.dummy_orders a CROSS JOIN dbeagle.dummy_orders b',
  },
  {
    name: 'Microsoft SQL Server',
    driver: new MssqlDriver(),
    config: {
      id: 'local-mssql',
      name: 'Local SQL Server',
      driver: 'mssql',
      password: 'DBeagle!Passw0rd',
      settings: {
        host: 'localhost',
        port: 1433,
        database: 'dbeagle',
        schema: 'demo',
        user: 'sa',
        ssl: false,
        timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
      },
    },
    catalog: 'dbeagle',
    schema: 'demo',
    table: 'dummy_orders',
    boundedSql: 'SELECT TOP (20) order_id, order_status FROM [dbeagle].[demo].[dummy_orders] ORDER BY order_id DESC',
    streamSql: 'SELECT TOP (120) order_id, order_status FROM [dbeagle].[demo].[dummy_orders] ORDER BY order_id DESC',
    cancelSql: 'SELECT a.order_id, b.order_id FROM [dbeagle].[demo].[dummy_orders] a CROSS JOIN [dbeagle].[demo].[dummy_orders] b',
  },
  {
    name: 'Vertica',
    driver: new VerticaDriver(),
    config: {
      id: 'local-vertica',
      name: 'Local Vertica',
      driver: 'vertica',
      settings: {
        host: 'localhost',
        port: 5433,
        database: 'dbeagle',
        schema: 'demo',
        user: 'dbadmin',
        ssl: false,
        timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
      },
    },
    catalog: 'dbeagle',
    schema: 'demo',
    table: 'dummy_orders',
    boundedSql: 'SELECT order_id, order_status FROM demo.dummy_orders ORDER BY order_id DESC LIMIT 20',
    streamSql: 'SELECT order_id, order_status FROM demo.dummy_orders ORDER BY order_id DESC LIMIT 120',
    cancelSql: 'SELECT a.order_id, b.order_id FROM demo.dummy_orders a CROSS JOIN demo.dummy_orders b',
  },
];

async function collectStreamPages(
  driver: DatabaseDriver,
  connection: DatabaseConnection,
  request: StreamQueryRequest,
  maxPages = 2,
): Promise<readonly QueryResultPage[]> {
  const pages: QueryResultPage[] = [];
  for await (const page of driver.stream(connection, request)) {
    pages.push(page);
    if (pages.length >= maxPages || page.isLast) {
      break;
    }
  }

  return pages;
}

async function exerciseCancellation(
  driver: DatabaseDriver,
  connection: DatabaseConnection,
  sql: string,
): Promise<void> {
  const iterator = driver.stream(connection, {
    kind: 'stream',
    sql,
    pageSize: 200,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
  })[Symbol.asyncIterator]();

  const firstPage = await iterator.next();
  expect(firstPage.done).toBe(false);
  expect(firstPage.value?.queryId).toBeDefined();

  await driver.cancel(connection, firstPage.value!.queryId!);

  try {
    await iterator.next();
  } catch {
    // Cancellation may surface as a driver error or as an early stream close.
  } finally {
    await iterator.return?.();
  }
}

describe.sequential('local driver integration', () => {
  for (const scenario of DRIVER_SCENARIOS) {
    it(
      `exercises ${scenario.name} against the seeded local target`,
      async () => {
        const health = await scenario.driver.testConnection(scenario.config);
        expect(health.ok).toBe(true);

        const connection = await scenario.driver.connect(scenario.config);
        try {
          const catalogs = await scenario.driver.getCatalogs(connection);
          expect(catalogs.some((catalog) => catalog.name === scenario.catalog)).toBe(true);

          const schemas = await scenario.driver.getSchemas(connection, scenario.catalog);
          expect(schemas.some((schema) => schema.name === scenario.schema)).toBe(true);

          const tables = await scenario.driver.getTables(connection, scenario.catalog, scenario.schema);
          expect(tables.some((table) => table.name === scenario.table)).toBe(true);

          const columns = await scenario.driver.getColumns(
            connection,
            scenario.catalog,
            scenario.schema,
            scenario.table,
          );
          expect(columns.some((column) => column.name === 'order_id')).toBe(true);

          const boundedResult = await scenario.driver.execute(connection, {
            kind: 'bounded',
            sql: scenario.boundedSql,
            rowLimit: 20,
            purpose: 'preview',
            timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
          } satisfies BoundedQueryRequest);
          expect(boundedResult.rowCount).toBeGreaterThan(0);

          const streamedPages = await collectStreamPages(scenario.driver, connection, {
            kind: 'stream',
            sql: scenario.streamSql,
            pageSize: 25,
            timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
          });
          expect(streamedPages.length).toBeGreaterThan(0);
          expect(streamedPages[0]?.rows.length ?? 0).toBeGreaterThan(0);

          if (scenario.driver.features.supportsCancellation) {
            await exerciseCancellation(scenario.driver, connection, scenario.cancelSql);
          }
        } finally {
          await scenario.driver.disconnect(connection);
        }
      },
      180000,
    );
  }
});
