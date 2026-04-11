import type { Disposable } from 'vscode';

import { getConfiguration } from '../config';
import { getDriverDisplayName } from '../drivers/descriptors';
import type { DriverRegistry } from '../drivers/registry';
import type {
  BoundedQueryRequest,
  CatalogInfo,
  ColumnInfo,
  ConnectionConfig,
  DatabaseConnection,
  DatabaseDriver,
  DriverHealthStatus,
  DriverId,
  QueryResult,
  QueryResultPage,
  SchemaInfo,
  StreamQueryRequest,
  TableReference,
  TableInfo,
} from '../drivers/interfaces';
import { normalizeConnectionSchemaSelections } from '../metadata/schemaScope';
import { ConnectionManager } from './connectionManager';
import type { StoredConnectionConfig } from '../types/connections';
import { getConnectionTimeoutSeconds, isTrinoConnectionConfig } from '../types/connections';

const DISCONNECT_TIMEOUT_MS = 5000;

function normalizeRecord(value: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!value) {
    return undefined;
  }

  return Object.keys(value)
    .sort()
    .reduce<Record<string, string>>((normalized, key) => {
      normalized[key] = value[key];
      return normalized;
    }, {});
}

function normalizeConnectionSignatureConfig(connection: ConnectionConfig): unknown {
  if (!isTrinoConnectionConfig(connection)) {
    const settingsRecord = connection.settings as unknown as Readonly<Record<string, unknown>>;
    return {
      ...connection,
      settings: Object.keys(settingsRecord)
        .sort()
        .reduce<Record<string, unknown>>((normalized, key) => {
          normalized[key] = settingsRecord[key];
          return normalized;
        }, {}),
    };
  }

  return {
    id: connection.id,
    name: connection.name,
    driver: connection.driver,
    activeSchemas: normalizeConnectionSchemaSelections(connection.activeSchemas),
    password: connection.password,
    settings: {
      ...connection.settings,
      headers: normalizeRecord(connection.settings.headers),
      properties: normalizeRecord(connection.settings.properties),
    },
  };
}

function getConnectionSignature(connection: ConnectionConfig): string {
  return JSON.stringify(normalizeConnectionSignatureConfig(connection));
}

