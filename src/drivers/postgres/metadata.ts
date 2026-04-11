import type {
  CatalogInfo,
  ColumnInfo,
  QueryResult,
  SchemaInfo,
  TableInfo,
} from '../interfaces';
import type {
  PostgresBoundedQueryRequest,
  PostgresRuntimeState,
} from './shared';
import { buildMetadataRequest } from './shared';

type PostgresBoundedRunner = (
  state: PostgresRuntimeState,
  request: PostgresBoundedQueryRequest,
) => Promise<QueryResult>;

export async function getPostgresCatalogs(
  state: PostgresRuntimeState,
): Promise<readonly CatalogInfo[]> {
  return [{ name: state.resolvedDatabase }];
}

export async function getPostgresSchemas(
  state: PostgresRuntimeState,
  catalog: string,
  runBoundedQuery: PostgresBoundedRunner,
): Promise<readonly SchemaInfo[]> {
  if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      "SELECT schema_name " +
        "FROM information_schema.schemata " +
        'WHERE catalog_name = $1 ' +
        "AND schema_name NOT LIKE 'pg_toast%' " +
        "AND schema_name NOT LIKE 'pg_temp_%' " +
        'ORDER BY schema_name',
      [state.resolvedDatabase],
    ),
  );

  return result.rows.flatMap((row) => {
    const name = typeof row[0] === 'string' ? row[0] : undefined;
    return name ? [{ catalog: state.resolvedDatabase, name }] : [];
  });
}

export async function getPostgresTables(
  state: PostgresRuntimeState,
  catalog: string,
  schema: string,
  runBoundedQuery: PostgresBoundedRunner,
): Promise<readonly TableInfo[]> {
  if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT table_name, table_type ' +
        'FROM information_schema.tables ' +
        'WHERE table_catalog = $1 ' +
        'AND table_schema = $2 ' +
        "AND table_type IN ('BASE TABLE', 'VIEW') " +
        'ORDER BY table_name',
      [state.resolvedDatabase, schema],
    ),
  );

  return result.rows.flatMap((row) => {
    const name = typeof row[0] === 'string' ? row[0] : undefined;
    if (!name) {
      return [];
    }

    return [
      {
        catalog: state.resolvedDatabase,
        schema,
        name,
        type: String(row[1]).toUpperCase() === 'VIEW' ? 'view' : 'table',
      },
    ];
  });
}

export async function getPostgresSchemaColumns(
  state: PostgresRuntimeState,
  catalog: string,
  schema: string,
  runBoundedQuery: PostgresBoundedRunner,
): Promise<readonly ColumnInfo[]> {
  if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT table_name, column_name, data_type, is_nullable ' +
        'FROM information_schema.columns ' +
        'WHERE table_catalog = $1 ' +
        'AND table_schema = $2 ' +
        'ORDER BY table_name, ordinal_position',
      [state.resolvedDatabase, schema],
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
        catalog: state.resolvedDatabase,
        schema,
        table,
        name,
        type,
        nullable: String(row[3]).toUpperCase() === 'YES',
      },
    ];
  });
}

export async function getPostgresColumns(
  state: PostgresRuntimeState,
  catalog: string,
  schema: string,
  table: string,
  runBoundedQuery: PostgresBoundedRunner,
): Promise<readonly ColumnInfo[]> {
  if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT column_name, data_type, is_nullable ' +
        'FROM information_schema.columns ' +
        'WHERE table_catalog = $1 ' +
        'AND table_schema = $2 ' +
        'AND table_name = $3 ' +
        'ORDER BY ordinal_position',
      [state.resolvedDatabase, schema, table],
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
        catalog: state.resolvedDatabase,
        schema,
        table,
        name,
        type,
        nullable: String(row[2]).toUpperCase() === 'YES',
      },
    ];
  });
}
