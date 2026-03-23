import { Disposable } from 'vscode';

import type { CatalogInfo, ColumnInfo, SchemaInfo, TableInfo } from '../drivers/interfaces';
import type { ConnectionManager } from '../managers/connectionManager';
import type { DriverManager } from '../managers/driverManager';
import type { StoredConnectionConfig } from '../types/connections';

// Keep metadata warm across short authoring bursts without pinning stale catalog data for too long.
const METADATA_CACHE_TTL_MS = 5 * 60 * 1000;

interface CacheEntry<T> {
  readonly expiresAt: number;
  readonly promise: Promise<readonly T[]>;
}

export class SqlCompletionMetadataService extends Disposable {
  private readonly catalogsCache = new Map<string, CacheEntry<CatalogInfo>>();
  private readonly schemasCache = new Map<string, CacheEntry<SchemaInfo>>();
  private readonly tablesCache = new Map<string, CacheEntry<TableInfo>>();
  private readonly schemaColumnsCache = new Map<string, CacheEntry<ColumnInfo>>();

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly driverManager: DriverManager,
  ) {
    const connectionChangeDisposable = connectionManager.onDidChangeConnections(() => {
      this.clear();
    });

    super(() => {
      connectionChangeDisposable.dispose();
      this.clear();
    });
  }

  getActiveConnection(): StoredConnectionConfig | undefined {
    return this.connectionManager.getActiveConnection();
  }

  clear(): void {
    this.catalogsCache.clear();
    this.schemasCache.clear();
    this.tablesCache.clear();
    this.schemaColumnsCache.clear();
  }

  async getCatalogs(connection: StoredConnectionConfig): Promise<readonly CatalogInfo[]> {
    return this.getCachedList(this.catalogsCache, connection.id, () => this.driverManager.getCatalogs(connection));
  }

  async getSchemas(
    connection: StoredConnectionConfig,
    catalog: string,
  ): Promise<readonly SchemaInfo[]> {
    if (catalog.trim().length === 0) {
      return [];
    }

    return this.getCachedList(this.schemasCache, `${connection.id}:${catalog}`, () =>
      this.driverManager.getSchemas(connection, catalog),
    );
  }

  async getTables(
    connection: StoredConnectionConfig,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]> {
    if (catalog.trim().length === 0 || schema.trim().length === 0) {
      return [];
    }

    return this.getCachedList(this.tablesCache, `${connection.id}:${catalog}:${schema}`, () =>
      this.driverManager.getTables(connection, catalog, schema),
    );
  }

  async getTablesAcrossCatalog(
    connection: StoredConnectionConfig,
    catalog: string,
  ): Promise<readonly TableInfo[]> {
    const schemas = await this.getSchemas(connection, catalog);
    const tableGroups = await Promise.all(
      schemas.map((schema) => this.getTables(connection, catalog, schema.name)),
    );

    return tableGroups.flat();
  }

  async getSchemaColumns(
    connection: StoredConnectionConfig,
    catalog: string,
    schema: string,
  ): Promise<readonly ColumnInfo[]> {
    if (catalog.trim().length === 0 || schema.trim().length === 0) {
      return [];
    }

    return this.getCachedList(this.schemaColumnsCache, `${connection.id}:${catalog}:${schema}`, () =>
      this.driverManager.getSchemaColumns(connection, catalog, schema),
    );
  }

  async getColumnsForTable(
    connection: StoredConnectionConfig,
    catalog: string,
    schema: string,
    table: string,
  ): Promise<readonly ColumnInfo[]> {
    if (table.trim().length === 0) {
      return [];
    }

    const schemaColumns = await this.getSchemaColumns(connection, catalog, schema);
    return schemaColumns.filter((column) => column.table === table);
  }

  private getCachedList<T>(
    cache: Map<string, CacheEntry<T>>,
    key: string,
    load: () => Promise<readonly T[]>,
  ): Promise<readonly T[]> {
    const now = Date.now();
    const existing = cache.get(key);
    if (existing && existing.expiresAt > now) {
      return existing.promise;
    }

    const promise = load().catch((error: unknown) => {
      console.warn(`DBeagle: metadata load failed for ${key}.`, error);
      return [];
    });
    cache.set(key, {
      expiresAt: now + METADATA_CACHE_TTL_MS,
      promise,
    });

    return promise;
  }
}
