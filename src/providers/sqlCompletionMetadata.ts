import { Disposable } from 'vscode';

import type { CatalogInfo, ColumnInfo, SchemaInfo, TableInfo } from '../drivers/interfaces';
import type { ConnectionManager } from '../managers/connectionManager';
import type { DriverManager } from '../managers/driverManager';
import {
  filterCatalogsByConnectionScope,
  filterSchemasByConnectionScope,
  hasConnectionSchemaScope,
  isSchemaInConnectionScope,
} from '../metadata/schemaScope';
import type { SqlCompletionMetadataSnapshot, SqlParserBinding } from '../sql/types';
import type { StoredConnectionConfig } from '../types/connections';
import { getConnectionCatalog, getConnectionSchema } from '../types/connections';

const METADATA_CACHE_TTL_MS = 5 * 60 * 1000;
const METADATA_FETCH_DEBOUNCE_MS = 25;

interface CacheEntry<T> {
  readonly expiresAt: number;
  readonly promise: Promise<readonly T[]>;
}

interface MetadataSyncOptions {
  readonly includeColumns: boolean;
}

interface CompletionMetadataDefaults {
  readonly catalog?: string;
  readonly schema?: string;
}

interface SyncedSnapshotState extends CompletionMetadataDefaults {
  readonly scopeKey: string;
  readonly includesColumns: boolean;
}

interface PendingSnapshotSync {
  readonly scopeKey: string;
  readonly includesColumns: boolean;
  readonly promise: Promise<CompletionMetadataDefaults>;
}

function buildScopeKey(connection: StoredConnectionConfig): string {
  const activeSchemas = [...(connection.activeSchemas ?? [])]
    .sort((left, right) => {
      const catalogComparison = left.catalog.localeCompare(right.catalog);
      return catalogComparison !== 0 ? catalogComparison : left.schema.localeCompare(right.schema);
    })
    .map((selection) => `${selection.catalog}.${selection.schema}`)
    .join('|');

  return JSON.stringify({
    activeSchemas,
    catalog: getConnectionCatalog(connection),
    schema: getConnectionSchema(connection),
  });
}

function isCatalogInConnectionScope(
  connection: Pick<StoredConnectionConfig, 'activeSchemas'>,
  catalog: string,
): boolean {
  return (
    !hasConnectionSchemaScope(connection) ||
    connection.activeSchemas?.some((selection) => selection.catalog === catalog) === true
  );
}

