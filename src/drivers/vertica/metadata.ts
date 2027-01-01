import type {
  CatalogInfo,
  ColumnInfo,
  QueryResult,
  SchemaInfo,
  TableInfo,
} from '../interfaces';
import type {
  VerticaBoundedQueryRequest,
  VerticaRuntimeState,
} from './shared';
import {
  buildMetadataRequest,
  isVerticaNullable,
} from './shared';

type VerticaBoundedRunner = (
  state: VerticaRuntimeState,
  request: VerticaBoundedQueryRequest,
) => Promise<QueryResult>;

export async function getVerticaCatalogs(
  state: VerticaRuntimeState,
): Promise<readonly CatalogInfo[]> {
  return [{ name: state.resolvedDatabase }];
}

export async function getVerticaSchemas(
  state: VerticaRuntimeState,
  catalog: string,
  runBoundedQuery: VerticaBoundedRunner,
): Promise<readonly SchemaInfo[]> {
  if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT schema_name ' +
        'FROM v_catalog.schemata ' +
        'WHERE is_system_schema = false ' +
        'ORDER BY schema_name',
    ),
  );

  return result.rows.flatMap((row) => {
    const name = typeof row[0] === 'string' ? row[0] : undefined;
    return name ? [{ catalog: state.resolvedDatabase, name }] : [];
  });
}

export async function getVerticaTables(
  state: VerticaRuntimeState,
  catalog: string,
  schema: string,
  runBoundedQuery: VerticaBoundedRunner,
): Promise<readonly TableInfo[]> {
  if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT table_name, relation_type ' +
        'FROM (' +
        "  SELECT table_name, 'table' AS relation_type " +
        '  FROM v_catalog.tables ' +
        '  WHERE LOWER(table_schema) = LOWER(?) ' +
        '  AND is_system_table = false ' +
        '  AND is_temp_table = false ' +
        '  UNION ALL ' +
        "  SELECT table_name, 'view' AS relation_type " +
        '  FROM v_catalog.views ' +
        '  WHERE LOWER(table_schema) = LOWER(?) ' +
        '  AND is_system_view = false' +
        ') relations ' +
        'ORDER BY table_name',
      [schema, schema],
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
        type: String(row[1]).toLowerCase() === 'view' ? 'view' : 'table',
      },
    ];
  });
}

export async function getVerticaSchemaColumns(
  state: VerticaRuntimeState,
  catalog: string,
  schema: string,
  runBoundedQuery: VerticaBoundedRunner,
): Promise<readonly ColumnInfo[]> {
  if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT table_name, column_name, data_type, is_nullable ' +
        'FROM v_catalog.columns ' +
        'WHERE LOWER(table_schema) = LOWER(?) ' +
        'AND is_system_table = false ' +
        'ORDER BY table_name, ordinal_position',
      [schema],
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
        nullable: isVerticaNullable(row[3]),
      },
    ];
  });
}

export async function getVerticaColumns(
  state: VerticaRuntimeState,
  catalog: string,
  schema: string,
  table: string,
  runBoundedQuery: VerticaBoundedRunner,
): Promise<readonly ColumnInfo[]> {
  if (catalog.length > 0 && catalog !== state.resolvedDatabase) {
    return [];
  }

  const result = await runBoundedQuery(
    state,
    buildMetadataRequest(
      state.connection,
      'SELECT column_name, data_type, is_nullable ' +
        'FROM v_catalog.columns ' +
        'WHERE LOWER(table_schema) = LOWER(?) ' +
        'AND LOWER(table_name) = LOWER(?) ' +
        'AND is_system_table = false ' +
        'ORDER BY ordinal_position',
      [schema, table],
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
        nullable: isVerticaNullable(row[2]),
      },
    ];
  });
}
