import {
  Event,
  EventEmitter,
  TreeDataProvider,
  TreeItem,
  Uri,
  window,
} from 'vscode';

import { COMMANDS } from '../constants';
import { ConnectionManager } from '../managers/connectionManager';
import { DriverManager } from '../managers/driverManager';
import {
  filterCatalogsByConnectionScope,
  filterSchemasByConnectionScope,
  hasConnectionSchemaScope,
} from '../metadata/schemaScope';
import {
  buildIdentifierPath,
  ConnectionTreeItem,
  type ConnectionTreeItemState,
  ROOT_ITEMS,
  createCatalogItem,
  createColumnItem,
  createMessageItem,
  createRootConnectionItem,
  createSchemaItem,
  createTableItem,
  getCatalogCacheKey,
  getConnectionCacheKey,
  getRequiredValue,
  getSchemaCacheKey,
  getTableCacheKey,
  toTreeItems,
} from './connectionTreeItems';
import { getConnectionCatalog, getConnectionSchema } from '../types/connections';

export class ConnectionTreeProvider implements TreeDataProvider<ConnectionTreeItem> {
  private readonly onDidChangeTreeDataEmitter = new EventEmitter<ConnectionTreeItem | undefined | void>();
  private readonly childCache = new Map<string, Promise<readonly ConnectionTreeItemState[]>>();
  private readonly loadErrorKeys = new Set<string>();

