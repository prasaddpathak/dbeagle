import { getConfiguration } from '../config';
import type { DriverRegistry } from '../drivers/registry';
import type {
  BoundedQueryRequest,
  ConnectionConfig,
  DatabaseConnection,
  DatabaseDriver,
  DriverId,
  StreamQueryRequest,
} from '../drivers/interfaces';
import { getDriverDisplayName } from '../drivers/interfaces';
import { ConnectionManager } from './connectionManager';
import type { StoredConnectionConfig } from '../types/connections';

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

function getConnectionSignature(connection: ConnectionConfig): string {
  return JSON.stringify({
    ...connection,
    headers: normalizeRecord(connection.headers),
    properties: normalizeRecord(connection.properties),
  });
}

export class DriverManager {
  private readonly runtimeConnections = new Map<string, DatabaseConnection>();

  constructor(
    private readonly connectionManager: ConnectionManager,
    private readonly registry: DriverRegistry,
  ) {}

  getDriver(connection: Pick<StoredConnectionConfig, 'driver'>): DatabaseDriver | undefined {
    return this.registry.get(connection.driver);
  }

  hasDriver(driverId: DriverId): boolean {
    return this.registry.has(driverId);
  }

  getDriverDisplayName(driverId: DriverId): string {
    return getDriverDisplayName(driverId);
  }

  async resolveConnectionConfig(connection: StoredConnectionConfig): Promise<ConnectionConfig> {
    return {
      ...connection,
      password: await this.connectionManager.getPassword(connection.id),
    };
  }

  async connect(connection: StoredConnectionConfig): Promise<DatabaseConnection> {
    const driver = this.getDriver(connection);
    if (!driver) {
      throw new Error(`No driver is registered for ${this.getDriverDisplayName(connection.driver)}.`);
    }

    const resolvedConfig = await this.resolveConnectionConfig(connection);
    const existingRuntimeConnection = this.runtimeConnections.get(connection.id);
    if (existingRuntimeConnection && getConnectionSignature(existingRuntimeConnection.config) === getConnectionSignature(resolvedConfig)) {
      return existingRuntimeConnection;
    }

    if (existingRuntimeConnection) {
      await driver.disconnect(existingRuntimeConnection);
    }

    const runtimeConnection = await driver.connect(resolvedConfig);
    this.runtimeConnections.set(connection.id, runtimeConnection);
    return runtimeConnection;
  }

  async ensureConnected(connection: StoredConnectionConfig): Promise<DatabaseConnection> {
    return this.connect(connection);
  }

  async disconnect(connection: Pick<StoredConnectionConfig, 'id' | 'driver'>): Promise<void> {
    const runtimeConnection = this.runtimeConnections.get(connection.id);
    if (!runtimeConnection) {
      return;
    }

    const driver = this.getDriver(connection);
    if (driver) {
      await driver.disconnect(runtimeConnection);
    }

    this.runtimeConnections.delete(connection.id);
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
}
