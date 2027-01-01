import { describe, expect, it, vi } from 'vitest';
import { PostgresDriver } from '../src/drivers/postgresDriver';
import { MySqlDriver } from '../src/drivers/mysqlDriver';
import { MssqlDriver } from '../src/drivers/mssqlDriver';
import { VerticaDriver } from '../src/drivers/verticaDriver';
import type { ConnectionConfig } from '../src/drivers/interfaces';

const health = vi.hoisted(() => ({ database: 'sales', schema: 'app' }));
vi.mock('pg', async original => ({ ...await original<object>(), Pool: class { on() {} async end() {} } }));
vi.mock('mysql2', async original => ({ ...await original<object>(), createPool: () => ({ end: (done: () => void) => done() }) }));
vi.mock('../src/drivers/postgres/shared', async original => ({ ...await original<object>(), runHealthCheck: async () => health }));
vi.mock('../src/drivers/mysql/shared', async original => ({ ...await original<object>(), runHealthCheck: async () => health }));
vi.mock('../src/drivers/mssql/runtime', () => ({ runHealthCheck: async () => health, MssqlConnectionPool: class { async close() {} } }));
vi.mock('../src/drivers/vertica/runtime', () => ({ runHealthCheck: async () => health, VerticaConnectionPool: class { async close() {} } }));

const config = (driver: string) => ({ id: driver, name: driver, driver, settings: { host: 'localhost', port: 1, ssl: false } }) as unknown as ConnectionConfig;

describe('driver session defaults', () => {
  it.each([
    [new PostgresDriver(), { catalog: 'sales', schema: 'app' }],
    [new MySqlDriver(), { catalog: 'sales' }],
    [new MssqlDriver(), { catalog: 'sales', schema: 'app' }],
    [new VerticaDriver(), { catalog: 'sales', schema: 'app' }],
  ])('reports what it resolved only while connected: %#', async (driver, expected) => {
    expect(driver.getSessionDefaults(driver.id)).toBeUndefined();
    const connection = await driver.connect(config(driver.id));
    expect(driver.getSessionDefaults(driver.id)).toEqual(expected);
    await driver.disconnect(connection);
    expect(driver.getSessionDefaults(driver.id)).toBeUndefined();
  });
});
