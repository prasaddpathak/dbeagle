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
    config: {
      ...config,
      timeoutSeconds: config.timeoutSeconds ?? 300,
    },
    connectedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

describe('DriverManager', () => {
  const getPassword = vi.fn();
  const connect = vi.fn();
  const disconnect = vi.fn();
  const testConnection = vi.fn();
  const execute = vi.fn();
  const stream = vi.fn();

  beforeEach(() => {
    getPassword.mockReset();
    connect.mockReset();
    disconnect.mockReset();
    testConnection.mockReset();
    execute.mockReset();
    stream.mockReset();

    testConnection.mockResolvedValue({ ok: true });
    execute.mockResolvedValue({
      columns: [],
      rows: [],
      rowCount: 0,
      truncated: false,
    });
    stream.mockImplementation(async function* () {
      yield {
        columns: [],
        rows: [],
        pageNumber: 0,
        isLast: true,
      };
    });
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
      testConnection: async (connection) => testConnection(connection),
      execute: async (connection, request) => execute(connection, request),
      stream: async function* (connection, request) {
        yield* stream(connection, request);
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

  it('applies the configured default timeout when testing a connection without one', async () => {
    const storedConnection = createStoredConnection();
    const manager = createManager(createDriver());

    await manager.testConnection({
      ...storedConnection,
      password: 'secret',
      timeoutSeconds: undefined,
    });

    expect(testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'stored-1',
        timeoutSeconds: 300,
      }),
    );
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

  it('reconnects and retries bounded work after a transient failure', async () => {
    const storedConnection = createStoredConnection();
    const resolvedConfig = { ...storedConnection, password: 'secret' };
    const firstRuntimeConnection = createRuntimeConnection(resolvedConfig, {
      connectedAt: new Date(0).toISOString(),
    });
    const secondRuntimeConnection = createRuntimeConnection(resolvedConfig, {
      connectedAt: new Date(1).toISOString(),
    });
    const retryableError = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const expectedResult = {
      columns: [{ name: 'value' }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
    };

    getPassword.mockResolvedValue('secret');
    connect.mockResolvedValueOnce(firstRuntimeConnection).mockResolvedValueOnce(secondRuntimeConnection);
    execute.mockRejectedValueOnce(retryableError).mockResolvedValueOnce(expectedResult);
    const manager = createManager(createDriver());

    const result = await manager.execute(storedConnection, {
      kind: 'bounded',
      sql: 'SELECT 1',
      rowLimit: 1,
      purpose: 'preview',
    });

    expect(result).toEqual(expectedResult);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(disconnect).toHaveBeenCalledWith(firstRuntimeConnection);
  });

  it('retries a stream once when the transient failure happens before the first page', async () => {
    const storedConnection = createStoredConnection();
    const resolvedConfig = { ...storedConnection, password: 'secret' };
    const firstRuntimeConnection = createRuntimeConnection(resolvedConfig, {
      connectedAt: new Date(0).toISOString(),
    });
    const secondRuntimeConnection = createRuntimeConnection(resolvedConfig, {
      connectedAt: new Date(1).toISOString(),
    });
    const retryableError = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const expectedPage = {
      columns: [{ name: 'value' }],
      rows: [[1]],
      pageNumber: 0,
      isLast: true,
    };

    getPassword.mockResolvedValue('secret');
    connect.mockResolvedValueOnce(firstRuntimeConnection).mockResolvedValueOnce(secondRuntimeConnection);
    stream
      .mockImplementationOnce(async function* () {
        yield* [];
        throw retryableError;
      })
      .mockImplementationOnce(async function* () {
        yield expectedPage;
      });
    const manager = createManager(createDriver());

    const pages = [];
    for await (const page of manager.stream(storedConnection, {
      kind: 'stream',
      sql: 'SELECT 1',
      pageSize: 1,
    })) {
      pages.push(page);
    }

    expect(pages).toEqual([expectedPage]);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(disconnect).toHaveBeenCalledWith(firstRuntimeConnection);
  });

  it('does not restart a stream after it has already yielded rows', async () => {
    const storedConnection = createStoredConnection();
    const resolvedConfig = { ...storedConnection, password: 'secret' };
    const runtimeConnection = createRuntimeConnection(resolvedConfig);
    const retryableError = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const firstPage = {
      columns: [{ name: 'value' }],
      rows: [[1]],
      pageNumber: 0,
      isLast: false,
    };

    getPassword.mockResolvedValue('secret');
    connect.mockResolvedValue(runtimeConnection);
    stream.mockImplementationOnce(async function* () {
      yield firstPage;
      throw retryableError;
    });
    const manager = createManager(createDriver());

    await expect(async () => {
      const pages = [];
      for await (const page of manager.stream(storedConnection, {
        kind: 'stream',
        sql: 'SELECT 1',
        pageSize: 1,
      })) {
        pages.push(page);
      }
    }).rejects.toThrow('socket hang up');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();
  });
});