  readonly onDidChangeTreeData: Event<ConnectionTreeItem | undefined | void> =
    this.onDidChangeTreeDataEmitter.event;

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly driverManager: DriverManager,
    private readonly extensionUri: Uri,
  ) {
    this.connectionManager.onDidChangeConnections(() => {
      this.refresh();
    });
  }

  refresh(connectionId?: string): void {
    if (connectionId) {
      for (const key of [...this.childCache.keys()]) {
        if (key.startsWith(`${connectionId}:`)) {
          this.childCache.delete(key);
          this.loadErrorKeys.delete(key);
        }
      }
    } else {
      this.childCache.clear();
      this.loadErrorKeys.clear();
    }

    this.onDidChangeTreeDataEmitter.fire();
  }

  getTreeItem(element: ConnectionTreeItem): TreeItem {
    return element;
  }

  async getChildren(element?: ConnectionTreeItem): Promise<ConnectionTreeItem[]> {
    if (!element) {
      return this.getRootItems();
    }

    switch (element.kind) {
      case 'connection':
        return toTreeItems(
          await this.getCachedChildren(this.getConnectionCacheKey(element.connectionId), () =>
            this.loadConnectionChildren(element),
          ),
        );
      case 'catalog':
        return toTreeItems(
          await this.getCachedChildren(this.getCatalogCacheKey(element), () => this.loadCatalogChildren(element)),
        );
      case 'schema':
        return toTreeItems(
          await this.getCachedChildren(this.getSchemaCacheKey(element), () => this.loadSchemaChildren(element)),
        );
      case 'table':
      case 'view':
        return toTreeItems(
          await this.getCachedChildren(this.getTableCacheKey(element), () => this.loadTableChildren(element)),
        );
      default:
        return [];
    }
  }

  private getRootItems(): ConnectionTreeItem[] {
    const connections = this.connectionManager.getConnections();
    if (connections.length === 0) {
      return toTreeItems(ROOT_ITEMS);
    }

    return connections.map((connection) =>
      createRootConnectionItem(
        connection,
        this.connectionManager.isActiveConnection(connection.id),
        this.extensionUri,
      ),
    );
  }

  private async getCachedChildren(
    cacheKey: string,
    loadChildren: () => Promise<readonly ConnectionTreeItemState[]>,
  ): Promise<readonly ConnectionTreeItemState[]> {
    const existing = this.childCache.get(cacheKey);
    if (existing) {
      return existing;
    }

    const pending = loadChildren()
      .catch((error: unknown) => {
        // Leave the first failed expansion visible, but allow the next expand to retry.
        this.childCache.delete(cacheKey);
        const message = error instanceof Error ? error.message : 'Metadata loading failed.';
        if (!this.loadErrorKeys.has(cacheKey)) {
          this.loadErrorKeys.add(cacheKey);
          void window.showErrorMessage(message);
        }

        return [
          createMessageItem(cacheKey, 'Could not load metadata', message, 'warning', undefined),
        ];
      })
      .finally(() => {
        this.loadErrorKeys.delete(cacheKey);
      });

    this.childCache.set(cacheKey, pending);
    return pending;
  }

  private async loadConnectionChildren(
    element: ConnectionTreeItem,
  ): Promise<readonly ConnectionTreeItemState[]> {
    const connectionId = element.connectionId;
    if (!connectionId) {
      return [];
    }

    const connection = this.connectionManager.getConnection(connectionId);
    if (!connection) {
      return [
        createMessageItem(
          `${connectionId}:missing`,
          'Connection removed',
          'Refresh the tree to update the saved connections list.',
          'warning',
        ),
      ];
    }

    if (!this.connectionManager.isActiveConnection(connection.id)) {
      return [
        createMessageItem(
          `${connectionId}:inactive`,
          'Connect to browse catalogs',
          'Schema metadata is available after the connection is active.',
          'info',
          {
            command: COMMANDS.connect,
            title: 'Connect DBeagle Connection',
            arguments: [{ connectionId: connection.id }],
          },
        ),
      ];
    }

    const catalogs = await this.driverManager.getCatalogs(connection);
    const visibleCatalogs = filterCatalogsByConnectionScope(connection, catalogs);
    if (catalogs.length === 0) {
      return [
        createMessageItem(
          `${connectionId}:empty-catalogs`,
          'No catalogs returned',
          `${connection.name} did not return any catalogs.`,
          'info',
        ),
      ];
    }

    if (visibleCatalogs.length === 0 && hasConnectionSchemaScope(connection)) {
      return [
        createMessageItem(
          `${connectionId}:empty-scoped-catalogs`,
          'No active schemas selected',
          'Update the active schema scope for this connection to browse metadata again.',
          'info',
          {
            command: COMMANDS.selectSchemas,
            title: 'Select Active Schemas',
            arguments: [{ connectionId: connection.id }],
          },
        ),
      ];
    }

    return visibleCatalogs.map((catalog) => createCatalogItem(connection.id, catalog, getConnectionCatalog(connection)));
  }

  private async loadCatalogChildren(element: ConnectionTreeItem): Promise<readonly ConnectionTreeItemState[]> {
    const connection = this.getRequiredConnection(element.connectionId);
    const catalog = getRequiredValue(element.catalog, 'catalog');
    const schemas = filterSchemasByConnectionScope(
      connection,
      await this.driverManager.getSchemas(connection, catalog),
    );

    if (schemas.length === 0) {
      return [
        createMessageItem(
          `${connection.id}:${buildIdentifierPath(catalog)}:empty-schemas`,
          hasConnectionSchemaScope(connection) ? 'No active schemas in this catalog' : 'No schemas returned',
          hasConnectionSchemaScope(connection)
            ? `${catalog} does not contain any schemas in the active connection scope.`
            : `${catalog} did not return any schemas.`,
          'info',
          hasConnectionSchemaScope(connection)
            ? {
                command: COMMANDS.selectSchemas,
                title: 'Select Active Schemas',
                arguments: [{ connectionId: connection.id }],
              }
            : undefined,
        ),
      ];
    }

    return schemas.map((schema) => createSchemaItem(connection.id, schema, getConnectionSchema(connection)));
  }

  private async loadSchemaChildren(element: ConnectionTreeItem): Promise<readonly ConnectionTreeItemState[]> {
    const connection = this.getRequiredConnection(element.connectionId);
    const catalog = getRequiredValue(element.catalog, 'catalog');
    const schema = getRequiredValue(element.schema, 'schema');
    const tables = await this.driverManager.getTables(connection, catalog, schema);

    if (tables.length === 0) {
      return [
        createMessageItem(
          `${connection.id}:${buildIdentifierPath(catalog, schema)}:empty-tables`,
          'No tables or views',
          `${catalog}.${schema} does not contain any tables or views.`,
          'info',
        ),
      ];
    }

    return tables.map((table) => createTableItem(connection.id, table));
  }

  private async loadTableChildren(element: ConnectionTreeItem): Promise<readonly ConnectionTreeItemState[]> {
    const connection = this.getRequiredConnection(element.connectionId);
    const catalog = getRequiredValue(element.catalog, 'catalog');
    const schema = getRequiredValue(element.schema, 'schema');
    const table = getRequiredValue(element.table, 'table');
    const columns = await this.driverManager.getColumns(connection, catalog, schema, table);

    if (columns.length === 0) {
      return [
        createMessageItem(
          `${connection.id}:${buildIdentifierPath(catalog, schema, table)}:empty-columns`,
          'No columns returned',
          `${catalog}.${schema}.${table} did not return any columns.`,
          'info',
        ),
      ];
    }

    return columns.map((column) => createColumnItem(connection.id, column));
  }

  private getConnectionCacheKey(connectionId: string | undefined): string {
    return getConnectionCacheKey(getRequiredValue(connectionId, 'connectionId'));
  }

  private getCatalogCacheKey(element: ConnectionTreeItem): string {
    return getCatalogCacheKey(
      getRequiredValue(element.connectionId, 'connectionId'),
      getRequiredValue(element.catalog, 'catalog'),
    );
  }

  private getSchemaCacheKey(element: ConnectionTreeItem): string {
    return getSchemaCacheKey(
      getRequiredValue(element.connectionId, 'connectionId'),
      getRequiredValue(element.catalog, 'catalog'),
      getRequiredValue(element.schema, 'schema'),
    );
  }

  private getTableCacheKey(element: ConnectionTreeItem): string {
    return getTableCacheKey(
      getRequiredValue(element.connectionId, 'connectionId'),
      getRequiredValue(element.catalog, 'catalog'),
      getRequiredValue(element.schema, 'schema'),
      getRequiredValue(element.table, 'table'),
    );
  }

  private getRequiredConnection(connectionId: string | undefined) {
    const resolvedConnectionId = getRequiredValue(connectionId, 'connectionId');
    const connection = this.connectionManager.getConnection(resolvedConnectionId);
    if (!connection) {
      throw new Error(`Connection ${resolvedConnectionId} no longer exists.`);
    }

    return connection;
  }
}
