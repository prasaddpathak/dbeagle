import type { ExtensionContext } from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const storedConnections = { value: [] as unknown[] };
const storeSecret = vi.fn();
const deleteSecret = vi.fn();
const getSecret = vi.fn();
const showWarningMessage = vi.fn();
const updateConfiguration = vi.fn(async (_key: string, value: unknown) => {
  storedConnections.value = value as unknown[];
});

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

function createTestContext(): ExtensionContext {
  // ConnectionManager only touches `secrets` and `subscriptions` in these tests.
  return {
    secrets: {
      store: storeSecret,
      delete: deleteSecret,
      get: getSecret,
    },
    subscriptions: [],
  } as unknown as ExtensionContext;
}

vi.mock('vscode', () => ({
  ConfigurationTarget: {
    Global: 1,
  },
  EventEmitter: MockEventEmitter,
  window: {
    showWarningMessage,
  },
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn((_key: string, defaultValue: unknown) => storedConnections.value ?? defaultValue),
      update: updateConfiguration,
    })),
    onDidChangeConfiguration: vi.fn(() => ({
      dispose: vi.fn(),
    })),
  },
}));

describe('ConnectionManager', () => {
  beforeEach(() => {
    storedConnections.value = [];
    storeSecret.mockReset();
    deleteSecret.mockReset();
    getSecret.mockReset();
    showWarningMessage.mockReset();
    updateConfiguration.mockClear();
  });

  it('sanitizes, preserves valid multi-driver entries, and persists connections with secrets', async () => {
    storedConnections.value = [
      {
        id: 'invalid',
        name: 'Broken',
        driver: 'trino',
        host: 'db.example.com',
        port: 5432,
        ssl: true,
      },
      {
        id: 'p',
        name: 'Analytics',
        driver: 'postgres',
        settings: {
          host: 'pg.example.com',
          port: 5432,
          database: 'warehouse',
          ssl: true,
        },
      },
      {
        id: 'b',
        name: 'Zulu',
        driver: 'trino',
        settings: {
          host: 'zulu.example.com',
          port: 8443,
          ssl: true,
        },
        activeSchemas: [
          { catalog: 'sales', schema: 'analytics' },
          { catalog: 'sales', schema: 'analytics' },
          { catalog: '', schema: 'broken' },
        ],
      },
      {
        id: 'a',
        name: 'Alpha',
        driver: 'trino',
        settings: {
          host: 'alpha.example.com',
          port: 8080,
          ssl: false,
        },
      },
    ];

    const { ConnectionManager } = await import('../src/managers/connectionManager');
    const manager = new ConnectionManager(createTestContext());

    expect(manager.getConnections().map((connection) => connection.name)).toEqual(['Alpha', 'Analytics', 'Zulu']);
    expect(manager.getConnections()[2]?.activeSchemas).toEqual([{ catalog: 'sales', schema: 'analytics' }]);
    expect(showWarningMessage).toHaveBeenCalledWith(
      'DBeagle ignored 1 saved connection that use a legacy or unsupported format. Recreate them from the current connection form before release use.',
    );

    const savedConnection = await manager.saveConnection({
      name: 'Beta',
      driver: 'trino',
      settings: {
        host: 'beta.example.com',
        port: 8080,
        ssl: true,
      },
      password: 'top-secret',
    });

    expect(updateConfiguration).toHaveBeenCalledTimes(1);
    expect(storeSecret).toHaveBeenCalledWith(
      `dbeagle.connection.password.${savedConnection.id}`,
      'top-secret',
    );
    expect(manager.getConnections().map((connection) => connection.name)).toEqual(['Alpha', 'Analytics', 'Beta', 'Zulu']);
  });

  it('updates the active schema scope for an existing connection', async () => {
    storedConnections.value = [
      {
        id: 'a',
        name: 'Alpha',
        driver: 'trino',
        settings: {
          host: 'alpha.example.com',
          port: 8080,
          ssl: false,
        },
      },
    ];

    const { ConnectionManager } = await import('../src/managers/connectionManager');
    const manager = new ConnectionManager(createTestContext());

    await manager.updateConnectionSchemaScope('a', [
      { catalog: 'sales', schema: 'analytics' },
      { catalog: 'sales', schema: 'analytics' },
      { catalog: 'sales', schema: 'reporting' },
    ]);

    expect(manager.getConnection('a')?.activeSchemas).toEqual([
      { catalog: 'sales', schema: 'analytics' },
      { catalog: 'sales', schema: 'reporting' },
    ]);
  });

  it('preserves SQL Server-specific connection settings when loading and saving', async () => {
    storedConnections.value = [
      {
        id: 'mssql-1',
        name: 'Warehouse SQL Server',
        driver: 'mssql',
        settings: {
          host: 'sql.example.com',
          port: 1433,
          database: 'warehouse',
          schema: 'analytics',
          ssl: true,
          trustServerCertificate: true,
          maxPoolSize: 12,
        },
      },
    ];

    const { ConnectionManager } = await import('../src/managers/connectionManager');
    const manager = new ConnectionManager(createTestContext());

    expect(manager.getConnection('mssql-1')).toMatchObject({
      settings: {
        trustServerCertificate: true,
        maxPoolSize: 12,
      },
    });

    await manager.saveConnection({
      name: 'Replica SQL Server',
      driver: 'mssql',
      settings: {
        host: 'replica.example.com',
        port: 1433,
        database: 'warehouse',
        schema: 'analytics',
        ssl: true,
        trustServerCertificate: true,
        maxPoolSize: 4,
      },
      password: undefined,
    });

    expect(manager.getConnections().find((connection) => connection.name === 'Replica SQL Server')).toMatchObject({
      settings: {
        trustServerCertificate: true,
        maxPoolSize: 4,
      },
    });
  });

  it('preserves Vertica-specific connection settings when loading and saving', async () => {
    storedConnections.value = [
      {
        id: 'vertica-1',
        name: 'Warehouse Vertica',
        driver: 'vertica',
        settings: {
          host: 'vertica.example.com',
          port: 5433,
          database: 'warehouse',
          schema: 'analytics',
          ssl: true,
          verifyServerCertificate: false,
          maxPoolSize: 9,
        },
      },
    ];

    const { ConnectionManager } = await import('../src/managers/connectionManager');
    const manager = new ConnectionManager(createTestContext());

    expect(manager.getConnection('vertica-1')).toMatchObject({
      settings: {
        verifyServerCertificate: false,
        maxPoolSize: 9,
      },
    });

    await manager.saveConnection({
      name: 'Replica Vertica',
      driver: 'vertica',
      settings: {
        host: 'replica.example.com',
        port: 5433,
        database: 'warehouse',
        schema: 'analytics',
        ssl: true,
        verifyServerCertificate: false,
        maxPoolSize: 4,
      },
      password: undefined,
    });

    expect(manager.getConnections().find((connection) => connection.name === 'Replica Vertica')).toMatchObject({
      settings: {
        verifyServerCertificate: false,
        maxPoolSize: 4,
      },
    });
  });
});
