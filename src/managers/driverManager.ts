import { getConfiguration } from '../config';
import type { DriverRegistry } from '../drivers/registry';
import type {
  BoundedQueryRequest,
  ConnectionConfig,
  DatabaseDriver,
  DriverId,
  StreamQueryRequest,
} from '../drivers/interfaces';
import { getDriverDisplayName } from '../drivers/interfaces';
import { ConnectionManager } from './connectionManager';
import type { StoredConnectionConfig } from '../types/connections';

export class DriverManager {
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
