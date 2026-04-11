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
    settings: {
      host: 'localhost',
      port: 8080,
      ssl: false,
    },
    ...overrides,
  };
}

function createRuntimeConnection(
  config: import('../src/drivers/interfaces').ConnectionConfig,
  overrides: Partial<DatabaseConnection> = {},
): DatabaseConnection {
  const normalizedConfig =
    config.driver === 'trino'
      ? {
          ...config,
          settings: {
            ...config.settings,
            timeoutSeconds: config.settings.timeoutSeconds ?? 300,
          },
        }
      : config;

  return {
    id: config.id,
    driver: config.driver,
    config: normalizedConfig,
    connectedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

describe('DriverManager', () => {
  const getPassword = vi.fn();
  const getTrinoHeaders = vi.fn();
  const connect = vi.fn();
  const disconnect = vi.fn();
  const testConnection = vi.fn();
  const execute = vi.fn();
  const stream = vi.fn();
  const cancel = vi.fn();
  const getCatalogs = vi.fn();
  const getSchemas = vi.fn();
  const getTables = vi.fn();
  const getSchemaColumns = vi.fn();
  const getColumns = vi.fn();

  beforeEach(() => {
    getPassword.mockReset();
    getTrinoHeaders.mockReset();
    connect.mockReset();
    disconnect.mockReset();
    testConnection.mockReset();
    execute.mockReset();
    stream.mockReset();
    cancel.mockReset();
    getCatalogs.mockReset();
    getSchemas.mockReset();
    getTables.mockReset();
    getSchemaColumns.mockReset();
    getColumns.mockReset();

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
    cancel.mockResolvedValue(undefined);
    getCatalogs.mockResolvedValue([]);
    getSchemas.mockResolvedValue([]);
    getTables.mockResolvedValue([]);
    getSchemaColumns.mockResolvedValue([]);
    getColumns.mockResolvedValue([]);
    getTrinoHeaders.mockResolvedValue(undefined);
  });

  function createManager(drivers: DatabaseDriver | readonly DatabaseDriver[]): DriverManager {
    const connectionManager = {
      getPassword,
      getTrinoHeaders,
    } as unknown as import('../src/managers/connectionManager').ConnectionManager;

    return new DriverManager(
      connectionManager,
      new DriverRegistry(Array.isArray(drivers) ? drivers : [drivers]),
    );
  }

  function createDriver(overrides: Partial<DatabaseDriver> = {}): DatabaseDriver {
    return {
      id: 'trino',
      displayName: 'Trino',
      features: {
        supportsCancellation: true,
      },
      buildLimitedSql: (sql, rowLimit) => `SELECT * FROM (${sql}) AS limited LIMIT ${rowLimit}`,
      buildTablePreviewSql: ({ catalog, schema, table }, rowLimit) =>
        `SELECT * FROM "${catalog}"."${schema}"."${table}" LIMIT ${rowLimit}`,
      connect,
      disconnect,
      testConnection: async (connection) => testConnection(connection),
      execute: async (connection, request) => execute(connection, request),
      stream: async function* (connection, request) {
        yield* stream(connection, request);
      },
      cancel: async (connection, queryId) => cancel(connection, queryId),
      getCatalogs: async (connection) => getCatalogs(connection),
      getSchemas: async (connection, catalog) => getSchemas(connection, catalog),
      getTables: async (connection, catalog, schema) => getTables(connection, catalog, schema),
      getSchemaColumns: async (connection, catalog, schema) => getSchemaColumns(connection, catalog, schema),
      getColumns: async (connection, catalog, schema, table) => getColumns(connection, catalog, schema, table),
      ...overrides,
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
      settings: {
        ...storedConnection.settings,
        timeoutSeconds: undefined,
      },
    });

    expect(testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'stored-1',
        settings: expect.objectContaining({
          timeoutSeconds: 300,
        }),
      }),
    );
  });

  it('hydrates Trino headers from SecretStorage-backed connection state', async () => {
    const storedConnection = createStoredConnection();
    const manager = createManager(createDriver());

    getPassword.mockResolvedValue('secret');
    getTrinoHeaders.mockResolvedValue({ Authorization: 'Bearer token' });

    await manager.resolveConnectionConfig(storedConnection);

    expect(getTrinoHeaders).toHaveBeenCalledWith('stored-1');
  });

  it('applies the configured default timeout to non-Trino connections too', async () => {
    const manager = createManager({
      ...createDriver(),
      id: 'postgres',
      displayName: 'PostgreSQL',
    });

    await manager.testConnection({
      id: 'stored-pg',
      name: 'Warehouse PG',
      driver: 'postgres',
      password: 'secret',
      settings: {
        host: 'localhost',
        port: 5432,
        ssl: true,
        timeoutSeconds: undefined,
      },
    });

    expect(testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'stored-pg',
        settings: expect.objectContaining({
          timeoutSeconds: 300,
        }),
      }),
    );
  });

  it('disconnects and reconnects when the resolved config changes', async () => {
    const initialStoredConnection = createStoredConnection();
    const updatedStoredConnection = createStoredConnection({
      settings: {
        host: 'remote.example.com',
        port: 8080,
        ssl: false,
      },
    });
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

  it('disconnects all live runtimes during async disposal', async () => {
    const storedConnection = createStoredConnection();
    const runtimeConnection = createRuntimeConnection({ ...storedConnection, password: 'secret' });

    getPassword.mockResolvedValue('secret');
    connect.mockResolvedValue(runtimeConnection);

    const manager = createManager(createDriver());
    await manager.connect(storedConnection);

    await manager.disposeAsync();

    expect(disconnect).toHaveBeenCalledWith(runtimeConnection);
  });

  it('times out slow disconnects during async disposal', async () => {
    vi.useFakeTimers();
    const storedConnection = createStoredConnection();
    const runtimeConnection = createRuntimeConnection({ ...storedConnection, password: 'secret' });

    getPassword.mockResolvedValue('secret');
    connect.mockResolvedValue(runtimeConnection);
    disconnect.mockImplementation(() => new Promise(() => undefined));

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const manager = createManager(createDriver());

    await manager.connect(storedConnection);
    const disposal = manager.disposeAsync();
    await vi.advanceTimersByTimeAsync(5000);
    await disposal;

    expect(warnSpy).toHaveBeenCalledWith(
      'DBeagle failed to fully disconnect a runtime connection during disposal.',
      expect.any(Error),
    );

    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  it('disconnects an existing runtime with its original driver when the saved driver changes', async () => {
    const initialStoredConnection = createStoredConnection();
    const updatedStoredConnection = createStoredConnection({
      driver: 'mysql',
      settings: {
        host: 'mysql.example.com',
        port: 3306,
        ssl: false,
      },
    });
    const initialConfig = { ...initialStoredConnection, password: 'secret' };
    const updatedConfig = { ...updatedStoredConnection, password: 'secret' };
    const initialRuntimeConnection = createRuntimeConnection(initialConfig);
    const updatedRuntimeConnection = createRuntimeConnection(updatedConfig);
    const mysqlConnect = vi.fn().mockResolvedValue(updatedRuntimeConnection);
    const mysqlDisconnect = vi.fn();

    getPassword.mockResolvedValue('secret');
    connect.mockResolvedValueOnce(initialRuntimeConnection);

    const manager = createManager([
      createDriver(),
      createDriver({
        id: 'mysql',
        displayName: 'MySQL',
        connect: async (connection) => mysqlConnect(connection),
        disconnect: async (connection) => mysqlDisconnect(connection),
      }),
    ]);

    await manager.connect(initialStoredConnection);
    await manager.connect(updatedStoredConnection);

    expect(disconnect).toHaveBeenCalledWith(initialRuntimeConnection);
    expect(mysqlDisconnect).not.toHaveBeenCalled();
    expect(mysqlConnect).toHaveBeenCalledWith(
      expect.objectContaining({
        driver: 'mysql',
      }),
    );
  });

  it('surfaces bounded work failures without retrying', async () => {
    const storedConnection = createStoredConnection();
    const resolvedConfig = { ...storedConnection, password: 'secret' };
    const runtimeConnection = createRuntimeConnection(resolvedConfig);
    const connectionError = new Error('socket hang up');

    getPassword.mockResolvedValue('secret');
    connect.mockResolvedValue(runtimeConnection);
    execute.mockRejectedValueOnce(connectionError);
    const manager = createManager(createDriver());

    await expect(
      manager.execute(storedConnection, {
        kind: 'bounded',
        sql: 'SELECT 1',
        rowLimit: 1,
        purpose: 'preview',
      }),
    ).rejects.toThrow('socket hang up');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('surfaces stream failures without retrying', async () => {
    const storedConnection = createStoredConnection();
    const resolvedConfig = { ...storedConnection, password: 'secret' };
    const runtimeConnection = createRuntimeConnection(resolvedConfig);
    const connectionError = new Error('socket hang up');

    getPassword.mockResolvedValue('secret');
    connect.mockResolvedValue(runtimeConnection);
    stream.mockImplementationOnce(async function* () {
      yield* [];
      throw connectionError;
    });
    const manager = createManager(createDriver());

    await expect(async () => {
      for await (const page of manager.stream(storedConnection, {
        kind: 'stream',
        sql: 'SELECT 1',
        pageSize: 1,
      })) {
        void page;
      }
    }).rejects.toThrow('socket hang up');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();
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

  it('reuses one runtime connection for metadata delegation and cancellation', async () => {
    const storedConnection = createStoredConnection();
    const resolvedConfig = { ...storedConnection, password: 'secret' };
    const runtimeConnection = createRuntimeConnection(resolvedConfig);

    getPassword.mockResolvedValue('secret');
    connect.mockResolvedValue(runtimeConnection);
    getCatalogs.mockResolvedValue([{ name: 'sales' }]);
    getSchemas.mockResolvedValue([{ catalog: 'sales', name: 'analytics' }]);
    getTables.mockResolvedValue([{ catalog: 'sales', schema: 'analytics', name: 'orders', type: 'table' }]);
    getSchemaColumns.mockResolvedValue([
      { catalog: 'sales', schema: 'analytics', table: 'orders', name: 'order_id', type: 'bigint' },
    ]);
    getColumns.mockResolvedValue([
      { catalog: 'sales', schema: 'analytics', table: 'orders', name: 'order_id', type: 'bigint' },
    ]);
    const manager = createManager(createDriver());

    await expect(manager.getCatalogs(storedConnection)).resolves.toEqual([{ name: 'sales' }]);
    await expect(manager.getSchemas(storedConnection, 'sales')).resolves.toEqual([
      { catalog: 'sales', name: 'analytics' },
    ]);
    await expect(manager.getTables(storedConnection, 'sales', 'analytics')).resolves.toEqual([
      { catalog: 'sales', schema: 'analytics', name: 'orders', type: 'table' },
    ]);
    await expect(manager.getSchemaColumns(storedConnection, 'sales', 'analytics')).resolves.toEqual([
      { catalog: 'sales', schema: 'analytics', table: 'orders', name: 'order_id', type: 'bigint' },
    ]);
    await expect(manager.getColumns(storedConnection, 'sales', 'analytics', 'orders')).resolves.toEqual([
      { catalog: 'sales', schema: 'analytics', table: 'orders', name: 'order_id', type: 'bigint' },
    ]);

    await manager.cancel(storedConnection, 'query-1');
    await manager.disconnect(storedConnection);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(getCatalogs).toHaveBeenCalledWith(runtimeConnection);
    expect(getSchemas).toHaveBeenCalledWith(runtimeConnection, 'sales');
    expect(getTables).toHaveBeenCalledWith(runtimeConnection, 'sales', 'analytics');
    expect(getSchemaColumns).toHaveBeenCalledWith(runtimeConnection, 'sales', 'analytics');
    expect(getColumns).toHaveBeenCalledWith(runtimeConnection, 'sales', 'analytics', 'orders');
    expect(cancel).toHaveBeenCalledWith(runtimeConnection, 'query-1');
    expect(disconnect).toHaveBeenCalledWith(runtimeConnection);
  });

  it('normalizes bounded and streaming request helpers', () => {
    const manager = createManager(createDriver());

    expect(
      manager.createBoundedQueryRequest('SELECT 1', {
        rowLimit: 0,
        purpose: 'preview',
      }),
    ).toEqual({
      kind: 'bounded',
      sql: 'SELECT 1',
      rowLimit: 1,
      purpose: 'preview',
      timeoutSeconds: undefined,
    });

    expect(
      manager.createStreamQueryRequest('SELECT 2', {
        pageSize: 0,
      }),
    ).toEqual({
      kind: 'stream',
      sql: 'SELECT 2',
      pageSize: 1,
      timeoutSeconds: 300,
      abortSignal: undefined,
    });
  });

  it('delegates preview SQL generation to the driver', () => {
    const manager = createManager(createDriver());

    expect(
      manager.buildTablePreviewSql(
        {
          driver: 'trino',
        },
        {
          catalog: 'sales',
          schema: 'analytics',
          table: 'orders',
        },
        0,
      ),
    ).toBe('SELECT * FROM "sales"."analytics"."orders" LIMIT 1');
  });
});
