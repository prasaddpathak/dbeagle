import { describe, expect, it } from 'vitest';

import {
  buildStoredConnectionConfig,
  parseStoredConnections,
} from '../src/managers/connectionStorage';

describe('connectionStorage', () => {
  it('parses valid stored connections and counts invalid entries', () => {
    const parsed = parseStoredConnections([
      {
        id: 'mysql-1',
        name: 'Warehouse MySQL',
        driver: 'mysql',
        settings: {
          host: 'mysql.example.com',
          port: 3306,
          database: 'warehouse',
          ssl: true,
          maxPoolSize: 8,
        },
      },
      {
        id: 'invalid-trino',
        name: 'Broken Trino',
        driver: 'trino',
        settings: {
          host: 'trino.example.com',
          port: '8080',
          ssl: false,
        },
      },
      {
        id: 'vertica-1',
        name: 'Warehouse Vertica',
        driver: 'vertica',
        settings: {
          host: 'vertica.example.com',
          port: 5433,
          database: 'warehouse',
          schema: 'public',
          ssl: true,
          verifyServerCertificate: false,
        },
        activeSchemas: [
          { catalog: 'warehouse', schema: 'public' },
          { catalog: 'warehouse', schema: 'public' },
        ],
      },
      'broken-entry',
    ]);

    expect(parsed.invalidCount).toBe(2);
    expect(parsed.connections).toHaveLength(2);
    expect(parsed.connections[0]).toMatchObject({
      id: 'mysql-1',
      name: 'Warehouse MySQL',
      driver: 'mysql',
      settings: {
        host: 'mysql.example.com',
        port: 3306,
        database: 'warehouse',
        ssl: true,
        maxPoolSize: 8,
      },
    });
    expect(parsed.connections[1]).toMatchObject({
      id: 'vertica-1',
      name: 'Warehouse Vertica',
      driver: 'vertica',
      settings: {
        host: 'vertica.example.com',
        port: 5433,
        database: 'warehouse',
        schema: 'public',
        ssl: true,
        verifyServerCertificate: false,
      },
      activeSchemas: [{ catalog: 'warehouse', schema: 'public' }],
    });
  });

  it('builds stored configs from connection drafts without carrying duplicate schema selections', () => {
    const stored = buildStoredConnectionConfig(
      'pg-1',
      {
        name: 'Warehouse Postgres',
        driver: 'postgres',
        settings: {
          host: 'pg.example.com',
          port: 5432,
          database: 'warehouse',
          schema: 'analytics',
          ssl: true,
        },
      },
      [
        { catalog: 'warehouse', schema: 'analytics' },
        { catalog: 'warehouse', schema: 'analytics' },
        { catalog: 'warehouse', schema: 'reporting' },
      ],
    );

    expect(stored).toEqual({
      id: 'pg-1',
      name: 'Warehouse Postgres',
      driver: 'postgres',
      settings: {
        host: 'pg.example.com',
        port: 5432,
        database: 'warehouse',
        schema: 'analytics',
        ssl: true,
      },
      activeSchemas: [
        { catalog: 'warehouse', schema: 'analytics' },
        { catalog: 'warehouse', schema: 'reporting' },
      ],
    });
  });
});
