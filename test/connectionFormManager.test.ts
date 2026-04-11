import type { ExtensionContext } from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

function createMssqlConnection(
  overrides: Partial<import('../src/types/connections').StoredConnectionConfig> = {},
) {
  return {
    id: 'saved-mssql-1',
    name: 'Warehouse SQL Server',
    driver: 'mssql' as const,
    settings: {
      host: 'sql.example.com',
      port: 1433,
      database: 'warehouse',
      schema: 'analytics',
      user: 'reader',
      ssl: true,
      trustServerCertificate: false,
    },
    ...overrides,
  } as import('../src/types/connections').StoredConnectionConfig;
}

function createVerticaConnection() {
  return {
    id: 'saved-pg',
    name: 'Warehouse Vertica',
    driver: 'vertica' as const,
    settings: {
      host: 'vertica.example.com',
      port: 5433,
      database: 'warehouse',
      schema: 'dbo',
      ssl: true,
    },
  } as import('../src/types/connections').StoredConnectionConfig;
}

function createPanelHarness() {
  const disposeListeners: Array<() => void> = [];
  let receiveMessage: ((message: unknown) => void) | undefined;

  const panel = {
    webview: {
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: vi.fn((value: { path?: string }) => `webview:${value.path ?? ''}`),
      postMessage: vi.fn(async (_message: unknown) => true),
      onDidReceiveMessage: vi.fn((listener: (message: unknown) => void) => {
        receiveMessage = listener;
        return {
          dispose: vi.fn(),
        };
      }),
    },
    onDidDispose: vi.fn((listener: () => void) => {
      disposeListeners.push(listener);
      return {
        dispose: vi.fn(),
      };
    }),
    dispose: vi.fn(() => {
      for (const listener of disposeListeners) {
        listener();
      }
    }),
  };

  return {
    panel,
    async sendMessage(message: unknown) {
      receiveMessage?.(message);
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    postedMessages() {
      return panel.webview.postMessage.mock.calls.map(([message]) => message);
    },
  };
}

const vscodeMocks = vi.hoisted(() => ({
  createWebviewPanel: vi.fn(),
  showInformationMessage: vi.fn(),
  showWarningMessage: vi.fn(),
  showErrorMessage: vi.fn(),
  withProgress: vi.fn(async (_options: unknown, task: () => Promise<unknown>) => task()),
}));

vi.mock('vscode', () => ({
  ThemeIcon: class ThemeIcon {
    constructor(public readonly id: string) {}
  },
  ProgressLocation: {
    Notification: 15,
  },
  ViewColumn: {
    Active: 1,
  },
  Uri: {
    joinPath: (...parts: Array<string | { path?: string }>) => ({
      path: parts
        .map((part) => (typeof part === 'string' ? part : part.path ?? ''))
        .join('/'),
    }),
  },
  window: {
    createWebviewPanel: vscodeMocks.createWebviewPanel,
    showInformationMessage: vscodeMocks.showInformationMessage,
    showWarningMessage: vscodeMocks.showWarningMessage,
    showErrorMessage: vscodeMocks.showErrorMessage,
    withProgress: vscodeMocks.withProgress,
  },
}));

import { ConnectionFormManager } from '../src/connectionForm/connectionFormManager';

function createContext(): ExtensionContext {
  return {
    extensionUri: { path: '/extension-root' },
  } as unknown as ExtensionContext;
}

describe('ConnectionFormManager', () => {
  beforeEach(() => {
    vscodeMocks.createWebviewPanel.mockReset();
    vscodeMocks.showInformationMessage.mockReset();
    vscodeMocks.showWarningMessage.mockReset();
    vscodeMocks.showErrorMessage.mockReset();
    vscodeMocks.withProgress.mockClear();
  });

  it('tests and saves a new connection from the webview form', async () => {
    const harness = createPanelHarness();
    vscodeMocks.createWebviewPanel.mockReturnValue(harness.panel);

    const savedConnection = createTrinoConnection({
      settings: {
        host: 'trino.example.com',
        port: 8443,
        ssl: true,
      },
    });
    const connectionManager = {
      getPassword: vi.fn(),
      saveConnection: vi.fn().mockResolvedValue(savedConnection),
    } as unknown as import('../src/managers/connectionManager').ConnectionManager;
    const driverManager = {
      testConnection: vi.fn().mockResolvedValue({ ok: true, message: 'Connected.' }),
    } as unknown as import('../src/managers/driverManager').DriverManager;
    const treeProvider = {
      refresh: vi.fn(),
    } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider;

    const manager = new ConnectionFormManager(createContext(), connectionManager, driverManager, treeProvider);
    const outcomePromise = manager.openCreate();

    await harness.sendMessage({ type: 'ready' });
    await harness.sendMessage({
      type: 'runAction',
      action: 'save',
      form: {
        name: 'Warehouse',
        driver: 'trino',
        host: 'trino.example.com',
        port: '8443',
        catalog: 'sales',
        schema: 'analytics',
        user: 'reader',
        password: 'secret',
        passwordMode: 'set',
        ssl: true,
        verifyServerCertificate: true,
        headers: 'X-Test=true',
        properties: 'query_max_run_time=5m',
        timeoutSeconds: '120',
        trustServerCertificate: false,
        maxPoolSize: '',
      },
    });

    const outcome = await outcomePromise;

    expect(harness.postedMessages()[0]).toMatchObject({
      type: 'initialize',
      mode: 'create',
      driverLocked: false,
      hasStoredPassword: false,
      driverOptions: [
        { value: 'trino', label: 'Trino', disabled: false, iconUri: expect.any(String) },
        { value: 'postgres', label: 'PostgreSQL', disabled: false, iconUri: expect.any(String) },
        { value: 'mysql', label: 'MySQL', disabled: false, iconUri: expect.any(String) },
        { value: 'mssql', label: 'Microsoft SQL Server', disabled: false, iconUri: expect.any(String) },
        { value: 'vertica', label: 'Vertica', disabled: false, iconUri: expect.any(String) },
      ],
      form: expect.objectContaining({
        driver: '',
        port: '',
        ssl: false,
      }),
    });
    expect(driverManager.testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Warehouse',
        password: 'secret',
        settings: {
          host: 'trino.example.com',
          port: 8443,
          catalog: 'sales',
          schema: 'analytics',
          user: 'reader',
          ssl: true,
          verifyServerCertificate: true,
          headers: { 'X-Test': 'true' },
          properties: { query_max_run_time: '5m' },
          timeoutSeconds: 120,
        },
      }),
    );
    expect(connectionManager.saveConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Warehouse',
        password: 'secret',
        settings: expect.objectContaining({
          host: 'trino.example.com',
          port: 8443,
          timeoutSeconds: 120,
        }),
      }),
    );
    expect(treeProvider.refresh).toHaveBeenCalledTimes(1);
    expect(vscodeMocks.showInformationMessage).toHaveBeenCalledWith(
      'Tested and saved connection Warehouse.',
    );
    expect(outcome).toEqual({
      connection: savedConnection,
      connected: false,
    });
  });

  it('closes the form after save even if the success notification remains open', async () => {
    const harness = createPanelHarness();
    vscodeMocks.createWebviewPanel.mockReturnValue(harness.panel);
    vscodeMocks.showInformationMessage.mockImplementation(
      () => new Promise(() => undefined) as ReturnType<typeof vscodeMocks.showInformationMessage>,
    );

    const savedConnection = createTrinoConnection({
      settings: {
        host: 'trino.example.com',
        port: 8443,
        ssl: true,
      },
    });
    const connectionManager = {
      getPassword: vi.fn(),
      saveConnection: vi.fn().mockResolvedValue(savedConnection),
    } as unknown as import('../src/managers/connectionManager').ConnectionManager;
    const driverManager = {
      testConnection: vi.fn().mockResolvedValue({ ok: true, message: 'Connected.' }),
    } as unknown as import('../src/managers/driverManager').DriverManager;
    const treeProvider = {
      refresh: vi.fn(),
    } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider;

    const manager = new ConnectionFormManager(createContext(), connectionManager, driverManager, treeProvider);
    const outcomePromise = manager.openCreate();

    await harness.sendMessage({ type: 'ready' });
    await harness.sendMessage({
      type: 'runAction',
      action: 'save',
      form: {
        name: 'Warehouse',
        driver: 'trino',
        host: 'trino.example.com',
        port: '8443',
        catalog: 'sales',
        schema: 'analytics',
        user: 'reader',
        password: '',
        passwordMode: 'clear',
        ssl: true,
        verifyServerCertificate: true,
        headers: '',
        properties: '',
        timeoutSeconds: '',
        trustServerCertificate: false,
        maxPoolSize: '',
      },
    });

    await expect(outcomePromise).resolves.toEqual({
      connection: savedConnection,
      connected: false,
    });
    expect(harness.panel.dispose).toHaveBeenCalledTimes(1);
  });

  it('does not update an existing connection when verification fails', async () => {
    const harness = createPanelHarness();
    vscodeMocks.createWebviewPanel.mockReturnValue(harness.panel);
    vscodeMocks.showErrorMessage.mockImplementation(
      () => new Promise(() => undefined) as ReturnType<typeof vscodeMocks.showErrorMessage>,
    );

    const sourceConnection = createTrinoConnection();
    const connectionManager = {
      getPassword: vi.fn().mockResolvedValue('secret'),
      getTrinoHeaders: vi.fn().mockResolvedValue(undefined),
      updateConnection: vi.fn(),
    } as unknown as import('../src/managers/connectionManager').ConnectionManager;
    const driverManager = {
      testConnection: vi.fn().mockResolvedValue({ ok: false, message: 'socket hang up' }),
      disconnect: vi.fn(),
    } as unknown as import('../src/managers/driverManager').DriverManager;
    const treeProvider = {
      refresh: vi.fn(),
    } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider;

    const manager = new ConnectionFormManager(createContext(), connectionManager, driverManager, treeProvider);
    const outcomePromise = manager.openEdit(sourceConnection);

    await harness.sendMessage({ type: 'ready' });
    await harness.sendMessage({
      type: 'runAction',
      action: 'save',
      form: {
        name: 'Warehouse',
        driver: 'trino',
        host: 'remote.example.com',
        port: '8443',
        catalog: '',
        schema: '',
        user: '',
        password: '',
        passwordMode: 'preserve',
        ssl: true,
        verifyServerCertificate: true,
        headers: '',
        properties: '',
        timeoutSeconds: '',
        trustServerCertificate: false,
        maxPoolSize: '',
      },
    });

    const postedMessages = harness.postedMessages();

    expect(driverManager.testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'saved-1',
        password: 'secret',
        settings: expect.objectContaining({
          host: 'remote.example.com',
          port: 8443,
        }),
      }),
    );
    expect(connectionManager.updateConnection).not.toHaveBeenCalled();
    expect(driverManager.disconnect).not.toHaveBeenCalled();
    expect(treeProvider.refresh).not.toHaveBeenCalled();
    expect(postedMessages.at(-1)).toMatchObject({
      type: 'actionState',
      action: 'save',
      status: 'error',
    });
    expect(vscodeMocks.showErrorMessage).toHaveBeenCalledWith(
      'Could not verify Warehouse before saving. socket hang up',
    );

    harness.panel.dispose();
    await expect(outcomePromise).resolves.toBeUndefined();
  });

  it('copies the saved password for duplicate save-and-connect flows', async () => {
    const harness = createPanelHarness();
    vscodeMocks.createWebviewPanel.mockReturnValue(harness.panel);

    const sourceConnection = createTrinoConnection();
    const duplicatedConnection = createTrinoConnection({
      id: 'saved-2',
      name: 'Warehouse Copy',
      settings: {
        host: 'replica.example.com',
        port: 8443,
        ssl: true,
      },
    });
    const connectionManager = {
      getPassword: vi.fn().mockResolvedValue('secret'),
      getTrinoHeaders: vi.fn().mockResolvedValue(undefined),
      saveConnection: vi.fn().mockResolvedValue(duplicatedConnection),
      setActiveConnection: vi.fn().mockResolvedValue(undefined),
    } as unknown as import('../src/managers/connectionManager').ConnectionManager;
    const driverManager = {
      testConnection: vi.fn().mockResolvedValue({ ok: true }),
      connect: vi.fn().mockResolvedValue(undefined),
    } as unknown as import('../src/managers/driverManager').DriverManager;
    const treeProvider = {
      refresh: vi.fn(),
    } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider;

    const manager = new ConnectionFormManager(createContext(), connectionManager, driverManager, treeProvider);
    const outcomePromise = manager.openDuplicate(sourceConnection, { preferSaveAndConnect: true });

    await harness.sendMessage({ type: 'ready' });
    await harness.sendMessage({
      type: 'runAction',
      action: 'saveAndConnect',
      form: {
        name: 'Warehouse Copy',
        driver: 'trino',
        host: 'replica.example.com',
        port: '8443',
        catalog: '',
        schema: '',
        user: '',
        password: '',
        passwordMode: 'preserve',
        ssl: true,
        verifyServerCertificate: true,
        headers: '',
        properties: '',
        timeoutSeconds: '',
        trustServerCertificate: false,
        maxPoolSize: '',
      },
    });

    const outcome = await outcomePromise;

    expect(driverManager.testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        password: 'secret',
      }),
    );
    expect(connectionManager.saveConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Warehouse Copy',
        password: 'secret',
        settings: expect.objectContaining({
          host: 'replica.example.com',
        }),
      }),
    );
    expect(driverManager.connect).toHaveBeenCalledWith(duplicatedConnection);
    expect(connectionManager.setActiveConnection).toHaveBeenCalledWith(duplicatedConnection.id);
    expect(treeProvider.refresh).toHaveBeenCalledTimes(1);
    expect(vscodeMocks.showInformationMessage).toHaveBeenCalledWith(
      'Tested, saved, and connected Warehouse Copy.',
    );
    expect(outcome).toEqual({
      connection: duplicatedConnection,
      connected: true,
    });
  });

  it('opens edit and duplicate forms for saved Vertica connections', async () => {
    const editHarness = createPanelHarness();
    const duplicateHarness = createPanelHarness();
    vscodeMocks.createWebviewPanel
      .mockReturnValueOnce(editHarness.panel)
      .mockReturnValueOnce(duplicateHarness.panel);
    const connectionManager = {
      getPassword: vi.fn().mockResolvedValue(undefined),
    } as unknown as import('../src/managers/connectionManager').ConnectionManager;
    const driverManager = {} as import('../src/managers/driverManager').DriverManager;
    const treeProvider = {} as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider;
    const verticaConnection = createVerticaConnection();

    const manager = new ConnectionFormManager(createContext(), connectionManager, driverManager, treeProvider);

    const editPromise = manager.openEdit(verticaConnection);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await editHarness.sendMessage({ type: 'ready' });
    expect(editHarness.postedMessages()[0]).toMatchObject({
      type: 'initialize',
      mode: 'edit',
      driverLocked: true,
      form: expect.objectContaining({
        driver: 'vertica',
        port: '5433',
        catalog: 'warehouse',
        schema: 'dbo',
      }),
    });
    editHarness.panel.dispose();
    await expect(editPromise).resolves.toBeUndefined();

    const duplicatePromise = manager.openDuplicate(verticaConnection);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await duplicateHarness.sendMessage({ type: 'ready' });
    expect(duplicateHarness.postedMessages()[0]).toMatchObject({
      type: 'initialize',
      mode: 'duplicate',
      driverLocked: true,
      form: expect.objectContaining({
        name: 'Warehouse Vertica Copy',
        driver: 'vertica',
        port: '5433',
      }),
    });
    duplicateHarness.panel.dispose();
    await expect(duplicatePromise).resolves.toBeUndefined();

    expect(connectionManager.getPassword).toHaveBeenCalledTimes(4);
    expect(vscodeMocks.showErrorMessage).not.toHaveBeenCalled();
  });

  it('tests, saves, and connects a new SQL Server connection from the webview form', async () => {
    const harness = createPanelHarness();
    vscodeMocks.createWebviewPanel.mockReturnValue(harness.panel);

    const savedConnection = createMssqlConnection({
      settings: {
        host: 'sql.example.com',
        port: 1433,
        database: 'warehouse',
        schema: 'analytics',
        user: 'reader',
        ssl: true,
        timeoutSeconds: 20,
        trustServerCertificate: true,
        maxPoolSize: 12,
      },
    });
    const connectionManager = {
      getPassword: vi.fn(),
      saveConnection: vi.fn().mockResolvedValue(savedConnection),
      setActiveConnection: vi.fn().mockResolvedValue(undefined),
    } as unknown as import('../src/managers/connectionManager').ConnectionManager;
    const driverManager = {
      testConnection: vi.fn().mockResolvedValue({ ok: true, message: 'Connected.' }),
      connect: vi.fn().mockResolvedValue(undefined),
    } as unknown as import('../src/managers/driverManager').DriverManager;
    const treeProvider = {
      refresh: vi.fn(),
    } as unknown as import('../src/providers/connectionTreeProvider').ConnectionTreeProvider;

    const manager = new ConnectionFormManager(createContext(), connectionManager, driverManager, treeProvider);
    const outcomePromise = manager.openCreate({ preferSaveAndConnect: true });

    await harness.sendMessage({ type: 'ready' });
    await harness.sendMessage({
      type: 'runAction',
      action: 'saveAndConnect',
      form: {
        name: 'Warehouse SQL Server',
        driver: 'mssql',
        host: 'sql.example.com',
        port: '1433',
        catalog: 'warehouse',
        schema: 'analytics',
        user: 'reader',
        password: 'secret',
        passwordMode: 'set',
        ssl: true,
        verifyServerCertificate: false,
        headers: '',
        properties: '',
        timeoutSeconds: '20',
        trustServerCertificate: true,
        maxPoolSize: '12',
      },
    });

    const outcome = await outcomePromise;

    expect(driverManager.testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Warehouse SQL Server',
        password: 'secret',
        settings: expect.objectContaining({
          host: 'sql.example.com',
          port: 1433,
          database: 'warehouse',
          schema: 'analytics',
          timeoutSeconds: 20,
          trustServerCertificate: true,
          maxPoolSize: 12,
        }),
      }),
    );
    expect(connectionManager.saveConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Warehouse SQL Server',
        password: 'secret',
        settings: expect.objectContaining({
          host: 'sql.example.com',
          port: 1433,
          database: 'warehouse',
          schema: 'analytics',
          timeoutSeconds: 20,
          trustServerCertificate: true,
          maxPoolSize: 12,
        }),
      }),
    );
    expect(driverManager.connect).toHaveBeenCalledWith(savedConnection);
    expect(connectionManager.setActiveConnection).toHaveBeenCalledWith(savedConnection.id);
    expect(treeProvider.refresh).toHaveBeenCalledTimes(1);
    expect(vscodeMocks.showInformationMessage).toHaveBeenCalledWith(
      'Tested, saved, and connected Warehouse SQL Server.',
    );
    expect(outcome).toEqual({
      connection: savedConnection,
      connected: true,
    });
  });
});
