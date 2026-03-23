import { getConfiguration } from '../config';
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
  TableInfo,
} from '../drivers/interfaces';
import { getDriverDisplayName } from '../drivers/interfaces';
import { normalizeConnectionSchemaSelections } from '../metadata/schemaScope';
import { ConnectionManager } from './connectionManager';
import type { StoredConnectionConfig } from '../types/connections';

const TRANSIENT_CONNECTION_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TRANSIENT_CONNECTION_ERROR_PATTERNS = [
  /\b(?:socket hang up|network error|network interruption)\b/i,
  /\b(?:connection (?:closed|lost|reset|refused|terminated))\b/i,
  /\b(?:ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b/i,
  /\bno active .+ runtime exists\b/i,
];

const NON_RETRYABLE_CONNECTION_ERROR_PATTERNS = [
  /\bcancelled\b/i,
  /\bexceeded the configured timeout\b/i,
];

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
  // Keep this list explicit so unrelated config growth does not churn connection reuse;
  // add new connection-shaping fields here when ConnectionConfig changes.
  return JSON.stringify({
    id: connection.id,
    name: connection.name,
    driver: connection.driver,
    host: connection.host,
    port: connection.port,
    catalog: connection.catalog,
    schema: connection.schema,
    activeSchemas: normalizeConnectionSchemaSelections(connection.activeSchemas),
    user: connection.user,
    password: connection.password,
    ssl: connection.ssl,
    timeoutSeconds: connection.timeoutSeconds,
    headers: normalizeRecord(connection.headers),
    properties: normalizeRecord(connection.properties),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getErrorChain(error: unknown): readonly unknown[] {
  const seen = new Set<unknown>();
  const chain: unknown[] = [];
  let current: unknown = error;

  while (current !== undefined && !seen.has(current)) {
    chain.push(current);
    seen.add(current);

    if (!isRecord(current) || !('cause' in current)) {
      break;
    }

    current = current.cause;
  }

  return chain;
}

function getErrorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code.toUpperCase() : undefined;
}

function getErrorMessage(error: unknown): string | undefined {
  if (error instanceof Error) {
    return error.message;
  }

  return typeof error === 'string' ? error : undefined;
}

function isTransientConnectionError(error: unknown): boolean {
  const errorChain = getErrorChain(error);

  for (const candidate of errorChain) {
    const message = getErrorMessage(candidate);
    if (message && NON_RETRYABLE_CONNECTION_ERROR_PATTERNS.some((pattern) => pattern.test(message))) {
      return false;
    }
  }

  for (const candidate of errorChain) {
    const code = getErrorCode(candidate);
    if (code && TRANSIENT_CONNECTION_ERROR_CODES.has(code)) {
      return true;
    }

    const message = getErrorMessage(candidate);
    if (message && TRANSIENT_CONNECTION_ERROR_PATTERNS.some((pattern) => pattern.test(message))) {
      return true;
    }
  }

  return false;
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

  private requireDriver(connection: Pick<StoredConnectionConfig, 'driver'>): DatabaseDriver {
    const driver = this.getDriver(connection);
    if (!driver) {
      throw new Error(`No driver is registered for ${this.getDriverDisplayName(connection.driver)}.`);
    }

    return driver;
  }

  hasDriver(driverId: DriverId): boolean {
    return this.registry.has(driverId);
  }

  getDriverDisplayName(driverId: DriverId): string {
    return getDriverDisplayName(driverId);
  }

  private withResolvedTimeout<T extends { readonly timeoutSeconds?: number }>(
    connection: T,
  ): T & { readonly timeoutSeconds: number } {
    const configuration = getConfiguration();

    return {
      ...connection,
      timeoutSeconds: connection.timeoutSeconds ?? configuration.queryTimeoutSeconds,
    };
  }

  async resolveConnectionConfig(connection: StoredConnectionConfig): Promise<ConnectionConfig> {
    return {
      ...this.withResolvedTimeout(connection),
      password: await this.connectionManager.getPassword(connection.id),
    };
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
      await driver.disconnect(existingRuntimeConnection);
    }

    const runtimeConnection = await driver.connect(resolvedConfig);
    this.runtimeConnections.set(connection.id, runtimeConnection);
    return runtimeConnection;
  }

  async ensureConnected(connection: StoredConnectionConfig): Promise<DatabaseConnection> {
    return this.connect(connection);
  }

  async execute(connection: StoredConnectionConfig, request: BoundedQueryRequest): Promise<QueryResult> {
    return this.withAutoReconnect(connection, async (runtimeConnection, driver) =>
      driver.execute(runtimeConnection, request),
    );
  }

  async *stream(
    connection: StoredConnectionConfig,
    request: StreamQueryRequest,
  ): AsyncIterable<QueryResultPage> {
    const driver = this.requireDriver(connection);
    let retried = false;

    while (true) {
      let emittedAnyPage = false;

      try {
        const runtimeConnection = await this.ensureConnected(connection);

        for await (const page of driver.stream(runtimeConnection, request)) {
          emittedAnyPage = true;
          yield page;
        }

        return;
      } catch (error) {
        if (retried || emittedAnyPage || !isTransientConnectionError(error)) {
          throw error;
        }

        retried = true;
        await this.disconnect(connection);
      }
    }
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

  async cancel(connection: Pick<StoredConnectionConfig, 'id' | 'driver'>, queryId: string): Promise<void> {
    const runtimeConnection = this.runtimeConnections.get(connection.id);
    if (!runtimeConnection) {
      throw new Error(`No active runtime exists for connection ${connection.id}.`);
    }

    await this.requireDriver(connection).cancel(runtimeConnection, queryId);
  }

  async getCatalogs(connection: StoredConnectionConfig): Promise<readonly CatalogInfo[]> {
    return this.withAutoReconnect(connection, async (runtimeConnection, driver) =>
      driver.getCatalogs(runtimeConnection),
    );
  }

  async getSchemas(connection: StoredConnectionConfig, catalog: string): Promise<readonly SchemaInfo[]> {
    return this.withAutoReconnect(connection, async (runtimeConnection, driver) =>
      driver.getSchemas(runtimeConnection, catalog),
    );
  }

  async getTables(
    connection: StoredConnectionConfig,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]> {
    return this.withAutoReconnect(connection, async (runtimeConnection, driver) =>
      driver.getTables(runtimeConnection, catalog, schema),
    );
  }

  async getSchemaColumns(
    connection: StoredConnectionConfig,
    catalog: string,
    schema: string,
  ): Promise<readonly ColumnInfo[]> {
    return this.withAutoReconnect(connection, async (runtimeConnection, driver) =>
      driver.getSchemaColumns(runtimeConnection, catalog, schema),
    );
  }

  async getColumns(
    connection: StoredConnectionConfig,
    catalog: string,
    schema: string,
    table: string,
  ): Promise<readonly ColumnInfo[]> {
    return this.withAutoReconnect(connection, async (runtimeConnection, driver) =>
      driver.getColumns(runtimeConnection, catalog, schema, table),
    );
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

  private async withAutoReconnect<T>(
    connection: StoredConnectionConfig,
    operation: (runtimeConnection: DatabaseConnection, driver: DatabaseDriver) => Promise<T>,
  ): Promise<T> {
    const driver = this.requireDriver(connection);
    let retried = false;

    while (true) {
      try {
        const runtimeConnection = await this.ensureConnected(connection);
        return await operation(runtimeConnection, driver);
      } catch (error) {
        if (retried || !isTransientConnectionError(error)) {
          throw error;
        }

        retried = true;
        await this.disconnect(connection);
      }
    }
  }
}
