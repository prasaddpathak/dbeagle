import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn((_key: string, defaultValue: unknown) => defaultValue),
    })),
  },
}));

import { DriverRegistry } from '../src/drivers/registry';
import { DriverManager } from '../src/managers/driverManager';
import type { DatabaseConnection, DatabaseDriver } from '../src/drivers/interfaces';

function createStoredConnection(overrides: Partial<import('../src/types/connections').StoredConnectionConfig> = {}) {
  return {
    id: 'stored-1',
    name: 'Warehouse',
    driver: 'trino' as const,
    host: 'localhost',
    port: 8080,
    ssl: false,
    ...overrides,
  };
}

function createRuntimeConnection(
  config: import('../src/drivers/interfaces').ConnectionConfig,
  overrides: Partial<DatabaseConnection> = {},
): DatabaseConnection {
  return {
    id: config.id,
    driver: config.driver,
    config,
    connectedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

describe('DriverManager', () => {
  const getPassword = vi.fn();
  const connect = vi.fn();
  const disconnect = vi.fn();

  beforeEach(() => {
    getPassword.mockReset();
    connect.mockReset();
    disconnect.mockReset();
  });

  function createManager(driver: DatabaseDriver): DriverManager {
    const connectionManager = {
      getPassword,
    } as unknown as import('../src/managers/connectionManager').ConnectionManager;

    return new DriverManager(connectionManager, new DriverRegistry([driver]));
  }

  function createDriver(): DatabaseDriver {
    return {
      id: 'trino',
      displayName: 'Trino',
      features: {
        supportsStreaming: true,
        supportsCancellation: true,
        supportsHealthChecks: true,
        supportsCustomHeaders: true,
        supportsSqlExecution: true,
        supportsSchemaIntrospection: true,
      },
      connect,
      disconnect,
      testConnection: async () => ({ ok: true }),
      execute: async () => ({
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
      }),
      stream: async function* () {
        yield {
          columns: [],
          rows: [],
          pageNumber: 0,
          isLast: true,
        };
      },
      cancel: async () => undefined,
      getCatalogs: async () => [],
      getSchemas: async () => [],
      getTables: async () => [],
      getColumns: async () => [],
    };
  }

  it('reuses a live runtime connection when the stored config has not changed', async () => {
    const storedConnection = createStoredConnection();
    const resolvedConfig = { ...storedConnection, password: 'secret' };
    const runtimeConnection = createRuntimeConnection(resolvedConfig);
    getPassword.mockResolvedValue('secret');
    connect.mockResolvedValue(runtimeConnection);
    const manager = createManager(createDriver());

    const first = await manager.connect(storedConnection);
    const second = await manager.connect(storedConnection);

    expect(first).toBe(runtimeConnection);
    expect(second).toBe(runtimeConnection);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('disconnects and reconnects when the resolved config changes', async () => {
    const initialStoredConnection = createStoredConnection();
    const updatedStoredConnection = createStoredConnection({ host: 'remote.example.com' });
    const initialConfig = { ...initialStoredConnection, password: 'secret' };
    const updatedConfig = { ...updatedStoredConnection, password: 'secret' };
    const initialRuntimeConnection = createRuntimeConnection(initialConfig, { connectedAt: new Date(0).toISOString() });
    const updatedRuntimeConnection = createRuntimeConnection(updatedConfig, { connectedAt: new Date(1).toISOString() });

    getPassword.mockResolvedValue('secret');
    connect.mockResolvedValueOnce(initialRuntimeConnection).mockResolvedValueOnce(updatedRuntimeConnection);
    const manager = createManager(createDriver());

    await manager.connect(initialStoredConnection);
    const reconnected = await manager.connect(updatedStoredConnection);

    expect(disconnect).toHaveBeenCalledWith(initialRuntimeConnection);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(reconnected).toBe(updatedRuntimeConnection);
  });
});