export class DriverManager implements Disposable {
  private readonly runtimeConnections = new Map<string, DatabaseConnection>();

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly registry: DriverRegistry,
  ) {}

  private getDriverById(driverId: DriverId): DatabaseDriver | undefined {
    return this.registry.get(driverId);
  }

  getDriver(connection: Pick<StoredConnectionConfig, 'driver'>): DatabaseDriver | undefined {
    return this.getDriverById(connection.driver);
  }

  private requireDriverById(driverId: DriverId): DatabaseDriver {
    const driver = this.getDriverById(driverId);
    if (!driver) {
      throw new Error(`No driver is registered for ${this.getDriverDisplayName(driverId)}.`);
    }

    return driver;
  }

  private requireDriver(connection: Pick<StoredConnectionConfig, 'driver'>): DatabaseDriver {
    return this.requireDriverById(connection.driver);
  }

  private requireRuntimeDriver(connection: DatabaseConnection): DatabaseDriver {
    return this.requireDriverById(connection.driver);
  }

  hasDriver(driverId: DriverId): boolean {
    return this.registry.has(driverId);
  }

  getDriverDisplayName(driverId: DriverId): string {
    return getDriverDisplayName(driverId);
  }

  private withResolvedTimeout(connection: ConnectionConfig): ConnectionConfig {
    if (getConnectionTimeoutSeconds(connection) !== undefined) {
      return connection;
    }

    const configuration = getConfiguration();
    switch (connection.driver) {
      case 'trino':
      case 'postgres':
      case 'mysql':
      case 'mssql':
      case 'vertica':
        return {
          ...connection,
          settings: {
            ...connection.settings,
            timeoutSeconds: configuration.queryTimeoutSeconds,
          },
        };
      default:
        return connection;
    }
  }

  async resolveConnectionConfig(connection: StoredConnectionConfig): Promise<ConnectionConfig> {
    const password = await this.connectionManager.getPassword(connection.id);
    if (connection.driver === 'trino') {
      return this.withResolvedTimeout({
        ...connection,
        password,
        settings: {
          ...connection.settings,
          headers: await this.connectionManager.getTrinoHeaders(connection.id),
        },
      });
    }

    return this.withResolvedTimeout({
      ...connection,
      password,
    });
  }

  async testConnection(connection: ConnectionConfig): Promise<DriverHealthStatus> {
    return this.requireDriver(connection).testConnection(this.withResolvedTimeout(connection));
  }

  async connect(connection: StoredConnectionConfig): Promise<DatabaseConnection> {
    const driver = this.requireDriver(connection);

    const resolvedConfig = await this.resolveConnectionConfig(connection);
    const existingRuntimeConnection = this.runtimeConnections.get(connection.id);
    if (
      existingRuntimeConnection &&
      getConnectionSignature(existingRuntimeConnection.config) === getConnectionSignature(resolvedConfig)
    ) {
      return existingRuntimeConnection;
    }

    if (existingRuntimeConnection) {
      await this.requireRuntimeDriver(existingRuntimeConnection).disconnect(existingRuntimeConnection);
      this.runtimeConnections.delete(connection.id);
    }

    const runtimeConnection = await driver.connect(resolvedConfig);
    this.runtimeConnections.set(connection.id, runtimeConnection);
    return runtimeConnection;
  }

  async ensureConnected(connection: StoredConnectionConfig): Promise<DatabaseConnection> {
    return this.connect(connection);
  }

  async execute(connection: StoredConnectionConfig, request: BoundedQueryRequest): Promise<QueryResult> {
    const driver = this.requireDriver(connection);
    const runtimeConnection = await this.ensureConnected(connection);
    return driver.execute(runtimeConnection, request);
  }

  async *stream(
    connection: StoredConnectionConfig,
    request: StreamQueryRequest,
  ): AsyncIterable<QueryResultPage> {
    const driver = this.requireDriver(connection);
    const runtimeConnection = await this.ensureConnected(connection);
    yield* driver.stream(runtimeConnection, request);
  }

  async disconnect(connection: Pick<StoredConnectionConfig, 'id' | 'driver'>): Promise<void> {
    const runtimeConnection = this.runtimeConnections.get(connection.id);
    if (!runtimeConnection) {
      return;
    }

    await this.requireRuntimeDriver(runtimeConnection).disconnect(runtimeConnection);

    this.runtimeConnections.delete(connection.id);
  }

  async cancel(connection: Pick<StoredConnectionConfig, 'id' | 'driver'>, queryId: string): Promise<void> {
    const runtimeConnection = this.runtimeConnections.get(connection.id);
    if (!runtimeConnection) {
      throw new Error(`No active runtime exists for connection ${connection.id}.`);
    }

    await this.requireRuntimeDriver(runtimeConnection).cancel(runtimeConnection, queryId);
  }

  async getCatalogs(connection: StoredConnectionConfig): Promise<readonly CatalogInfo[]> {
    const driver = this.requireDriver(connection);
    const runtimeConnection = await this.ensureConnected(connection);
    return driver.getCatalogs(runtimeConnection);
  }

  async getSchemas(connection: StoredConnectionConfig, catalog: string): Promise<readonly SchemaInfo[]> {
    const driver = this.requireDriver(connection);
    const runtimeConnection = await this.ensureConnected(connection);
    return driver.getSchemas(runtimeConnection, catalog);
  }

  async getTables(
    connection: StoredConnectionConfig,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]> {
    const driver = this.requireDriver(connection);
    const runtimeConnection = await this.ensureConnected(connection);
    return driver.getTables(runtimeConnection, catalog, schema);
  }

  async getSchemaColumns(
    connection: StoredConnectionConfig,
    catalog: string,
    schema: string,
  ): Promise<readonly ColumnInfo[]> {
    const driver = this.requireDriver(connection);
    const runtimeConnection = await this.ensureConnected(connection);
    return driver.getSchemaColumns(runtimeConnection, catalog, schema);
  }

  async getColumns(
    connection: StoredConnectionConfig,
    catalog: string,
    schema: string,
    table: string,
  ): Promise<readonly ColumnInfo[]> {
    const driver = this.requireDriver(connection);
    const runtimeConnection = await this.ensureConnected(connection);
    return driver.getColumns(runtimeConnection, catalog, schema, table);
  }

  buildTablePreviewSql(
    connection: Pick<StoredConnectionConfig, 'driver'>,
    table: TableReference,
    rowLimit: number,
  ): string {
    return this.requireDriver(connection).buildTablePreviewSql(table, Math.max(1, Math.trunc(rowLimit)));
  }

  createBoundedQueryRequest(
    sql: string,
    options: {
      readonly rowLimit: number;
      readonly purpose: BoundedQueryRequest['purpose'];
      readonly timeoutSeconds?: number;
    },
  ): BoundedQueryRequest {
    return {
      kind: 'bounded',
      sql,
      rowLimit: Math.max(1, Math.trunc(options.rowLimit)),
      purpose: options.purpose,
      timeoutSeconds: options.timeoutSeconds,
    };
  }

  createStreamQueryRequest(
    sql: string,
    options: {
      readonly pageSize?: number;
      readonly timeoutSeconds?: number;
      readonly abortSignal?: AbortSignal;
    } = {},
  ): StreamQueryRequest {
    const configuration = getConfiguration();

    return {
      kind: 'stream',
      sql,
      pageSize: Math.max(1, Math.trunc(options.pageSize ?? configuration.resultGridPageSize)),
      timeoutSeconds: options.timeoutSeconds ?? configuration.queryTimeoutSeconds,
      abortSignal: options.abortSignal,
    };
  }

  dispose(): void {
    void this.disposeAsync();
  }

  async disposeAsync(): Promise<void> {
    const activeConnections = [...this.runtimeConnections.values()];
    this.runtimeConnections.clear();

    await Promise.allSettled(
      activeConnections.map(async (connection) => {
        const driver = this.requireRuntimeDriver(connection);
        await Promise.race([
          driver.disconnect(connection),
          new Promise<never>((_, reject) => {
            setTimeout(() => {
              reject(
                new Error(
                  `Timed out disconnecting ${driver.displayName} connection ${connection.id} after ${DISCONNECT_TIMEOUT_MS}ms.`,
                ),
              );
            }, DISCONNECT_TIMEOUT_MS);
          }),
        ]).catch((error) => {
          console.warn('DBeagle failed to fully disconnect a runtime connection during disposal.', error);
        });
      }),
    );
  }
}
