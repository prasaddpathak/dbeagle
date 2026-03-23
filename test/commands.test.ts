import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMocks = vi.hoisted(() => ({
  registeredCommands: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  showQuickPick: vi.fn(),
  showInformationMessage: vi.fn(),
  showErrorMessage: vi.fn(),
  showWarningMessage: vi.fn(),
  withProgress: vi.fn(async (_options: unknown, task: (...args: unknown[]) => Promise<unknown>) =>
    task(
      { report: vi.fn() },
      {
        onCancellationRequested: vi.fn(),
      },
    ),
  ),
  executeCommand: vi.fn(),
}));

const {
  registeredCommands,
  showQuickPick,
  showInformationMessage,
  showErrorMessage,
  showWarningMessage,
  withProgress,
  executeCommand,
} = vscodeMocks;

vi.mock('vscode', () => ({
  commands: {
    registerCommand: vi.fn((command: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      vscodeMocks.registeredCommands.set(command, handler);
      return {
        dispose: vi.fn(),
      };
    }),
    executeCommand: vscodeMocks.executeCommand,
  },
  ProgressLocation: {
    Notification: 15,
  },
  window: {
    activeTextEditor: undefined,
    showQuickPick: vscodeMocks.showQuickPick,
    showInformationMessage: vscodeMocks.showInformationMessage,
    showErrorMessage: vscodeMocks.showErrorMessage,
    showWarningMessage: vscodeMocks.showWarningMessage,
    withProgress: vscodeMocks.withProgress,
  },
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn((_key: string, defaultValue: unknown) => defaultValue),
    })),
  },
}));

import { registerCommands } from '../src/commands';
import { COMMANDS } from '../src/constants';

function createResultViewManager() {
  return {
    detachActiveSession: vi.fn(),
  } as unknown as import('../src/results/resultViewManager').ResultViewManager;
}

function createConnectionFormManager(
  overrides: Partial<import('../src/connectionForm/connectionFormManager').ConnectionFormManager> = {},
) {
  return {
    openCreate: vi.fn(),
    openEdit: vi.fn(),
    openDuplicate: vi.fn(),
    ...overrides,
  } as unknown as import('../src/connectionForm/connectionFormManager').ConnectionFormManager;
}

