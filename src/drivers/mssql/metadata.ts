import type {
  CatalogInfo,
  ColumnInfo,
  QueryResult,
  SchemaInfo,
  TableInfo,
} from '../interfaces';
import type {
  MssqlBoundedQueryRequest,
  MssqlRuntimeState,
} from './shared';
import {
  buildMetadataRequest,
  escapeSqlServerIdentifier,
  escapeSqlStringLiteral,
} from './shared';

type MssqlBoundedRunner = (
  state: MssqlRuntimeState,
  request: MssqlBoundedQueryRequest,
) => Promise<QueryResult>;

export async function getMssqlCatalogs(
  state: MssqlRuntimeState,
  runBoundedQuery: MssqlBoundedRunner,
): Promise<readonly CatalogInfo[]> {
  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT name FROM sys.databases WHERE state_desc = N\'ONLINE\' AND HAS_DBACCESS(name) = 1 ORDER BY name',
    ),
  );

  return result.rows.flatMap((row) => {
    const name = typeof row[0] === 'string' ? row[0] : undefined;
    return name ? [{ name }] : [];
  });
}

export async function getMssqlSchemas(
  state: MssqlRuntimeState,
  catalog: string,
  runBoundedQuery: MssqlBoundedRunner,
): Promise<readonly SchemaInfo[]> {
  if (catalog.trim().length === 0) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      `SELECT schema_name ` +
        `FROM ${escapeSqlServerIdentifier(catalog)}.information_schema.schemata ` +
        'ORDER BY schema_name',
    ),
  );

  return result.rows.flatMap((row) => {
    const name = typeof row[0] === 'string' ? row[0] : undefined;
    return name ? [{ catalog, name }] : [];
  });
}

export async function getMssqlTables(
  state: MssqlRuntimeState,
  catalog: string,
  schema: string,
  runBoundedQuery: MssqlBoundedRunner,
): Promise<readonly TableInfo[]> {
  if (catalog.trim().length === 0 || schema.trim().length === 0) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      `SELECT table_name, table_type ` +
        `FROM ${escapeSqlServerIdentifier(catalog)}.information_schema.tables ` +
        `WHERE table_schema = ${escapeSqlStringLiteral(schema)} ` +
        `AND table_type IN (N'BASE TABLE', N'VIEW') ` +
        'ORDER BY table_name',
    ),
  );

  return result.rows.flatMap((row) => {
    const name = typeof row[0] === 'string' ? row[0] : undefined;
    if (!name) {
      return [];
    }

    return [
      {
        catalog,
        schema,
        name,
        type: String(row[1]).toUpperCase() === 'VIEW' ? 'view' : 'table',
      },
    ];
  });
}

export async function getMssqlSchemaColumns(
  state: MssqlRuntimeState,
  catalog: string,
  schema: string,
  runBoundedQuery: MssqlBoundedRunner,
): Promise<readonly ColumnInfo[]> {
  if (catalog.trim().length === 0 || schema.trim().length === 0) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      `SELECT table_name, column_name, data_type, is_nullable ` +
        `FROM ${escapeSqlServerIdentifier(catalog)}.information_schema.columns ` +
        `WHERE table_schema = ${escapeSqlStringLiteral(schema)} ` +
        'ORDER BY table_name, ordinal_position',
    ),
  );

  return result.rows.flatMap((row) => {
    const table = typeof row[0] === 'string' ? row[0] : undefined;
    const name = typeof row[1] === 'string' ? row[1] : undefined;
    const type = typeof row[2] === 'string' ? row[2] : undefined;
    if (!table || !name || !type) {
      return [];
    }

    return [
      {
        catalog,
        schema,
        table,
        name,
        type,
        nullable: String(row[3]).toUpperCase() === 'YES',
      },
    ];
  });
}

export async function getMssqlColumns(
  state: MssqlRuntimeState,
  catalog: string,
  schema: string,
  table: string,
  runBoundedQuery: MssqlBoundedRunner,
): Promise<readonly ColumnInfo[]> {
  if (catalog.trim().length === 0 || schema.trim().length === 0 || table.trim().length === 0) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      `SELECT column_name, data_type, is_nullable ` +
        `FROM ${escapeSqlServerIdentifier(catalog)}.information_schema.columns ` +
        `WHERE table_schema = ${escapeSqlStringLiteral(schema)} ` +
        `AND table_name = ${escapeSqlStringLiteral(table)} ` +
        'ORDER BY ordinal_position',
    ),
  );

  return result.rows.flatMap((row) => {
    const name = typeof row[0] === 'string' ? row[0] : undefined;
    const type = typeof row[1] === 'string' ? row[1] : undefined;
    if (!name || !type) {
      return [];
    }

    return [
      {
        catalog,
        schema,
        table,
        name,
        type,
        nullable: String(row[2]).toUpperCase() === 'YES',
      },
    ];
  });
}
