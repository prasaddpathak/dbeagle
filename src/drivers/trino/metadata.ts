import type {
  BoundedQueryRequest,
  CatalogInfo,
  ColumnInfo,
  DatabaseConnection,
  QueryResult,
  SchemaInfo,
  TableInfo,
} from '../interfaces';
import { escapeSqlIdentifier, escapeSqlString, inferTableType } from './shared';
import { requireTrinoDatabaseConnection } from './config';

type MetadataExecutor = (request: BoundedQueryRequest) => Promise<QueryResult>;

function buildMetadataRequest(
  connection: DatabaseConnection,
  sql: string,
): BoundedQueryRequest {
  const trinoConnection = requireTrinoDatabaseConnection(connection);
  return {
    kind: 'bounded',
    sql,
    rowLimit: 10_000,
    purpose: 'metadata',
    timeoutSeconds: trinoConnection.config.settings.timeoutSeconds,
  };
}

export async function loadCatalogs(
  connection: DatabaseConnection,
  execute: MetadataExecutor,
): Promise<readonly CatalogInfo[]> {
  const result = await execute(buildMetadataRequest(connection, 'SHOW CATALOGS'));

  return result.rows.flatMap((row) => {
    const name = typeof row[0] === 'string' ? row[0] : undefined;
    return name ? [{ name }] : [];
  });
}

export async function loadSchemas(
  connection: DatabaseConnection,
  catalog: string,
  execute: MetadataExecutor,
): Promise<readonly SchemaInfo[]> {
  const result = await execute(
    buildMetadataRequest(
      connection,
      `SELECT schema_name FROM ${escapeSqlIdentifier(catalog)}.information_schema.schemata ORDER BY schema_name`,
    ),
  );

  return result.rows.flatMap((row) => {
    const name = typeof row[0] === 'string' ? row[0] : undefined;
    return name ? [{ catalog, name }] : [];
  });
}

export async function loadTables(
  connection: DatabaseConnection,
  catalog: string,
  schema: string,
  execute: MetadataExecutor,
): Promise<readonly TableInfo[]> {
  const result = await execute(
    buildMetadataRequest(
      connection,
      `SELECT table_name, table_type ` +
        `FROM ${escapeSqlIdentifier(catalog)}.information_schema.tables ` +
        `WHERE table_schema = '${escapeSqlString(schema.toLowerCase())}' ` +
        `ORDER BY table_name`,
    ),
  );

  return result.rows.flatMap((row) => {
    const name = typeof row[0] === 'string' ? row[0] : undefined;
    return name
      ? [
          {
            catalog,
            schema,
            name,
            type: inferTableType(row[1]),
          },
        ]
      : [];
  });
}

export async function loadColumns(
  connection: DatabaseConnection,
  catalog: string,
  schema: string,
  table: string,
  execute: MetadataExecutor,
): Promise<readonly ColumnInfo[]> {
  const result = await execute(
    buildMetadataRequest(
      connection,
      `SELECT column_name, data_type, is_nullable ` +
        `FROM ${escapeSqlIdentifier(catalog)}.information_schema.columns ` +
        `WHERE table_schema = '${escapeSqlString(schema.toLowerCase())}' ` +
        `AND table_name = '${escapeSqlString(table.toLowerCase())}' ` +
        `ORDER BY ordinal_position`,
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

export async function loadSchemaColumns(
  connection: DatabaseConnection,
  catalog: string,
  schema: string,
  execute: MetadataExecutor,
): Promise<readonly ColumnInfo[]> {
  const result = await execute(
    buildMetadataRequest(
      connection,
      `SELECT table_name, column_name, data_type, is_nullable ` +
        `FROM ${escapeSqlIdentifier(catalog)}.information_schema.columns ` +
        `WHERE table_schema = '${escapeSqlString(schema.toLowerCase())}' ` +
        `ORDER BY table_name, ordinal_position`,
    ),
  );

  return toColumnInfos(result, catalog, schema);
}

function toColumnInfos(
  result: QueryResult,
  catalog: string,
  schema: string,
): readonly ColumnInfo[] {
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
