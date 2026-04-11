import type {
  CatalogInfo,
  ColumnInfo,
  QueryResult,
  SchemaInfo,
  TableInfo,
} from '../interfaces';
import type {
  MySqlBoundedQueryRequest,
  MySqlRuntimeState,
} from './shared';
import { buildMetadataRequest } from './shared';

type MySqlBoundedRunner = (
  state: MySqlRuntimeState,
  request: MySqlBoundedQueryRequest,
) => Promise<QueryResult>;

export async function getMySqlCatalogs(
  state: MySqlRuntimeState,
  runBoundedQuery: MySqlBoundedRunner,
): Promise<readonly CatalogInfo[]> {
  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT schema_name FROM information_schema.schemata ORDER BY schema_name',
    ),
  );

  return result.rows.flatMap((row) => {
    const name = typeof row[0] === 'string' ? row[0] : undefined;
    return name ? [{ name }] : [];
  });
}

export async function getMySqlSchemas(
  state: MySqlRuntimeState,
  catalog: string,
  runBoundedQuery: MySqlBoundedRunner,
): Promise<readonly SchemaInfo[]> {
  if (catalog.trim().length === 0) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT schema_name FROM information_schema.schemata WHERE schema_name = ? ORDER BY schema_name',
      [catalog],
    ),
  );

  return result.rows.flatMap((row) => {
    const name = typeof row[0] === 'string' ? row[0] : undefined;
    return name ? [{ catalog: name, name }] : [];
  });
}

export async function getMySqlTables(
  state: MySqlRuntimeState,
  catalog: string,
  schema: string,
  runBoundedQuery: MySqlBoundedRunner,
): Promise<readonly TableInfo[]> {
  if (catalog.trim().length === 0 || (schema.trim().length > 0 && schema !== catalog)) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT table_name, table_type ' +
        'FROM information_schema.tables ' +
        'WHERE table_schema = ? ' +
        "AND table_type IN ('BASE TABLE', 'VIEW') " +
        'ORDER BY table_name',
      [catalog],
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
        schema: catalog,
        name,
        type: String(row[1]).toUpperCase() === 'VIEW' ? 'view' : 'table',
      },
    ];
  });
}

export async function getMySqlSchemaColumns(
  state: MySqlRuntimeState,
  catalog: string,
  schema: string,
  runBoundedQuery: MySqlBoundedRunner,
): Promise<readonly ColumnInfo[]> {
  if (catalog.trim().length === 0 || (schema.trim().length > 0 && schema !== catalog)) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT table_name, column_name, data_type, is_nullable ' +
        'FROM information_schema.columns ' +
        'WHERE table_schema = ? ' +
        'ORDER BY table_name, ordinal_position',
      [catalog],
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
        schema: catalog,
        table,
        name,
        type,
        nullable: String(row[3]).toUpperCase() === 'YES',
      },
    ];
  });
}

export async function getMySqlColumns(
  state: MySqlRuntimeState,
  catalog: string,
  schema: string,
  table: string,
  runBoundedQuery: MySqlBoundedRunner,
): Promise<readonly ColumnInfo[]> {
  if (
    catalog.trim().length === 0 ||
    table.trim().length === 0 ||
    (schema.trim().length > 0 && schema !== catalog)
  ) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT column_name, data_type, is_nullable ' +
        'FROM information_schema.columns ' +
        'WHERE table_schema = ? ' +
        'AND table_name = ? ' +
        'ORDER BY ordinal_position',
      [catalog, table],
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
        schema: catalog,
        table,
        name,
        type,
        nullable: String(row[2]).toUpperCase() === 'YES',
      },
    ];
  });
}
