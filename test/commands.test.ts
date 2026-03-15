import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMocks = vi.hoisted(() => ({
  registeredCommands: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  showInputBox: vi.fn(),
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
  showInputBox,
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
    showInputBox: vscodeMocks.showInputBox,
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

function queueConnectionDraftPrompts(options: {
  readonly name: string;
  readonly host: string;
  readonly port: string;
  readonly catalog?: string;
  readonly schema?: string;
  readonly user?: string;
  readonly password?: string;
  readonly includePassword?: boolean;
}): void {
  showInputBox
    .mockResolvedValueOnce(options.name)
    .mockResolvedValueOnce(options.host)
    .mockResolvedValueOnce(options.port)
    .mockResolvedValueOnce(options.catalog ?? '')
    .mockResolvedValueOnce(options.schema ?? '')
    .mockResolvedValueOnce(options.user ?? '');

  if (options.includePassword !== false) {
    showInputBox.mockResolvedValueOnce(options.password ?? '');
  }
}

describe('registerCommands', () => {
  beforeEach(() => {
    registeredCommands.clear();
    showInputBox.mockReset();
    showQuickPick.mockReset();
    showInformationMessage.mockReset();
    showErrorMessage.mockReset();
    showWarningMessage.mockReset();
    withProgress.mockClear();
    executeCommand.mockReset();
  });

  it('tests a new connection before saving it', async () => {
    const savedConnection = {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      ssl: true,
    };
    const saveConnection = vi.fn().mockResolvedValue(savedConnection);
    const testConnection = vi.fn().mockResolvedValue({ ok: true, message: 'Connected.' });
    const refresh = vi.fn();

    registerCommands(
      {
        saveConnection,
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        testConnection,
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {
        refresh,
      } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    queueConnectionDraftPrompts({
      name: 'Warehouse',
      host: 'localhost',
      port: '8080',
      password: 'secret',
    });
    showQuickPick.mockResolvedValueOnce({
      label: 'Yes',
      ssl: true,
    });

    await registeredCommands.get(COMMANDS.addConnection)?.();

    expect(testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: expect.any(String),
        name: 'Warehouse',
        host: 'localhost',
        port: 8080,
        password: 'secret',
        ssl: true,
      }),
    );
    expect(testConnection.mock.invocationCallOrder[0]).toBeLessThan(saveConnection.mock.invocationCallOrder[0]);
    expect(saveConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Warehouse',
        host: 'localhost',
        port: 8080,
        password: 'secret',
        ssl: true,
      }),
    );
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(showInformationMessage).toHaveBeenCalledWith('Tested and saved connection Warehouse.');
  });

  it('does not update an existing connection when verification fails', async () => {
    const existingConnection = {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      ssl: false,
    };
    const getPassword = vi.fn().mockResolvedValue('secret');
    const updateConnection = vi.fn();
    const disconnect = vi.fn();
    const testConnection = vi.fn().mockResolvedValue({ ok: false, message: 'socket hang up' });
    const refresh = vi.fn();

    registerCommands(
      {
        getConnection: vi.fn().mockReturnValue(existingConnection),
        getPassword,
        updateConnection,
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        disconnect,
        getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
        testConnection,
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {
        refresh,
      } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    queueConnectionDraftPrompts({
      name: 'Warehouse',
      host: 'remote.example.com',
      port: '8443',
      includePassword: false,
    });
    showQuickPick
      .mockResolvedValueOnce({
        label: 'Yes',
        ssl: true,
      })
      .mockResolvedValueOnce({
        label: 'Keep saved password',
        action: 'preserve',
      });

    await registeredCommands.get(COMMANDS.editConnection)?.({
      connectionId: existingConnection.id,
    });

    expect(getPassword).toHaveBeenCalled();
    expect(testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: existingConnection.id,
        name: 'Warehouse',
        host: 'remote.example.com',
        port: 8443,
        password: 'secret',
        ssl: true,
      }),
    );
    expect(updateConnection).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(showErrorMessage).toHaveBeenCalledWith(
      'Could not verify Warehouse before updating. socket hang up',
    );
  });

  it('tests a duplicated connection before saving it', async () => {
    const existingConnection = {
      id: 'saved-1',
      name: 'Warehouse',
      driver: 'trino' as const,
      host: 'localhost',
      port: 8080,
      ssl: false,
    };
    const duplicatedConnection = {
      ...existingConnection,
      id: 'saved-2',
      name: 'Warehouse Copy',
      host: 'replica.example.com',
      ssl: true,
    };
    const getPassword = vi.fn().mockResolvedValue('secret');
    const saveConnection = vi.fn().mockResolvedValue(duplicatedConnection);
    const testConnection = vi.fn().mockResolvedValue({ ok: true });
    const refresh = vi.fn();

    registerCommands(
      {
        getConnection: vi.fn().mockReturnValue(existingConnection),
        getPassword,
        saveConnection,
      } as unknown as import('../src/managers/connectionManager').ConnectionManager,
      {
        getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
        testConnection,
      } as unknown as import('../src/managers/driverManager').DriverManager,
      {
        refresh,
      } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider,
      {} as import('../src/native/nativeBinding').NativeBinding,
      { executeEditorQuery: vi.fn() } as unknown as import('../src/query/executionManager').QueryExecutionManager,
      createResultViewManager(),
    );

    queueConnectionDraftPrompts({
      name: 'Warehouse Copy',
      host: 'replica.example.com',
      port: '8443',
      includePassword: false,
    });
    showQuickPick.mockResolvedValueOnce({
      label: 'Yes',
      ssl: true,
    });

    await registeredCommands.get(COMMANDS.duplicateConnection)?.({
      connectionId: existingConnection.id,
    });

    expect(testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: expect.any(String),
        name: 'Warehouse Copy',
        host: 'replica.example.com',
        port: 8443,
        password: 'secret',
        ssl: true,
      }),
    );
    expect(testConnection.mock.invocationCallOrder[0]).toBeLessThan(saveConnection.mock.invocationCallOrder[0]);
    expect(saveConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Warehouse Copy',
        host: 'replica.example.com',
        port: 8443,
        password: 'secret',
        ssl: true,
      }),
    );
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(showInformationMessage).toHaveBeenCalledWith(
      'Tested and duplicated connection as Warehouse Copy.',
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

    registerCommands(
      {
        getConnections: vi.fn().mockReturnValue([selectedConnection]),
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
