import { describe, expect, it } from 'vitest';

import { buildLimitedSql, buildQualifiedTableName, buildTablePreviewSql } from '../src/drivers/sqlHelpers';

describe('driver SQL helpers', () => {
  it('builds Trino/PostgreSQL-style limited SQL with LIMIT wrapping', () => {
    expect(buildLimitedSql('trino', 'SELECT 1;', 25)).toBe(
      'SELECT * FROM (SELECT 1) AS dbeagle_limited_query LIMIT 25',
    );
  });

  it('builds SQL Server limited SQL with TOP wrapping', () => {
    expect(buildLimitedSql('mssql', 'SELECT * FROM orders', 10)).toBe(
      'SELECT TOP (10) * FROM (SELECT * FROM orders) AS dbeagle_limited_query',
    );
  });

  it('quotes preview SQL per driver', () => {
    expect(
      buildTablePreviewSql(
        'postgres',
        {
          catalog: 'warehouse',
          schema: 'analytics',
          table: 'orders',
        },
        100,
      ),
    ).toBe('SELECT * FROM "analytics"."orders" LIMIT 100');

    expect(
      buildTablePreviewSql(
        'trino',
        {
          catalog: 'sales',
          schema: 'analytics',
          table: 'orders',
        },
        100,
      ),
    ).toBe('SELECT * FROM "sales"."analytics"."orders" LIMIT 100');

    expect(
      buildTablePreviewSql(
        'mysql',
        {
          catalog: 'warehouse',
          schema: 'warehouse',
          table: 'orders',
        },
        100,
      ),
    ).toBe('SELECT * FROM `warehouse`.`orders` LIMIT 100');

    expect(
      buildTablePreviewSql(
        'mssql',
        {
          catalog: 'warehouse',
          schema: 'dbo',
          table: 'orders',
        },
        100,
      ),
    ).toBe('SELECT TOP (100) * FROM [warehouse].[dbo].[orders]');

    expect(
      buildTablePreviewSql(
        'vertica',
        {
          catalog: 'warehouse',
          schema: 'analytics',
          table: 'orders',
        },
        100,
      ),
    ).toBe('SELECT * FROM "analytics"."orders" LIMIT 100');
  });

  it('qualifies identifiers using the driver-specific escaping rules', () => {
    expect(
      buildQualifiedTableName('postgres', {
        catalog: 'warehouse',
        schema: 'analytics.team',
        table: 'orders"daily',
      }),
    ).toBe('"analytics.team"."orders""daily"');

    expect(
      buildQualifiedTableName('mysql', {
        catalog: 'warehouse`prod',
        schema: 'warehouse`prod',
        table: 'orders`daily',
      }),
    ).toBe('`warehouse``prod`.`orders``daily`');

    expect(
      buildQualifiedTableName('mssql', {
        catalog: 'warehouse]',
        schema: 'dbo]',
        table: 'orders]daily',
      }),
    ).toBe('[warehouse]]].[dbo]]].[orders]]daily]');
  });
});