export class SqlCompletionMetadataService extends Disposable {
  private readonly catalogsCache = new Map<string, CacheEntry<CatalogInfo>>();
  private readonly schemasCache = new Map<string, CacheEntry<SchemaInfo>>();
  private readonly tablesCache = new Map<string, CacheEntry<TableInfo>>();
  private readonly schemaColumnsCache = new Map<string, CacheEntry<ColumnInfo>>();
  private readonly syncedSnapshotState = new Map<string, SyncedSnapshotState>();
  private readonly pendingSnapshotSyncs = new Map<string, PendingSnapshotSync>();
  private metadataGeneration = 0;

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly driverManager: DriverManager,
    private readonly parser: SqlParserBinding,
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
    this.metadataGeneration += 1;
    this.catalogsCache.clear();
    this.schemasCache.clear();
    this.tablesCache.clear();
    this.schemaColumnsCache.clear();
    this.syncedSnapshotState.clear();
    this.pendingSnapshotSyncs.clear();
    this.parser.clearCompletionMetadata();
  }

  async ensureCompletionMetadata(
    connection: StoredConnectionConfig,
    options: MetadataSyncOptions,
  ): Promise<CompletionMetadataDefaults> {
    const scopeKey = buildScopeKey(connection);
    const syncedState = this.syncedSnapshotState.get(connection.id);
    if (
      syncedState &&
      syncedState.scopeKey === scopeKey &&
      (syncedState.includesColumns || !options.includeColumns)
    ) {
      return {
        catalog: syncedState.catalog,
        schema: syncedState.schema,
      };
    }

    const pendingSync = this.pendingSnapshotSyncs.get(connection.id);
    if (
      pendingSync &&
      pendingSync.scopeKey === scopeKey &&
      (pendingSync.includesColumns || !options.includeColumns)
    ) {
      return pendingSync.promise;
    }

    const syncPromise = this.syncCompletionMetadata(connection, scopeKey, options.includeColumns);
    this.pendingSnapshotSyncs.set(connection.id, {
      scopeKey,
      includesColumns: options.includeColumns,
      promise: syncPromise,
    });

    void syncPromise
      .then(
        () => {
          const pending = this.pendingSnapshotSyncs.get(connection.id);
          if (pending?.promise === syncPromise) {
            this.pendingSnapshotSyncs.delete(connection.id);
          }
        },
        () => {
          const pending = this.pendingSnapshotSyncs.get(connection.id);
          if (pending?.promise === syncPromise) {
            this.pendingSnapshotSyncs.delete(connection.id);
          }
        },
      );

    return syncPromise;
  }

  private async syncCompletionMetadata(
    connection: StoredConnectionConfig,
    scopeKey: string,
    includeColumns: boolean,
  ): Promise<CompletionMetadataDefaults> {
    const generation = this.metadataGeneration;
    const snapshot = await this.buildSnapshot(connection, includeColumns);
    const defaults = this.resolveDefaultsFromSnapshot(connection, snapshot);

    if (generation !== this.metadataGeneration) {
      return defaults;
    }

    const existingState = this.syncedSnapshotState.get(connection.id);
    if (
      existingState &&
      existingState.scopeKey === scopeKey &&
      existingState.includesColumns &&
      !includeColumns
    ) {
      // A table-only request arrived after we already synced a richer column snapshot
      // for the same scope. Keep the richer snapshot in WASM instead of downgrading it.
      return {
        catalog: existingState.catalog,
        schema: existingState.schema,
      };
    }

    this.parser.replaceCompletionMetadata(connection.id, snapshot);
    this.syncedSnapshotState.set(connection.id, {
      scopeKey,
      includesColumns: includeColumns,
      ...defaults,
    });

    return defaults;
  }

  private async buildSnapshot(
    connection: StoredConnectionConfig,
    includeColumns: boolean,
  ): Promise<SqlCompletionMetadataSnapshot> {
    const catalogs = await this.getCatalogs(connection);
    const schemaGroups = await Promise.all(
      catalogs.map((catalog) => this.getSchemas(connection, catalog.name)),
    );
    const schemas = schemaGroups.flat();
    const tableGroups = await Promise.all(
      schemas.map((schema) => this.getTables(connection, schema.catalog, schema.name)),
    );
    const columnGroups = includeColumns
      ? await Promise.all(
          schemas.map((schema) => this.getSchemaColumns(connection, schema.catalog, schema.name)),
        )
      : [];

    return {
      catalogs,
      schemas,
      tables: tableGroups.flat(),
      columns: columnGroups.flat(),
    };
  }

  private resolveDefaultsFromSnapshot(
    connection: StoredConnectionConfig,
    snapshot: SqlCompletionMetadataSnapshot,
  ): CompletionMetadataDefaults {
    const catalog =
      getConnectionCatalog(connection) &&
      isCatalogInConnectionScope(connection, getConnectionCatalog(connection) as string) &&
      snapshot.catalogs.some((catalogEntry) => catalogEntry.name === getConnectionCatalog(connection))
        ? getConnectionCatalog(connection)
        : snapshot.catalogs.length === 1
          ? snapshot.catalogs[0]?.name
          : undefined;

    if (!catalog) {
      return {};
    }

    const schemas = snapshot.schemas.filter((schema) => schema.catalog === catalog);
    const schema =
      getConnectionSchema(connection) &&
      isSchemaInConnectionScope(connection, catalog, getConnectionSchema(connection) as string) &&
      schemas.some((schemaEntry) => schemaEntry.name === getConnectionSchema(connection))
        ? getConnectionSchema(connection)
        : schemas.length === 1
          ? schemas[0]?.name
          : undefined;

    return {
      catalog,
      schema,
    };
  }

  private async getCatalogs(connection: StoredConnectionConfig): Promise<readonly CatalogInfo[]> {
    const catalogs = await this.getCachedList(this.catalogsCache, connection.id, () =>
      this.driverManager.getCatalogs(connection),
    );
    return filterCatalogsByConnectionScope(connection, catalogs);
  }

  private async getSchemas(
    connection: StoredConnectionConfig,
    catalog: string,
  ): Promise<readonly SchemaInfo[]> {
    if (catalog.trim().length === 0) {
      return [];
    }

    const schemas = await this.getCachedList(this.schemasCache, `${connection.id}:${catalog}`, () =>
      this.driverManager.getSchemas(connection, catalog),
    );
    return filterSchemasByConnectionScope(connection, schemas);
  }

  private async getTables(
    connection: StoredConnectionConfig,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]> {
    if (catalog.trim().length === 0 || schema.trim().length === 0) {
      return [];
    }

    if (!isSchemaInConnectionScope(connection, catalog, schema)) {
      return [];
    }

    return this.getCachedList(this.tablesCache, `${connection.id}:${catalog}:${schema}`, () =>
      this.driverManager.getTables(connection, catalog, schema),
    );
  }

  private async getSchemaColumns(
    connection: StoredConnectionConfig,
    catalog: string,
    schema: string,
  ): Promise<readonly ColumnInfo[]> {
    if (catalog.trim().length === 0 || schema.trim().length === 0) {
      return [];
    }

    if (!isSchemaInConnectionScope(connection, catalog, schema)) {
      return [];
    }

    return this.getCachedList(this.schemaColumnsCache, `${connection.id}:${catalog}:${schema}`, () =>
      this.driverManager.getSchemaColumns(connection, catalog, schema),
    );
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

    const promise = new Promise<readonly T[]>((resolve, reject) => {
      setTimeout(() => {
        void load().then(resolve).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          reject(new Error(`DBeagle could not load completion metadata for ${key}. ${message}`));
        });
      }, METADATA_FETCH_DEBOUNCE_MS);
    });
    const guardedPromise = promise.catch((error) => {
      cache.delete(key);
      throw error;
    });
    // Cache the pending promise immediately so callers that arrive before the debounce
    // timer fires still reuse the same in-flight load instead of scheduling another one.
    cache.set(key, {
      expiresAt: now + METADATA_CACHE_TTL_MS,
      promise: guardedPromise,
    });

    return guardedPromise;
  }
}
