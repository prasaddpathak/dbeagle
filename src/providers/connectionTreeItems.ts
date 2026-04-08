import {
  Command,
  ThemeIcon,
  TreeItem,
  TreeItemCollapsibleState,
  Uri,
} from 'vscode';

import { COMMANDS } from '../constants';
import {
  getDriverDisplayName,
  type CatalogInfo,
  type ColumnInfo,
  type SchemaInfo,
  type TableInfo,
} from '../drivers/interfaces';
import type { ConnectionManager } from '../managers/connectionManager';
import { describeConnectionSchemaScope } from '../metadata/schemaScope';
import { buildConnectCommandArguments } from '../commandHandlers/helpers';
import {
  getConnectionCatalog,
  getConnectionNetworkLocation,
  getConnectionSchema,
} from '../types/connections';
import { getConnectionDriverIcon } from './connectionTreeIcons';

export type ConnectionTreeItemKind =
  | 'placeholder'
  | 'message'
  | 'connection'
  | 'catalog'
  | 'schema'
  | 'table'
  | 'view'
  | 'column';

export interface ConnectionTreeItemState {
  readonly id: string;
  readonly kind: ConnectionTreeItemKind;
  readonly label: string;
  readonly description?: string;
  readonly tooltip?: string;
  readonly collapsibleState: TreeItemCollapsibleState;
  readonly contextValue: string;
  readonly icon: ThemeIcon | ReturnType<typeof getConnectionDriverIcon>;
  readonly connectionId?: string;
  readonly catalog?: string;
  readonly schema?: string;
  readonly table?: string;
  readonly tableType?: TableInfo['type'];
  readonly columnType?: string;
  readonly command?: Command;
}

export const ROOT_ITEMS: readonly ConnectionTreeItemState[] = [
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

export function buildIdentifierPath(...parts: readonly string[]): string {
  return parts.map((part) => encodeURIComponent(part)).join('/');
}

export function formatConnectionDescription(
  connection: ReturnType<ConnectionManager['getConnections']>[number],
  isActive: boolean,
): string {
  const location = getConnectionNetworkLocation(connection) ?? getDriverDisplayName(connection.driver);
  const databaseContext = [getConnectionCatalog(connection), getConnectionSchema(connection)].filter(Boolean).join('.');
  const schemaScope = describeConnectionSchemaScope(connection);

  if (!databaseContext && !schemaScope) {
    return isActive ? `${location} • Connected` : location;
  }

  const descriptionParts = [location, databaseContext, schemaScope].filter(Boolean);
  if (isActive) {
    descriptionParts.push('Connected');
  }

  return descriptionParts.join(' • ');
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

export function toTreeItems(states: readonly ConnectionTreeItemState[]): ConnectionTreeItem[] {
  return states.map((state) => new ConnectionTreeItem(state));
}

export function createRootConnectionItem(
  connection: ReturnType<ConnectionManager['getConnections']>[number],
  isActive: boolean,
  extensionUri: Uri,
): ConnectionTreeItem {
  return new ConnectionTreeItem({
    id: connection.id,
    kind: 'connection',
    label: connection.name,
    description: formatConnectionDescription(connection, isActive),
    tooltip:
      `${connection.name}\n${getDriverDisplayName(connection.driver)}` +
      `${getConnectionNetworkLocation(connection) ? ` • ${getConnectionNetworkLocation(connection)}` : ''}`,
    collapsibleState: TreeItemCollapsibleState.Collapsed,
    contextValue: isActive ? 'dbeagle.connection.active' : 'dbeagle.connection.saved',
    icon: getConnectionDriverIcon(extensionUri, connection.driver),
    connectionId: connection.id,
    command: isActive ? undefined : buildConnectCommandArguments(connection.id),
  });
}

export function createCatalogItem(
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

export function createSchemaItem(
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

export function createTableItem(connectionId: string, table: TableInfo): ConnectionTreeItemState {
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

export function createColumnItem(connectionId: string, column: ColumnInfo): ConnectionTreeItemState {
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

export function createMessageItem(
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

export function getConnectionCacheKey(connectionId: string): string {
  return `${connectionId}:catalogs`;
}

export function getCatalogCacheKey(connectionId: string, catalog: string): string {
  return `${connectionId}:${buildIdentifierPath(catalog)}:schemas`;
}

export function getSchemaCacheKey(connectionId: string, catalog: string, schema: string): string {
  return `${connectionId}:${buildIdentifierPath(catalog, schema)}:tables`;
}

export function getTableCacheKey(connectionId: string, catalog: string, schema: string, table: string): string {
  return `${connectionId}:${buildIdentifierPath(catalog, schema, table)}:columns`;
}

export function getRequiredValue(value: string | undefined, label: string): string {
  if (!value) {
    throw new Error(`Missing ${label} for the selected tree node.`);
  }

  return value;
}
