import {
  Command,
  Event,
  EventEmitter,
  ThemeIcon,
  TreeDataProvider,
  TreeItem,
  TreeItemCollapsibleState,
  window,
} from 'vscode';

import { COMMANDS } from '../constants';
import type { CatalogInfo, ColumnInfo, SchemaInfo, TableInfo } from '../drivers/interfaces';
import { ConnectionManager } from '../managers/connectionManager';
import { DriverManager } from '../managers/driverManager';

type ConnectionTreeItemKind =
  | 'placeholder'
  | 'message'
  | 'connection'
  | 'catalog'
  | 'schema'
  | 'table'
  | 'view'
  | 'column';

interface ConnectionTreeItemState {
  readonly id: string;
  readonly kind: ConnectionTreeItemKind;
  readonly label: string;
  readonly description?: string;
  readonly tooltip?: string;
  readonly collapsibleState: TreeItemCollapsibleState;
  readonly contextValue: string;
  readonly icon: ThemeIcon;
  readonly connectionId?: string;
  readonly catalog?: string;
  readonly schema?: string;
  readonly table?: string;
  readonly tableType?: TableInfo['type'];
  readonly columnType?: string;
  readonly command?: Command;
}

const ROOT_ITEMS: readonly ConnectionTreeItemState[] = [
  {
    id: 'welcome',
    kind: 'placeholder',
    label: 'No connections yet',
    description: 'Use DBeagle: Connect to get started',
    tooltip: 'Add a DBeagle connection to start browsing catalogs and tables.',
    collapsibleState: TreeItemCollapsibleState.None,
    contextValue: 'dbeagle.connection.placeholder',
    icon: new ThemeIcon('plug'),
  },
];

function buildIdentifierPath(...parts: readonly string[]): string {
  return parts.map((part) => encodeURIComponent(part)).join('/');
}

function formatConnectionDescription(
  connection: ReturnType<ConnectionManager['getConnections']>[number],
  isActive: boolean,
): string {
  const location = `${connection.host}:${connection.port}`;
  const databaseContext = [connection.catalog, connection.schema].filter(Boolean).join('.');

  if (!databaseContext) {
    return isActive ? `${location} • Connected` : location;
  }

  return isActive ? `${location} • ${databaseContext} • Connected` : `${location} • ${databaseContext}`;
}

export class ConnectionTreeItem extends TreeItem {
  readonly kind: ConnectionTreeItemKind;
  readonly connectionId?: string;
  readonly catalog?: string;
  readonly schema?: string;
  readonly table?: string;
  readonly tableType?: TableInfo['type'];
  readonly columnType?: string;

  constructor(readonly state: ConnectionTreeItemState) {
    super(state.label, state.collapsibleState);
    this.id = state.id;
    this.description = state.description;
    this.tooltip = state.tooltip;
    this.contextValue = state.contextValue;
    this.iconPath = state.icon;
    this.command = state.command;
    this.kind = state.kind;
    this.connectionId = state.connectionId;
    this.catalog = state.catalog;
    this.schema = state.schema;
    this.table = state.table;
    this.tableType = state.tableType;
    this.columnType = state.columnType;
  }
}

export class ConnectionTreeProvider implements TreeDataProvider<ConnectionTreeItem> {
  private readonly onDidChangeTreeDataEmitter = new EventEmitter<ConnectionTreeItem | undefined | void>();
  private readonly childCache = new Map<string, Promise<readonly ConnectionTreeItemState[]>>();
  private readonly loadErrorKeys = new Set<string>();

