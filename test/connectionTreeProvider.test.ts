import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMocks = vi.hoisted(() => {
  const showErrorMessage = vi.fn();

  class MockEventEmitter<T> {
    private readonly listeners = new Set<(event: T) => void>();

    readonly event = (listener: (event: T) => void) => {
      this.listeners.add(listener);
      return {
        dispose: () => {
          this.listeners.delete(listener);
        },
      };
    };

    fire(event: T): void {
      for (const listener of this.listeners) {
        listener(event);
      }
    }
  }

  class MockThemeIcon {
    constructor(readonly id: string) {}
  }

  class MockTreeItem {
    id?: string;
    description?: string;
    tooltip?: string;
    contextValue?: string;
    iconPath?: unknown;
    command?: unknown;

    constructor(
      readonly label: string,
      readonly collapsibleState: number,
    ) {}
  }

  return {
    EventEmitter: MockEventEmitter,
    ThemeIcon: MockThemeIcon,
    TreeItem: MockTreeItem,
    TreeItemCollapsibleState: {
      None: 0,
      Collapsed: 1,
      Expanded: 2,
    },
    Uri: {
      file: (fsPath: string) => ({
        fsPath,
        path: fsPath,
        toString: () => fsPath,
      }),
      joinPath: (base: { fsPath: string; path?: string }, ...segments: string[]) => {
        const fsPath = path.join(base.fsPath, ...segments);
        return {
          fsPath,
          path: fsPath,
          toString: () => fsPath,
        };
      },
    },
    showErrorMessage,
  };
});

const { showErrorMessage } = vscodeMocks;

vi.mock('vscode', () => ({
  EventEmitter: vscodeMocks.EventEmitter,
  ThemeIcon: vscodeMocks.ThemeIcon,
  TreeItem: vscodeMocks.TreeItem,
  TreeItemCollapsibleState: vscodeMocks.TreeItemCollapsibleState,
  Uri: vscodeMocks.Uri,
  window: {
    showErrorMessage: vscodeMocks.showErrorMessage,
  },
}));

import { ConnectionTreeProvider } from '../src/providers/connectionTreeProvider';
import { COMMANDS } from '../src/constants';

function createConnectionManager(overrides: Partial<import('../src/managers/connectionManager').ConnectionManager> = {}) {
  const connections = [
    {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      catalog: 'sales',
      schema: 'analytics',
      ssl: true,
    },
  ];

  return {
    getConnections: vi.fn().mockReturnValue(connections),
    getConnection: vi.fn((connectionId: string) => connections.find((connection) => connection.id === connectionId)),
    getActiveConnection: vi.fn().mockReturnValue(connections[0]),
    isActiveConnection: vi.fn().mockImplementation((connectionId: string) => connectionId === connections[0].id),
    onDidChangeConnections: vi.fn(() => ({
      dispose: vi.fn(),
    })),
    ...overrides,
  } as unknown as import('../src/managers/connectionManager').ConnectionManager;
}

function createDriverManager(overrides: Partial<import('../src/managers/driverManager').DriverManager> = {}) {
  return {
    getCatalogs: vi.fn().mockResolvedValue([{ name: 'sales' }]),
    getSchemas: vi.fn().mockResolvedValue([{ catalog: 'sales', name: 'analytics' }]),
    getTables: vi.fn().mockResolvedValue([
      {
        catalog: 'sales',
        schema: 'analytics',
        name: 'orders',
        type: 'table' as const,
      },
    ]),
    getColumns: vi.fn().mockResolvedValue([
      {
        catalog: 'sales',
        schema: 'analytics',
        table: 'orders',
        name: 'order_id',
        type: 'bigint',
        nullable: false,
      },
    ]),
    ...overrides,
  } as unknown as import('../src/managers/driverManager').DriverManager;
}

