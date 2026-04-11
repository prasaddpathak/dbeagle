import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMocks = vi.hoisted(() => ({
  registeredCommands: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  activeTextEditor: undefined as unknown,
  workspaceFolders: [{ uri: { fsPath: '/workspace' } }],
  showInputBox: vi.fn(),
  showQuickPick: vi.fn(),
  showInformationMessage: vi.fn(),
  showErrorMessage: vi.fn(),
  showWarningMessage: vi.fn(),
  setStatusBarMessage: vi.fn(),
  updateConfiguration: vi.fn().mockResolvedValue(undefined),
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
  showInputBox,
  showQuickPick,
  showInformationMessage,
  showErrorMessage,
  showWarningMessage,
  setStatusBarMessage,
  updateConfiguration,
  withProgress,
  executeCommand,
} = vscodeMocks;

vi.mock('vscode', () => ({
  ConfigurationTarget: {
    Global: 1,
    Workspace: 2,
  },
  Disposable: class Disposable {
    constructor(private readonly disposeCallback: () => void) {}

    dispose(): void {
      this.disposeCallback();
    }
  },
  EventEmitter: class EventEmitter<T> {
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

    dispose(): void {
      this.listeners.clear();
    }
  },
  commands: {
    registerCommand: vi.fn((command: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      vscodeMocks.registeredCommands.set(command, handler);
      return {
        dispose: vi.fn(),
      };
    }),
    executeCommand: vscodeMocks.executeCommand,
  },
  Uri: {
    file: (fsPath: string) => ({
      scheme: 'file',
      fsPath,
      path: fsPath,
      toString: () => `file://${fsPath}`,
    }),
  },
  ProgressLocation: {
    Notification: 15,
  },
  window: {
    get activeTextEditor() {
      return vscodeMocks.activeTextEditor;
    },
    showInputBox: vscodeMocks.showInputBox,
    showQuickPick: vscodeMocks.showQuickPick,
    showInformationMessage: vscodeMocks.showInformationMessage,
    showErrorMessage: vscodeMocks.showErrorMessage,
    showWarningMessage: vscodeMocks.showWarningMessage,
    setStatusBarMessage: vscodeMocks.setStatusBarMessage,
    withProgress: vscodeMocks.withProgress,
  },
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn((_key: string, defaultValue: unknown) => defaultValue),
      update: vscodeMocks.updateConfiguration,
    })),
    get workspaceFolders() {
      return vscodeMocks.workspaceFolders;
    },
  },
}));

import { registerCommands } from '../src/commands';
import { COMMANDS, VIEW_IDS } from '../src/constants';

function createTrinoConnection(
  overrides: Partial<import('../src/types/connections').StoredConnectionConfig> = {},
) {
  return {
    id: 'saved-1',
    name: 'Warehouse',
    driver: 'trino' as const,
    settings: {
      host: 'localhost',
      port: 8080,
      ssl: true,
    },
    ...overrides,
  } as import('../src/types/connections').StoredConnectionConfig;
}

function createResultViewManager(
  overrides: Partial<import('../src/results/resultViewManager').ResultViewManager> = {},
) {
  return {
    createSession: vi.fn().mockReturnValue({
      appendPage: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
      cancel: vi.fn(),
    }),
    detachActiveSession: vi.fn(),
    ...overrides,
  } as unknown as import('../src/results/resultViewManager').ResultViewManager;
}

