import type { CatalogInfo, SchemaInfo } from '../drivers/interfaces';
import type { ConnectionSchemaSelection, StoredConnectionConfig } from '../types/connections';

function toScopeKey(catalog: string, schema: string): string {
  return `${catalog}\u0000${schema}`;
}

export function normalizeConnectionSchemaSelections(
  value: readonly ConnectionSchemaSelection[] | undefined,
): readonly ConnectionSchemaSelection[] | undefined {
  if (!value) {
    return undefined;
  }

  const deduped = new Map<string, ConnectionSchemaSelection>();
  for (const candidate of value) {
    if (
      !candidate ||
      typeof candidate.catalog !== 'string' ||
      typeof candidate.schema !== 'string'
    ) {
      continue;
    }

    const catalog = candidate.catalog.trim();
    const schema = candidate.schema.trim();
    if (catalog.length === 0 || schema.length === 0) {
      continue;
    }

    deduped.set(toScopeKey(catalog, schema), { catalog, schema });
  }

  if (deduped.size === 0) {
    return undefined;
  }

  return [...deduped.values()].sort((left, right) => {
    const catalogComparison = left.catalog.localeCompare(right.catalog);
    return catalogComparison !== 0 ? catalogComparison : left.schema.localeCompare(right.schema);
  });
}

export function hasConnectionSchemaScope(connection: Pick<StoredConnectionConfig, 'activeSchemas'>): boolean {
  return (connection.activeSchemas?.length ?? 0) > 0;
}

export function isSchemaInConnectionScope(
  connection: Pick<StoredConnectionConfig, 'activeSchemas'>,
  catalog: string,
  schema: string,
): boolean {
  // No explicit schema selection means the connection should continue to expose
  // every schema, which matches the "leave everything unchecked" UX.
  if (!hasConnectionSchemaScope(connection)) {
    return true;
  }

  return connection.activeSchemas?.some(
    (selection) => selection.catalog === catalog && selection.schema === schema,
  ) ?? false;
}

export function filterCatalogsByConnectionScope(
  connection: Pick<StoredConnectionConfig, 'activeSchemas'>,
  catalogs: readonly CatalogInfo[],
): readonly CatalogInfo[] {
  if (!hasConnectionSchemaScope(connection)) {
    return catalogs;
  }

  const activeCatalogs = new Set(connection.activeSchemas?.map((selection) => selection.catalog));
  return catalogs.filter((catalog) => activeCatalogs.has(catalog.name));
}

export function filterSchemasByConnectionScope(
  connection: Pick<StoredConnectionConfig, 'activeSchemas'>,
  schemas: readonly SchemaInfo[],
): readonly SchemaInfo[] {
  if (!hasConnectionSchemaScope(connection)) {
    return schemas;
  }

  const activeSchemaKeys = new Set(
    connection.activeSchemas?.map((selection) => toScopeKey(selection.catalog, selection.schema)),
  );
  return schemas.filter((schema) => activeSchemaKeys.has(toScopeKey(schema.catalog, schema.name)));
}

export function describeConnectionSchemaScope(
  connection: Pick<StoredConnectionConfig, 'activeSchemas'>,
): string | undefined {
  const activeSchemaCount = connection.activeSchemas?.length ?? 0;
  if (activeSchemaCount === 0) {
    return undefined;
  }

  return `${activeSchemaCount} active schema${activeSchemaCount === 1 ? '' : 's'}`;
}
