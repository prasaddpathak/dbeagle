import {
  Command,
  Event,
  EventEmitter,
  ThemeIcon,
  TreeDataProvider,
  TreeItem,
  TreeItemCollapsibleState,
} from 'vscode';

import { COMMANDS } from '../constants';
import { ConnectionManager } from '../managers/connectionManager';

interface ConnectionTreeItemState {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly collapsibleState: TreeItemCollapsibleState;
  readonly contextValue: string;
  readonly icon: ThemeIcon;
  readonly connectionId?: string;
  readonly command?: Command;
}

const ROOT_ITEMS: ConnectionTreeItemState[] = [
  {
    id: 'welcome',
    label: 'No connections yet',
    description: 'Use DBeagle: Connect to get started',
    collapsibleState: TreeItemCollapsibleState.None,
    contextValue: 'dbeagle.connection.placeholder',
    icon: new ThemeIcon('plug'),
  },
];

export class ConnectionTreeItem extends TreeItem {
  readonly connectionId?: string;

  constructor(readonly state: ConnectionTreeItemState) {
    super(state.label, state.collapsibleState);
    this.id = state.id;
    this.description = state.description;
    this.contextValue = state.contextValue;
    this.iconPath = state.icon;
    this.connectionId = state.connectionId;
    this.command = state.command;
  }
}

export class ConnectionTreeProvider implements TreeDataProvider<ConnectionTreeItem> {
  private readonly onDidChangeTreeDataEmitter = new EventEmitter<ConnectionTreeItem | undefined | void>();

  readonly onDidChangeTreeData: Event<ConnectionTreeItem | undefined | void> =
    this.onDidChangeTreeDataEmitter.event;

  constructor(private readonly connectionManager: ConnectionManager) {
    this.connectionManager.onDidChangeConnections(() => {
      this.refresh();
    });
  }

  refresh(): void {
    this.onDidChangeTreeDataEmitter.fire();
  }

  getTreeItem(element: ConnectionTreeItem): TreeItem {
    return element;
  }

  getChildren(element?: ConnectionTreeItem): ConnectionTreeItem[] {
    if (element) {
      return [];
    }

    const connections = this.connectionManager.getConnections();
    if (connections.length === 0) {
      return ROOT_ITEMS.map((item) => new ConnectionTreeItem(item));
    }

    return connections.map((connection) => {
      const isActive = this.connectionManager.isActiveConnection(connection.id);

      return new ConnectionTreeItem({
        id: connection.id,
        label: connection.name,
        description: `${connection.host}:${connection.port}${connection.catalog ? ` • ${connection.catalog}` : ''}`,
        collapsibleState: TreeItemCollapsibleState.None,
        contextValue: isActive ? 'dbeagle.connection.active' : 'dbeagle.connection.saved',
        icon: new ThemeIcon(isActive ? 'plug' : 'database'),
        connectionId: connection.id,
        command: {
          command: COMMANDS.connect,
          title: isActive ? 'Reconnect DBeagle Connection' : 'Connect DBeagle Connection',
          arguments: [
            {
              connectionId: connection.id,
            },
          ],
        },
      });
    });
  }
}