describe('ConnectionTreeProvider', () => {
  const extensionUri = {
    fsPath: '/extension-root',
    path: '/extension-root',
    toString: () => '/extension-root',
  };

  beforeEach(() => {
    showErrorMessage.mockReset();
  });

  it('lazily loads and caches connection metadata nodes', async () => {
    const connectionManager = createConnectionManager();
    const driverManager = createDriverManager();
    const provider = new ConnectionTreeProvider(connectionManager, driverManager, extensionUri as never);

    const rootItems = await provider.getChildren();
    expect(rootItems).toHaveLength(1);
    expect(rootItems[0].label).toBe('Warehouse');
    expect(rootItems[0].iconPath).toEqual(
      expect.objectContaining({
        fsPath: '/extension-root/resources/icons/drivers/trino.png',
      }),
    );
    expect(driverManager.getCatalogs).not.toHaveBeenCalled();

    const catalogItems = await provider.getChildren(rootItems[0]);
    expect(driverManager.getCatalogs).toHaveBeenCalledTimes(1);
    expect(catalogItems.map((item) => item.label)).toEqual(['sales']);

    const cachedCatalogItems = await provider.getChildren(rootItems[0]);
    expect(driverManager.getCatalogs).toHaveBeenCalledTimes(1);
    expect(cachedCatalogItems.map((item) => item.label)).toEqual(['sales']);

    const schemaItems = await provider.getChildren(catalogItems[0]);
    expect(driverManager.getSchemas).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'saved-1' }),
      'sales',
    );
    expect(schemaItems[0].label).toBe('analytics');

    const tableItems = await provider.getChildren(schemaItems[0]);
    expect(driverManager.getTables).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'saved-1' }),
      'sales',
      'analytics',
    );
    expect(tableItems[0].contextValue).toBe('dbeagle.table');
    expect(tableItems[0].command).toEqual(
      expect.objectContaining({
        command: COMMANDS.previewTable,
      }),
    );

    const columnItems = await provider.getChildren(tableItems[0]);
    expect(driverManager.getColumns).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'saved-1' }),
      'sales',
      'analytics',
      'orders',
    );
    expect(columnItems[0].label).toBe('order_id');
    expect(columnItems[0].description).toBe('bigint');
    expect(columnItems[0].contextValue).toBe('dbeagle.column');
  });

  it('shows a connect hint for inactive connections instead of loading metadata', async () => {
    const connectionManager = createConnectionManager({
      isActiveConnection: vi.fn().mockReturnValue(false),
      getActiveConnection: vi.fn().mockReturnValue(undefined),
    });
    const driverManager = createDriverManager();
    const provider = new ConnectionTreeProvider(connectionManager, driverManager, extensionUri as never);

    const rootItems = await provider.getChildren();
    const childItems = await provider.getChildren(rootItems[0]);

    expect(driverManager.getCatalogs).not.toHaveBeenCalled();
    expect(childItems).toHaveLength(1);
    expect(childItems[0].label).toBe('Connect to browse catalogs');
    expect(childItems[0].command).toEqual(
      expect.objectContaining({
        command: COMMANDS.connect,
      }),
    );
  });

  it('uses the registered MySQL asset for MySQL root connections', async () => {
    const connectionManager = createConnectionManager({
      getConnections: vi.fn().mockReturnValue([
        {
          id: 'saved-mysql-1',
          name: 'Warehouse MySQL',
          driver: 'mysql' as const,
          settings: {
            host: 'localhost',
            port: 3306,
            database: 'warehouse',
            user: 'reader',
            ssl: true,
          },
        },
      ]),
      getConnection: vi.fn().mockReturnValue({
        id: 'saved-mysql-1',
        name: 'Warehouse MySQL',
        driver: 'mysql' as const,
        settings: {
          host: 'localhost',
          port: 3306,
          database: 'warehouse',
          user: 'reader',
          ssl: true,
        },
      }),
      getActiveConnection: vi.fn().mockReturnValue(undefined),
      isActiveConnection: vi.fn().mockReturnValue(false),
    });
    const driverManager = createDriverManager();
    const provider = new ConnectionTreeProvider(connectionManager, driverManager, extensionUri as never);

    const rootItems = await provider.getChildren();

    expect(rootItems).toHaveLength(1);
    expect(rootItems[0].iconPath).toEqual(
      expect.objectContaining({
        fsPath: '/extension-root/resources/icons/drivers/mysql.png',
      }),
    );
  });

  it('uses the registered Vertica asset for Vertica root connections', async () => {
    const connectionManager = createConnectionManager({
      getConnections: vi.fn().mockReturnValue([
        {
          id: 'saved-vertica-1',
          name: 'Warehouse Vertica',
          driver: 'vertica' as const,
          settings: {
            host: 'localhost',
            port: 5433,
            database: 'warehouse',
            user: 'dbadmin',
            ssl: true,
            schema: 'public',
          },
        },
      ]),
      getConnection: vi.fn().mockReturnValue({
        id: 'saved-vertica-1',
        name: 'Warehouse Vertica',
        driver: 'vertica' as const,
        settings: {
          host: 'localhost',
          port: 5433,
          database: 'warehouse',
          user: 'dbadmin',
          ssl: true,
          schema: 'public',
        },
      }),
      getActiveConnection: vi.fn().mockReturnValue(undefined),
      isActiveConnection: vi.fn().mockReturnValue(false),
    });
    const driverManager = createDriverManager();
    const provider = new ConnectionTreeProvider(connectionManager, driverManager, extensionUri as never);

    const rootItems = await provider.getChildren();

    expect(rootItems).toHaveLength(1);
    expect(rootItems[0].iconPath).toEqual(
      expect.objectContaining({
        fsPath: '/extension-root/resources/icons/drivers/vertica.png',
      }),
    );
  });

  it('filters catalogs and schemas to the active connection schema scope', async () => {
    const scopedConnection = {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      ssl: true,
      activeSchemas: [{ catalog: 'sales', schema: 'reporting' }],
    };
    const connectionManager = createConnectionManager({
      getConnections: vi.fn().mockReturnValue([scopedConnection]),
      getConnection: vi.fn().mockReturnValue(scopedConnection),
      getActiveConnection: vi.fn().mockReturnValue(scopedConnection),
      isActiveConnection: vi.fn().mockReturnValue(true),
    });
    const driverManager = createDriverManager({
      getCatalogs: vi.fn().mockResolvedValue([{ name: 'sales' }, { name: 'operations' }]),
      getSchemas: vi.fn().mockResolvedValue([
        { catalog: 'sales', name: 'analytics' },
        { catalog: 'sales', name: 'reporting' },
      ]),
    });
    const provider = new ConnectionTreeProvider(connectionManager, driverManager, extensionUri as never);

    const [connectionItem] = await provider.getChildren();
    const catalogItems = await provider.getChildren(connectionItem);
    const schemaItems = await provider.getChildren(catalogItems[0]);

    expect(catalogItems.map((item) => item.label)).toEqual(['sales']);
    expect(schemaItems.map((item) => item.label)).toEqual(['reporting']);
  });

  it('retries metadata loading after a failed expansion', async () => {
    const connectionManager = createConnectionManager();
    const getCatalogs = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary metadata outage'))
      .mockResolvedValueOnce([{ name: 'sales' }]);
    const driverManager = createDriverManager({
      getCatalogs,
    });
    const provider = new ConnectionTreeProvider(connectionManager, driverManager, extensionUri as never);

    const [connectionItem] = await provider.getChildren();
    const failedAttempt = await provider.getChildren(connectionItem);
    expect(failedAttempt[0].label).toBe('Could not load metadata');
    expect(showErrorMessage).toHaveBeenCalledWith('temporary metadata outage');

    const secondAttempt = await provider.getChildren(connectionItem);
    expect(getCatalogs).toHaveBeenCalledTimes(2);
    expect(secondAttempt.map((item) => item.label)).toEqual(['sales']);
  });
});