describe('registerCommands', () => {
  beforeEach(() => {
    registeredCommands.clear();
    showQuickPick.mockReset();
    showInformationMessage.mockReset();
    showErrorMessage.mockReset();
    showWarningMessage.mockReset();
    withProgress.mockClear();
    executeCommand.mockReset();
  });

  it('opens the webview form when adding a connection', async () => {
    const connectionFormManager = createConnectionFormManager();

    registerCommands(
      {} as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {} as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      connectionFormManager,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    await registeredCommands.get(COMMANDS.addConnection)?.();

    expect(connectionFormManager.openCreate).toHaveBeenCalledWith();
  });

  it('opens the webview form when editing an existing connection', async () => {
    const existingConnection = {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      ssl: false,
    };
    const connectionFormManager = createConnectionFormManager();

    registerCommands(
      {
        getConnection: vi.fn().mockReturnValue(existingConnection),
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      connectionFormManager,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    await registeredCommands.get(COMMANDS.editConnection)?.({
      connectionId: existingConnection.id,
    });

    expect(connectionFormManager.openEdit).toHaveBeenCalledWith(existingConnection);
  });

  it('opens the webview form when duplicating a connection', async () => {
    const existingConnection = {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      ssl: false,
    };
    const connectionFormManager = createConnectionFormManager();

    registerCommands(
      {
        getConnection: vi.fn().mockReturnValue(existingConnection),
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      connectionFormManager,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    await registeredCommands.get(COMMANDS.duplicateConnection)?.({
      connectionId: existingConnection.id,
    });

    expect(connectionFormManager.openDuplicate).toHaveBeenCalledWith(existingConnection);
  });

  it('updates the active schema scope from the schema selection command', async () => {
    const existingConnection = {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      ssl: true,
      activeSchemas: [{ catalog: 'sales', schema: 'analytics' }],
    };
    const updateConnectionSchemaScope = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn();

    registerCommands(
      {
        getConnection: vi.fn().mockReturnValue(existingConnection),
        updateConnectionSchemaScope,
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        getCatalogs: vi.fn().mockResolvedValue([{ name: 'sales' }]),
        getSchemas: vi.fn().mockResolvedValue([
          { catalog: 'sales', name: 'analytics' },
          { catalog: 'sales', name: 'reporting' },
        ]),
        getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {
        refresh,
      } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      createConnectionFormManager(),
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    showQuickPick
      .mockResolvedValueOnce([
        {
          label: 'reporting',
          description: 'sales',
          catalog: 'sales',
          schema: 'reporting',
        },
      ]);

    await registeredCommands.get(COMMANDS.selectSchemas)?.({
      connectionId: existingConnection.id,
    });

    expect(updateConnectionSchemaScope).toHaveBeenCalledWith(existingConnection.id, [
      { catalog: 'sales', schema: 'reporting' },
    ]);
    expect(refresh).toHaveBeenCalledWith(existingConnection.id);
    expect(showInformationMessage).toHaveBeenCalledWith(
      'Updated Warehouse to use 1 active schema.',
    );
  });

  it('connects to a selected saved connection and marks it active', async () => {
    const selectedConnection = {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      catalog: 'sales',
      schema: 'analytics',
      ssl: true,
    };
    const connect = vi.fn().mockResolvedValue(undefined);
    const setActiveConnection = vi.fn().mockResolvedValue(undefined);
    const getPassword = vi.fn().mockResolvedValue('secret');
    const refresh = vi.fn();
    const connectionFormManager = createConnectionFormManager();

    registerCommands(
      {
        getConnections: vi.fn().mockReturnValue([selectedConnection]),
        getActiveConnection: vi.fn().mockReturnValue(undefined),
        setActiveConnection,
        getPassword,
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        connect,
        getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {
        refresh,
      } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      connectionFormManager,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    showQuickPick.mockResolvedValueOnce({
      label: 'Warehouse',
      description: 'localhost:8080',
      connection: selectedConnection,
    });

    await registeredCommands.get(COMMANDS.connect)?.();

    expect(connect).toHaveBeenCalledWith(selectedConnection);
    expect(setActiveConnection).toHaveBeenCalledWith(selectedConnection.id);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(showInformationMessage).toHaveBeenCalledWith(
      'Connected to Warehouse. Password available in SecretStorage.',
    );
  });

  it('finishes the connect flow even if the success notification remains open', async () => {
    const selectedConnection = {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      catalog: 'sales',
      schema: 'analytics',
      ssl: true,
    };
    const connect = vi.fn().mockResolvedValue(undefined);
    const setActiveConnection = vi.fn().mockResolvedValue(undefined);
    const getPassword = vi.fn().mockResolvedValue('secret');
    const refresh = vi.fn();
    const connectionFormManager = createConnectionFormManager();
    showInformationMessage.mockImplementation(
      () => new Promise(() => undefined) as ReturnType<typeof showInformationMessage>,
    );

    registerCommands(
      {
        getConnections: vi.fn().mockReturnValue([selectedConnection]),
        getActiveConnection: vi.fn().mockReturnValue(undefined),
        setActiveConnection,
        getPassword,
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        connect,
        getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {
        refresh,
      } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      connectionFormManager,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    showQuickPick.mockResolvedValueOnce({
      label: 'Warehouse',
      description: 'localhost:8080',
      connection: selectedConnection,
    });

    await expect(registeredCommands.get(COMMANDS.connect)?.()).resolves.toBeUndefined();

    expect(connect).toHaveBeenCalledWith(selectedConnection);
    expect(setActiveConnection).toHaveBeenCalledWith(selectedConnection.id);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('uses the webview create flow when connect is asked to create a new connection', async () => {
    const connectionFormManager = createConnectionFormManager({
      openCreate: vi.fn().mockResolvedValue(undefined),
    });
    const connect = vi.fn();
    const setActiveConnection = vi.fn();

    registerCommands(
      {
        getConnections: vi.fn().mockReturnValue([]),
        getActiveConnection: vi.fn().mockReturnValue(undefined),
        setActiveConnection,
        getPassword: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        connect,
        getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {
        refresh: vi.fn(),
      } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      connectionFormManager,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    await registeredCommands.get(COMMANDS.connect)?.();

    expect(connectionFormManager.openCreate).toHaveBeenCalledWith({ preferSaveAndConnect: true });
    expect(connect).not.toHaveBeenCalled();
    expect(setActiveConnection).not.toHaveBeenCalled();
  });

  it('previews a table from the connection tree', async () => {
    const activeConnection = {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      ssl: true,
      timeoutSeconds: 45,
    };
    const execute = vi.fn().mockResolvedValue({
      columns: [{ name: 'order_id' }, { name: 'status' }],
      rows: [
        [101, 'pending'],
        [102, 'complete'],
      ],
      rowCount: 2,
      executionTimeMs: 125,
      truncated: false,
    });
    const createBoundedQueryRequest = vi.fn().mockReturnValue({
      kind: 'bounded',
      sql: 'SELECT * FROM "sales"."analytics"."orders" LIMIT 100',
      rowLimit: 100,
      purpose: 'preview',
      timeoutSeconds: 45,
    });

    const connectionFormManager = createConnectionFormManager();

    registerCommands(
      {
        getConnection: vi.fn().mockReturnValue(activeConnection),
        isActiveConnection: vi.fn().mockReturnValue(true),
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        execute,
        createBoundedQueryRequest,
        getDriver: vi.fn().mockReturnValue({ displayName: 'Trino' }),
        getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {
        refresh: vi.fn(),
      } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      connectionFormManager,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    await registeredCommands.get(COMMANDS.previewTable)?.({
      connectionId: activeConnection.id,
      catalog: 'sales',
      schema: 'analytics',
      table: 'orders',
    });

    expect(createBoundedQueryRequest).toHaveBeenCalledWith(
      'SELECT * FROM "sales"."analytics"."orders" LIMIT 100',
      expect.objectContaining({
        rowLimit: 100,
        purpose: 'preview',
        timeoutSeconds: 45,
      }),
    );
    expect(execute).toHaveBeenCalledWith(activeConnection, expect.objectContaining({ purpose: 'preview' }));
    expect(showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('Previewed 2 rows from sales.analytics.orders.'),
    );
  });

  it('requires an active connection before previewing a table', async () => {
    const savedConnection = {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      ssl: true,
    };
    const execute = vi.fn();
    const connectionFormManager = createConnectionFormManager();

    registerCommands(
      {
        getConnection: vi.fn().mockReturnValue(savedConnection),
        isActiveConnection: vi.fn().mockReturnValue(false),
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        execute,
        createBoundedQueryRequest: vi.fn(),
        getDriver: vi.fn(),
        getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {
        refresh: vi.fn(),
      } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      connectionFormManager,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    await registeredCommands.get(COMMANDS.previewTable)?.({
      connectionId: savedConnection.id,
      catalog: 'sales',
      schema: 'analytics',
      table: 'orders',
    });

    expect(execute).not.toHaveBeenCalled();
    expect(showWarningMessage).toHaveBeenCalledWith(
      'Connect to the selected database before previewing a table.',
    );
  });

  it('does not refresh the tree when a targeted schema refresh uses an inactive connection', async () => {
    const savedConnection = {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      ssl: true,
    };
    const refresh = vi.fn();
    const connectionFormManager = createConnectionFormManager();

    registerCommands(
      {
        getConnection: vi.fn().mockReturnValue(savedConnection),
        isActiveConnection: vi.fn().mockReturnValue(false),
        getActiveConnection: vi.fn().mockReturnValue(undefined),
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        getDriver: vi.fn(),
        getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {
        refresh,
      } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      connectionFormManager,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    await registeredCommands.get(COMMANDS.refreshSchema)?.({
      connectionId: savedConnection.id,
    });

    expect(refresh).not.toHaveBeenCalled();
    expect(showInformationMessage).toHaveBeenCalledWith(
      'Connect to Warehouse before refreshing its schema.',
    );
  });
});