  readonly onDidChangeTreeData: Event<ConnectionTreeItem | undefined | void> =
    this.onDidChangeTreeDataEmitter.event;

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly driverManager: DriverManager,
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
        return this.toTreeItems(
          await this.getCachedChildren(this.getConnectionCacheKey(element.connectionId), () =>
            this.loadConnectionChildren(element),
          ),
        );
      case 'catalog':
        return this.toTreeItems(
          await this.getCachedChildren(this.getCatalogCacheKey(element), () => this.loadCatalogChildren(element)),
        );
      case 'schema':
        return this.toTreeItems(
          await this.getCachedChildren(this.getSchemaCacheKey(element), () => this.loadSchemaChildren(element)),
        );
      case 'table':
      case 'view':
        return this.toTreeItems(
          await this.getCachedChildren(this.getTableCacheKey(element), () => this.loadTableChildren(element)),
        );
      default:
        return [];
    }
  }

  private getRootItems(): ConnectionTreeItem[] {
    const connections = this.connectionManager.getConnections();
    if (connections.length === 0) {
      return ROOT_ITEMS.map((item) => new ConnectionTreeItem(item));
    }

    return connections.map((connection) => {
      const isActive = this.connectionManager.isActiveConnection(connection.id);

      return new ConnectionTreeItem({
        id: connection.id,
        kind: 'connection',
        label: connection.name,
        description: formatConnectionDescription(connection, isActive),
        tooltip: `${connection.name}\n${connection.host}:${connection.port}`,
        collapsibleState: TreeItemCollapsibleState.Collapsed,
        contextValue: isActive ? 'dbeagle.connection.active' : 'dbeagle.connection.saved',
        icon: new ThemeIcon(isActive ? 'plug' : 'database'),
        connectionId: connection.id,
        command: isActive
          ? undefined
          : {
              command: COMMANDS.connect,
              title: 'Connect DBeagle Connection',
              arguments: [{ connectionId: connection.id }],
            },
      });
    });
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
          this.createMessageItem(cacheKey, 'Could not load metadata', message, 'warning', undefined),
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
        this.createMessageItem(
          `${connectionId}:missing`,
          'Connection removed',
          'Refresh the tree to update the saved connections list.',
          'warning',
        ),
      ];
    }

    if (!this.connectionManager.isActiveConnection(connection.id)) {
      return [
        this.createMessageItem(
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
    if (catalogs.length === 0) {
      return [
        this.createMessageItem(
          `${connectionId}:empty-catalogs`,
          'No catalogs returned',
          `${connection.name} did not return any catalogs.`,
          'info',
        ),
      ];
    }

    return catalogs.map((catalog) => this.createCatalogItem(connection.id, catalog, connection.catalog));
  }

  private async loadCatalogChildren(element: ConnectionTreeItem): Promise<readonly ConnectionTreeItemState[]> {
    const connection = this.getRequiredConnection(element.connectionId);
    const catalog = this.getRequiredValue(element.catalog, 'catalog');
    const schemas = await this.driverManager.getSchemas(connection, catalog);

    if (schemas.length === 0) {
      return [
        this.createMessageItem(
          `${connection.id}:${buildIdentifierPath(catalog)}:empty-schemas`,
          'No schemas returned',
          `${catalog} did not return any schemas.`,
          'info',
        ),
      ];
    }

    return schemas.map((schema) => this.createSchemaItem(connection.id, schema, connection.schema));
  }

  private async loadSchemaChildren(element: ConnectionTreeItem): Promise<readonly ConnectionTreeItemState[]> {
    const connection = this.getRequiredConnection(element.connectionId);
    const catalog = this.getRequiredValue(element.catalog, 'catalog');
    const schema = this.getRequiredValue(element.schema, 'schema');
    const tables = await this.driverManager.getTables(connection, catalog, schema);

    if (tables.length === 0) {
      return [
        this.createMessageItem(
          `${connection.id}:${buildIdentifierPath(catalog, schema)}:empty-tables`,
          'No tables or views',
          `${catalog}.${schema} does not contain any tables or views.`,
          'info',
        ),
      ];
    }

    return tables.map((table) => this.createTableItem(connection.id, table));
  }

  private async loadTableChildren(element: ConnectionTreeItem): Promise<readonly ConnectionTreeItemState[]> {
    const connection = this.getRequiredConnection(element.connectionId);
    const catalog = this.getRequiredValue(element.catalog, 'catalog');
    const schema = this.getRequiredValue(element.schema, 'schema');
    const table = this.getRequiredValue(element.table, 'table');
    const columns = await this.driverManager.getColumns(connection, catalog, schema, table);

    if (columns.length === 0) {
      return [
        this.createMessageItem(
          `${connection.id}:${buildIdentifierPath(catalog, schema, table)}:empty-columns`,
          'No columns returned',
          `${catalog}.${schema}.${table} did not return any columns.`,
          'info',
        ),
      ];
    }

    return columns.map((column) => this.createColumnItem(connection.id, column));
  }

  private createCatalogItem(
    connectionId: string,
    catalog: CatalogInfo,
    activeCatalog: string | undefined,
  ): ConnectionTreeItemState {
    return {
      id: `${connectionId}:${buildIdentifierPath(catalog.name)}`,
      kind: 'catalog',
      label: catalog.name,
      description: catalog.name === activeCatalog ? 'default' : undefined,
      tooltip: catalog.name,
      collapsibleState: TreeItemCollapsibleState.Collapsed,
      contextValue: 'dbeagle.catalog',
      icon: new ThemeIcon('database'),
      connectionId,
      catalog: catalog.name,
    };
  }

  private createSchemaItem(
    connectionId: string,
    schema: SchemaInfo,
    activeSchema: string | undefined,
  ): ConnectionTreeItemState {
    return {
      id: `${connectionId}:${buildIdentifierPath(schema.catalog, schema.name)}`,
      kind: 'schema',
      label: schema.name,
      description: schema.name === activeSchema ? 'default' : undefined,
      tooltip: `${schema.catalog}.${schema.name}`,
      collapsibleState: TreeItemCollapsibleState.Collapsed,
      contextValue: 'dbeagle.schema',
      icon: new ThemeIcon('folder-library'),
      connectionId,
      catalog: schema.catalog,
      schema: schema.name,
    };
  }

  private createTableItem(connectionId: string, table: TableInfo): ConnectionTreeItemState {
    const isView = table.type === 'view';

    return {
      id: `${connectionId}:${buildIdentifierPath(table.catalog, table.schema, table.name)}`,
      kind: isView ? 'view' : 'table',
      label: table.name,
      description: isView ? 'VIEW' : 'TABLE',
      tooltip: `${table.catalog}.${table.schema}.${table.name}`,
      collapsibleState: TreeItemCollapsibleState.Collapsed,
      contextValue: isView ? 'dbeagle.view' : 'dbeagle.table',
      icon: new ThemeIcon(isView ? 'eye' : 'list-tree'),
      connectionId,
      catalog: table.catalog,
      schema: table.schema,
      table: table.name,
      tableType: table.type,
      command: {
        command: COMMANDS.previewTable,
        title: 'Preview Table',
        arguments: [
          {
            connectionId,
            catalog: table.catalog,
            schema: table.schema,
            table: table.name,
            tableType: table.type,
          },
        ],
      },
    };
  }

  private createColumnItem(connectionId: string, column: ColumnInfo): ConnectionTreeItemState {
    return {
      id: `${connectionId}:${buildIdentifierPath(column.catalog, column.schema, column.table, column.name)}`,
      kind: 'column',
      label: column.name,
      description: column.type,
      tooltip: `${column.catalog}.${column.schema}.${column.table}.${column.name}${column.nullable ? ' • nullable' : ''}`,
      collapsibleState: TreeItemCollapsibleState.None,
      contextValue: 'dbeagle.column',
      icon: new ThemeIcon('symbol-field'),
      connectionId,
      catalog: column.catalog,
      schema: column.schema,
      table: column.table,
      columnType: column.type,
    };
  }

  private createMessageItem(
    id: string,
    label: string,
    tooltip: string,
    iconName: 'info' | 'warning',
    command?: Command,
  ): ConnectionTreeItemState {
    return {
      id,
      kind: 'message',
      label,
      tooltip,
      collapsibleState: TreeItemCollapsibleState.None,
      contextValue: 'dbeagle.message',
      icon: new ThemeIcon(iconName),
      command,
    };
  }

  private toTreeItems(states: readonly ConnectionTreeItemState[]): ConnectionTreeItem[] {
    return states.map((state) => new ConnectionTreeItem(state));
  }

  private getConnectionCacheKey(connectionId: string | undefined): string {
    return `${this.getRequiredValue(connectionId, 'connectionId')}:catalogs`;
  }

  private getCatalogCacheKey(element: ConnectionTreeItem): string {
    return `${this.getRequiredValue(element.connectionId, 'connectionId')}:${buildIdentifierPath(this.getRequiredValue(element.catalog, 'catalog'))}:schemas`;
  }

  private getSchemaCacheKey(element: ConnectionTreeItem): string {
    return `${this.getRequiredValue(element.connectionId, 'connectionId')}:${buildIdentifierPath(this.getRequiredValue(element.catalog, 'catalog'), this.getRequiredValue(element.schema, 'schema'))}:tables`;
  }

  private getTableCacheKey(element: ConnectionTreeItem): string {
    return `${this.getRequiredValue(element.connectionId, 'connectionId')}:${buildIdentifierPath(this.getRequiredValue(element.catalog, 'catalog'), this.getRequiredValue(element.schema, 'schema'), this.getRequiredValue(element.table, 'table'))}:columns`;
  }

  private getRequiredConnection(connectionId: string | undefined) {
    const resolvedConnectionId = this.getRequiredValue(connectionId, 'connectionId');
    const connection = this.connectionManager.getConnection(resolvedConnectionId);
    if (!connection) {
      throw new Error(`Connection ${resolvedConnectionId} no longer exists.`);
    }

    return connection;
  }

  private getRequiredValue(value: string | undefined, label: string): string {
    if (!value) {
      throw new Error(`Missing ${label} for the selected tree node.`);
    }

    return value;
  }
}