function createQueryParametersManager(
  overrides: Partial<import('../src/query/queryParametersManager').QueryParametersManager> = {},
) {
  return {
    clearVisibleParameters: vi.fn().mockResolvedValue(undefined),
    focusView: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as import('../src/query/queryParametersManager').QueryParametersManager;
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

function createScratchService(
  overrides: Partial<import('../src/scratches/scratchService').ScratchService> = {},
) {
  return {
    createScratch: vi.fn().mockResolvedValue(undefined),
    deleteScratch: vi.fn().mockResolvedValue(undefined),
    openScratch: vi.fn().mockResolvedValue(undefined),
    listScratches: vi.fn().mockResolvedValue([]),
    renameScratch: vi.fn().mockResolvedValue({
      scheme: 'file',
      fsPath: '/scratch/renamed.sql',
      path: '/scratch/renamed.sql',
      toString: () => 'file:///scratch/renamed.sql',
    }),
    revealScratchFolder: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as import('../src/scratches/scratchService').ScratchService;
}

describe('registerCommands', () => {
  beforeEach(() => {
    registeredCommands.clear();
    vscodeMocks.activeTextEditor = undefined;
    showInputBox.mockReset();
    showQuickPick.mockReset();
    showInformationMessage.mockReset();
    showErrorMessage.mockReset();
    showWarningMessage.mockReset();
    setStatusBarMessage.mockReset();
    updateConfiguration.mockReset();
    withProgress.mockClear();
    executeCommand.mockReset();
  });

  it('enables read-only mode from the connections title action', async () => {
    registerCommands(
      {} as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {} as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      createConnectionFormManager(),
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
    );

    await registeredCommands.get(COMMANDS.enableReadOnlyMode)?.();

    expect(updateConfiguration).toHaveBeenCalledWith('query.blockMutations', true, 2);
    expect(setStatusBarMessage).toHaveBeenCalledWith(
      'DBeagle read-only mode enabled. Mutating SQL is blocked.',
      4000,
    );
  });

  it('disables read-only mode from the connections title action', async () => {
    registerCommands(
      {} as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {} as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      createConnectionFormManager(),
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
    );

    await registeredCommands.get(COMMANDS.disableReadOnlyMode)?.();

    expect(updateConfiguration).toHaveBeenCalledWith('query.blockMutations', false, 2);
    expect(setStatusBarMessage).toHaveBeenCalledWith(
      'DBeagle read-only mode disabled. Writes are now allowed.',
      4000,
    );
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
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
    );

    await registeredCommands.get(COMMANDS.addConnection)?.();

    expect(connectionFormManager.openCreate).toHaveBeenCalledWith();
  });

  it('opens the webview form when editing an existing connection', async () => {
    const existingConnection = createTrinoConnection({
      settings: {
        host: 'localhost',
        port: 8080,
        ssl: false,
      },
    });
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
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
    );

    await registeredCommands.get(COMMANDS.editConnection)?.({
      connectionId: existingConnection.id,
    });

    expect(connectionFormManager.openEdit).toHaveBeenCalledWith(existingConnection);
  });

  it('opens the webview form when duplicating a connection', async () => {
    const existingConnection = createTrinoConnection({
      settings: {
        host: 'localhost',
        port: 8080,
        ssl: false,
      },
    });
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
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
    );

    await registeredCommands.get(COMMANDS.duplicateConnection)?.({
      connectionId: existingConnection.id,
    });

    expect(connectionFormManager.openDuplicate).toHaveBeenCalledWith(existingConnection);
  });

  it('updates the active schema scope from the schema selection command', async () => {
    const existingConnection = createTrinoConnection({
      settings: {
        host: 'localhost',
        port: 8080,
        ssl: true,
      },
      activeSchemas: [{ catalog: 'sales', schema: 'analytics' }],
    });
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
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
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
    const selectedConnection = createTrinoConnection({
      settings: {
        host: 'localhost',
        port: 8080,
        catalog: 'sales',
        schema: 'analytics',
        ssl: true,
      },
    });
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
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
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

  it('uses the active connection name in the picker title for toolbar connection switching', async () => {
    const activeConnection = createTrinoConnection({
      id: 'mysql-1',
      name: 'Mysql Local',
      driver: 'mysql' as const,
      settings: {
        host: 'localhost',
        port: 3306,
        ssl: true,
      },
    });
    const selectedConnection = createTrinoConnection({
      id: 'mysql-2',
      name: 'Mysql Read Replica',
      driver: 'mysql' as const,
      settings: {
        host: 'replica.local',
        port: 3306,
        ssl: true,
      },
    });

    registerCommands(
      {
        getConnections: vi.fn().mockReturnValue([activeConnection, selectedConnection]),
        getActiveConnection: vi.fn().mockReturnValue(activeConnection),
        setActiveConnection: vi.fn().mockResolvedValue(undefined),
        getPassword: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        connect: vi.fn().mockResolvedValue(undefined),
        getDriverDisplayName: vi.fn().mockReturnValue('MySQL'),
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {
        refresh: vi.fn(),
      } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      createConnectionFormManager(),
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
    );

    showQuickPick.mockResolvedValueOnce({
      label: selectedConnection.name,
      description: 'replica.local:3306',
      connection: selectedConnection,
    });

    await registeredCommands.get(COMMANDS.connectToolbarMySql)?.();

    expect(showQuickPick).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'Add new connection',
          description: 'Create and save a connection',
          detail: 'Stored in DBeagle settings, password kept in SecretStorage',
          connection: 'create',
        }),
      ]),
      expect.objectContaining({
        title: 'Select a DBeagle connection (current: Mysql Local)',
      }),
    );
  });

  it('finishes the connect flow even if the success notification remains open', async () => {
    const selectedConnection = createTrinoConnection({
      settings: {
        host: 'localhost',
        port: 8080,
        catalog: 'sales',
        schema: 'analytics',
        ssl: true,
      },
    });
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
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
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
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
    );

    await registeredCommands.get(COMMANDS.connect)?.();

    expect(connectionFormManager.openCreate).toHaveBeenCalledWith({ preferSaveAndConnect: true });
    expect(connect).not.toHaveBeenCalled();
    expect(setActiveConnection).not.toHaveBeenCalled();
  });

  it('shows successful query completion in the status bar for a short time', async () => {
    const activeConnection = createTrinoConnection();
    const executeEditorQuery = vi.fn().mockResolvedValue({
      outcome: 'success',
      message: 'Query complete. Streamed 180 rows in 490ms.',
    });
    vscodeMocks.activeTextEditor = {
      document: {
        languageId: 'sql',
      },
    };

    registerCommands(
      {
        getActiveConnection: vi.fn().mockReturnValue(activeConnection),
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {} as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      createConnectionFormManager(),
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
    );

    await registeredCommands.get(COMMANDS.runQuery)?.();

    expect(executeEditorQuery).toHaveBeenCalledWith(
      vscodeMocks.activeTextEditor,
      activeConnection,
      expect.any(Object),
    );
    expect(setStatusBarMessage).toHaveBeenCalledWith(
      'Query complete. Streamed 180 rows in 490ms.',
      2500,
    );
    expect(showInformationMessage).not.toHaveBeenCalled();
    expect(showErrorMessage).not.toHaveBeenCalled();
  });

  it('keeps failed query messages visible a bit longer in the status bar', async () => {
    const activeConnection = createTrinoConnection();
    const executeEditorQuery = vi.fn().mockResolvedValue({
      outcome: 'failed',
      message: 'Query failed for Warehouse. syntax error at or near FROM.',
    });
    vscodeMocks.activeTextEditor = {
      document: {
        languageId: 'sql',
      },
    };

    registerCommands(
      {
        getActiveConnection: vi.fn().mockReturnValue(activeConnection),
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {} as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      createConnectionFormManager(),
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
    );

    await registeredCommands.get(COMMANDS.runQuery)?.();

    expect(setStatusBarMessage).toHaveBeenCalledWith(
      'Query failed for Warehouse. syntax error at or near FROM.',
      5000,
    );
    expect(showErrorMessage).not.toHaveBeenCalled();
  });

  it('disposes the previous query status message before showing a new one', async () => {
    const activeConnection = createTrinoConnection();
    const executeEditorQuery = vi.fn()
      .mockResolvedValueOnce({
        outcome: 'failed',
        message: 'Query failed for Warehouse. network timeout.',
      })
      .mockResolvedValueOnce({
        outcome: 'success',
        message: 'Query complete. Streamed 2 rows in 25ms.',
      });
    const firstStatusMessage = {
      dispose: vi.fn(),
    };
    const secondStatusMessage = {
      dispose: vi.fn(),
    };
    setStatusBarMessage
      .mockReturnValueOnce(firstStatusMessage)
      .mockReturnValueOnce(secondStatusMessage);
    vscodeMocks.activeTextEditor = {
      document: {
        languageId: 'sql',
      },
    };

    registerCommands(
      {
        getActiveConnection: vi.fn().mockReturnValue(activeConnection),
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {} as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      createConnectionFormManager(),
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
    );

    await registeredCommands.get(COMMANDS.runQuery)?.();
    await registeredCommands.get(COMMANDS.runQuery)?.();

    expect(firstStatusMessage.dispose).toHaveBeenCalledTimes(1);
    expect(secondStatusMessage.dispose).not.toHaveBeenCalled();
  });

  it('previews a table from the connection tree', async () => {
    const activeConnection = createTrinoConnection({
      settings: {
        host: 'localhost',
        port: 8080,
        ssl: true,
        timeoutSeconds: 45,
      },
    });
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
    const previewSession = {
      appendPage: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
      cancel: vi.fn(),
    };
    const createSession = vi.fn().mockReturnValue(previewSession);
    const resultViewManager = createResultViewManager({
      createSession,
    });

    registerCommands(
      {
        getConnection: vi.fn().mockReturnValue(activeConnection),
        isActiveConnection: vi.fn().mockReturnValue(true),
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        execute,
        createBoundedQueryRequest,
        buildTablePreviewSql: vi.fn().mockReturnValue('SELECT * FROM "sales"."analytics"."orders" LIMIT 100'),
        getDriver: vi.fn().mockReturnValue({ displayName: 'Trino' }),
        getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {
        refresh: vi.fn(),
      } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      connectionFormManager,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createQueryParametersManager(),
      resultViewManager,
      createScratchService(),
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
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        documentLabel: 'sales.analytics.orders',
        connectionName: activeConnection.name,
        statementType: 'preview',
      }),
      {
        revealInMainView: true,
      },
    );
    expect(previewSession.appendPage).toHaveBeenCalledWith(
      expect.objectContaining({
        columns: [{ name: 'order_id' }, { name: 'status' }],
        rows: [
          [101, 'pending'],
          [102, 'complete'],
        ],
      }),
    );
    expect(previewSession.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        executionTimeMs: 125,
        statusMessage: 'Previewed 2 rows from sales.analytics.orders.',
      }),
    );
    expect(executeCommand).toHaveBeenCalledWith(`${VIEW_IDS.results}.focus`);
    expect(showInformationMessage).not.toHaveBeenCalled();
  });

  it('requires an active connection before previewing a table', async () => {
    const savedConnection = createTrinoConnection();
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
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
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
    const savedConnection = createTrinoConnection();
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
      createQueryParametersManager(),
      createResultViewManager(),
      createScratchService(),
    );

    await registeredCommands.get(COMMANDS.refreshSchema)?.({
      connectionId: savedConnection.id,
    });

    expect(refresh).not.toHaveBeenCalled();
    expect(showInformationMessage).toHaveBeenCalledWith(
      'Connect to Warehouse before refreshing its schema.',
    );
  });

  it('creates a new scratch from the command surface', async () => {
    const scratchService = createScratchService();

    registerCommands(
      {} as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {} as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      createConnectionFormManager(),
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createQueryParametersManager(),
      createResultViewManager(),
      scratchService,
    );

    await registeredCommands.get(COMMANDS.newScratch)?.();

    expect(scratchService.createScratch).toHaveBeenCalledWith();
  });

  it('reopens a selected scratch from the quick pick', async () => {
    const scratch = {
      fileName: 'scratch-20260331-101530.sql',
      relativePath: 'scratch-20260331-101530.sql',
      modifiedAt: '2026-03-31T10:15:30.000Z',
      lastOpenedAt: '2026-03-31T10:16:00.000Z',
      uri: {
        scheme: 'file',
        fsPath: '/scratch/scratch-20260331-101530.sql',
        path: '/scratch/scratch-20260331-101530.sql',
        toString: () => 'file:///scratch/scratch-20260331-101530.sql',
      },
    };
    const scratchService = createScratchService({
      listScratches: vi.fn().mockResolvedValue([scratch]),
    });

    registerCommands(
      {} as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {} as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      createConnectionFormManager(),
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createQueryParametersManager(),
      createResultViewManager(),
      scratchService,
    );

    showQuickPick.mockResolvedValueOnce({
      label: scratch.fileName,
      description: 'Opened 2026-03-31 10:16',
      detail: scratch.uri.fsPath,
      scratch,
    });

    await registeredCommands.get(COMMANDS.openScratch)?.();

    expect(showQuickPick).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          label: scratch.fileName,
          scratch,
        }),
      ]),
      expect.objectContaining({
        title: 'Open a DBeagle scratch',
      }),
    );
    expect(scratchService.openScratch).toHaveBeenCalledWith(scratch.uri);
  });

  it('reveals the scratch folder from the command surface', async () => {
    const scratchService = createScratchService();

    registerCommands(
      {} as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {} as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      createConnectionFormManager(),
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createQueryParametersManager(),
      createResultViewManager(),
      scratchService,
    );

    await registeredCommands.get(COMMANDS.revealScratchFolder)?.();

    expect(scratchService.revealScratchFolder).toHaveBeenCalledWith();
  });

  it('deletes a scratch from a tree-item selection after confirmation', async () => {
    const scratchUri = {
      scheme: 'file',
      fsPath: '/scratch/scratch-20260331-101530.sql',
      path: '/scratch/scratch-20260331-101530.sql',
      toString: () => 'file:///scratch/scratch-20260331-101530.sql',
    };
    const scratchService = createScratchService();
    showWarningMessage.mockResolvedValueOnce('Delete');

    registerCommands(
      {} as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {} as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      createConnectionFormManager(),
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createQueryParametersManager(),
      createResultViewManager(),
      scratchService,
    );

    await registeredCommands.get(COMMANDS.deleteScratch)?.({
      resourceUri: scratchUri,
    });

    expect(showWarningMessage).toHaveBeenCalledWith(
      'Delete the scratch scratch-20260331-101530.sql?',
      { modal: true },
      'Delete',
    );
    expect(scratchService.deleteScratch).toHaveBeenCalledWith(
      expect.objectContaining({
        fsPath: scratchUri.fsPath,
      }),
    );
    expect(showInformationMessage).toHaveBeenCalledWith('Deleted scratch scratch-20260331-101530.sql.');
  });

  it('renames a scratch from a tree-item selection', async () => {
    const scratch = {
      fileName: 'scratch-20260331-101530.sql',
      relativePath: 'scratch-20260331-101530.sql',
      modifiedAt: '2026-03-31T10:15:30.000Z',
      lastOpenedAt: '2026-03-31T10:16:00.000Z',
      uri: {
        scheme: 'file',
        fsPath: '/scratch/scratch-20260331-101530.sql',
        path: '/scratch/scratch-20260331-101530.sql',
        toString: () => 'file:///scratch/scratch-20260331-101530.sql',
      },
    };
    const renamedUri = {
      scheme: 'file',
      fsPath: '/scratch/weekly-check.sql',
      path: '/scratch/weekly-check.sql',
      toString: () => 'file:///scratch/weekly-check.sql',
    };
    const scratchService = createScratchService({
      listScratches: vi.fn().mockResolvedValue([scratch]),
      renameScratch: vi.fn().mockResolvedValue(renamedUri),
    });
    showInputBox.mockResolvedValueOnce('weekly-check');

    registerCommands(
      {} as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {} as unknown as import('../src/managers/driverManager').DriverManager,
      {} as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      createConnectionFormManager(),
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createQueryParametersManager(),
      createResultViewManager(),
      scratchService,
    );

    await registeredCommands.get(COMMANDS.renameScratch)?.({
      resourceUri: scratch.uri,
    });

    expect(showInputBox).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Rename a DBeagle scratch',
        value: 'scratch-20260331-101530',
      }),
    );
    expect(scratchService.renameScratch).toHaveBeenCalledWith(scratch.uri, 'weekly-check');
    expect(scratchService.openScratch).toHaveBeenCalledWith(renamedUri);
    expect(showInformationMessage).toHaveBeenCalledWith('Renamed scratch to weekly-check.sql.');
  });
});
