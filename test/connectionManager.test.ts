import type { ExtensionContext } from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const storedConnections = { value: [] as unknown[] };
const storeSecret = vi.fn();
const deleteSecret = vi.fn();
const getSecret = vi.fn();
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
    updateConfiguration.mockClear();
  });

  it('sanitizes, sorts, and persists connections with secrets', async () => {
    storedConnections.value = [
      {
        id: 'invalid',
        name: 'Broken',
        driver: 'postgres',
        host: 'db.example.com',
        port: 5432,
        ssl: true,
      },
      {
        id: 'b',
        name: 'Zulu',
        driver: 'trino',
        host: 'zulu.example.com',
        port: 8443,
        activeSchemas: [
          { catalog: 'sales', schema: 'analytics' },
          { catalog: 'sales', schema: 'analytics' },
          { catalog: '', schema: 'broken' },
        ],
        ssl: true,
      },
      {
        id: 'a',
        name: 'Alpha',
        driver: 'trino',
        host: 'alpha.example.com',
        port: 8080,
        ssl: false,
      },
    ];

    const { ConnectionManager } = await import('../src/managers/connectionManager');
    const manager = new ConnectionManager(createTestContext());

    expect(manager.getConnections().map((connection) => connection.name)).toEqual(['Alpha', 'Zulu']);
    expect(manager.getConnections()[1]?.activeSchemas).toEqual([{ catalog: 'sales', schema: 'analytics' }]);

    const savedConnection = await manager.saveConnection({
      name: 'Beta',
      driver: 'trino',
      host: 'beta.example.com',
      port: 8080,
      password: 'top-secret',
      ssl: true,
    });

    expect(updateConfiguration).toHaveBeenCalledTimes(1);
    expect(storeSecret).toHaveBeenCalledWith(
      `dbeagle.connection.password.${savedConnection.id}`,
      'top-secret',
    );
    expect(manager.getConnections().map((connection) => connection.name)).toEqual(['Alpha', 'Beta', 'Zulu']);
  });

  it('updates the active schema scope for an existing connection', async () => {
    storedConnections.value = [
      {
        id: 'a',
        name: 'Alpha',
        driver: 'trino',
        host: 'alpha.example.com',
        port: 8080,
        ssl: false,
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
});
