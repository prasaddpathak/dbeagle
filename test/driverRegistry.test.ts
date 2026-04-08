import { describe, expect, it } from 'vitest';

import { DriverRegistry } from '../src/drivers/registry';
import type { DatabaseDriver } from '../src/drivers/interfaces';

function createDriver(id: DatabaseDriver['id']): DatabaseDriver {
  return {
    id,
    displayName: 'Test Driver',
    features: {
      supportsCancellation: true,
    },
    buildLimitedSql: (sql, rowLimit) => `${sql} LIMIT ${rowLimit}`,
    buildTablePreviewSql: ({ catalog, schema, table }, rowLimit) =>
      `SELECT * FROM ${catalog}.${schema}.${table} LIMIT ${rowLimit}`,
    connect: async () => ({
      id: 'connection-1',
      driver: id,
      config: {
        id: 'stored-1',
        name: 'Test',
        driver: id,
        settings: {
          host: 'localhost',
          port: 8080,
          ssl: false,
        },
      },
      connectedAt: new Date(0).toISOString(),
    }),
    disconnect: async () => undefined,
    testConnection: async () => ({ ok: true }),
    execute: async () => ({
      columns: [],
      rows: [],
      rowCount: 0,
      truncated: false,
    }),
    stream: async function* () {
      yield {
        columns: [],
        rows: [],
        pageNumber: 0,
        isLast: true,
      };
    },
    cancel: async () => undefined,
    getCatalogs: async () => [],
    getSchemas: async () => [],
    getTables: async () => [],
    getSchemaColumns: async () => [],
    getColumns: async () => [],
  };
}

describe('DriverRegistry', () => {
  it('registers and resolves drivers by id', () => {
    const registry = new DriverRegistry();
    const driver = createDriver('trino');

    registry.register(driver);

    expect(registry.get('trino')).toBe(driver);
    expect(registry.list()).toEqual([driver]);
  });

  it('rejects duplicate registrations', () => {
    const registry = new DriverRegistry([createDriver('trino')]);

    expect(() => registry.register(createDriver('trino'))).toThrow('Driver trino is already registered.');
  });
});
