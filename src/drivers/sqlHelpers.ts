import type { DriverId, TableReference } from './interfaces';

function trimSql(sql: string): string {
  return sql.trim().replace(/;+\s*$/u, '');
}

function escapeAnsiIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function escapeMySqlIdentifier(value: string): string {
  return `\`${value.replaceAll('`', '``')}\``;
}

function escapeSqlServerIdentifier(value: string): string {
  return `[${value.replaceAll(']', ']]')}]`;
}

function quoteIdentifier(driverId: DriverId, value: string): string {
  switch (driverId) {
    case 'mysql':
      return escapeMySqlIdentifier(value);
    case 'mssql':
      return escapeSqlServerIdentifier(value);
    default:
      return escapeAnsiIdentifier(value);
  }
}

export function buildQualifiedTableName(driverId: DriverId, table: TableReference): string {
  const parts =
    driverId === 'postgres' || driverId === 'vertica'
      ? [table.schema, table.table]
      : driverId === 'mysql' && (table.schema.length === 0 || table.schema === table.catalog)
        ? [table.catalog, table.table]
        : [table.catalog, table.schema, table.table];

  return parts
    .filter((part) => part.trim().length > 0)
    .map((part) => quoteIdentifier(driverId, part))
    .join('.');
}

export function buildLimitedSql(driverId: DriverId, sql: string, rowLimit: number): string {
  const trimmed = trimSql(sql);

  switch (driverId) {
    case 'mssql':
      return `SELECT TOP (${rowLimit}) * FROM (${trimmed}) AS dbeagle_limited_query`;
    default:
      return `SELECT * FROM (${trimmed}) AS dbeagle_limited_query LIMIT ${rowLimit}`;
  }
}

export function buildTablePreviewSql(
  driverId: DriverId,
  table: TableReference,
  rowLimit: number,
): string {
  const qualifiedTableName = buildQualifiedTableName(driverId, table);

  switch (driverId) {
    case 'mssql':
      return `SELECT TOP (${rowLimit}) * FROM ${qualifiedTableName}`;
    default:
      return `SELECT * FROM ${qualifiedTableName} LIMIT ${rowLimit}`;
  }
}
