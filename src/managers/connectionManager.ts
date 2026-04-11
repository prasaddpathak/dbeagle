import { randomUUID } from 'node:crypto';

import {
  ConfigurationTarget,
  Event,
  EventEmitter,
  ExtensionContext,
  window,
  workspace,
} from 'vscode';

import { EXTENSION_PREFIX } from '../constants';
import { normalizeConnectionSchemaSelections } from '../metadata/schemaScope';
import {
  ConnectionDraft,
  ConnectionPasswordUpdate,
  ConnectionSchemaSelection,
  MssqlConnectionSettings,
  MySqlConnectionSettings,
  PostgresConnectionSettings,
  StoredConnectionConfig,
  TrinoConnectionSettings,
  VerticaConnectionSettings,
  isConnectionDriverId,
} from '../types/connections';

function getConnectionSecretKey(connectionId: string): string {
  return `${EXTENSION_PREFIX}.connection.password.${connectionId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

function sanitizeTrinoSettings(value: unknown): TrinoConnectionSettings | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const {
    host,
    port,
    catalog,
    schema,
    user,
    ssl,
    properties,
    headers,
    verifyServerCertificate,
    timeoutSeconds,
  } = value;

  if (
    typeof host !== 'string' ||
    typeof port !== 'number' ||
    typeof ssl !== 'boolean'
  ) {
    return undefined;
  }

  if (
    (catalog !== undefined && typeof catalog !== 'string') ||
    (schema !== undefined && typeof schema !== 'string') ||
    (user !== undefined && typeof user !== 'string') ||
    (verifyServerCertificate !== undefined && typeof verifyServerCertificate !== 'boolean') ||
    (timeoutSeconds !== undefined && typeof timeoutSeconds !== 'number') ||
    (properties !== undefined && !isStringRecord(properties)) ||
    (headers !== undefined && !isStringRecord(headers))
  ) {
    return undefined;
  }

  return {
    host,
    port,
    catalog,
    schema,
    user,
    ssl,
    verifyServerCertificate,
    properties,
    headers,
    timeoutSeconds,
  };
}

function sanitizeBasicDatabaseSettings(
  value: unknown,
  options: { readonly allowSchema: boolean },
): {
  readonly host: string;
  readonly port: number;
  readonly database?: string;
  readonly schema?: string;
  readonly user?: string;
  readonly ssl: boolean;
  readonly verifyServerCertificate?: boolean;
  readonly maxPoolSize?: number;
  readonly timeoutSeconds?: number;
} | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const {
    host,
    port,
    database,
    schema,
    user,
    ssl,
    verifyServerCertificate,
    maxPoolSize,
    timeoutSeconds,
  } = value;

  if (
    typeof host !== 'string' ||
    typeof port !== 'number' ||
    typeof ssl !== 'boolean'
  ) {
    return undefined;
  }

  if (
    (database !== undefined && typeof database !== 'string') ||
    (user !== undefined && typeof user !== 'string') ||
    (verifyServerCertificate !== undefined && typeof verifyServerCertificate !== 'boolean') ||
    (maxPoolSize !== undefined && (!Number.isInteger(maxPoolSize) || (maxPoolSize as number) < 1)) ||
    (timeoutSeconds !== undefined && typeof timeoutSeconds !== 'number')
  ) {
    return undefined;
  }

  if (options.allowSchema) {
    if (schema !== undefined && typeof schema !== 'string') {
      return undefined;
    }
  } else if (schema !== undefined) {
    return undefined;
  }

  return {
    host,
    port,
    database,
    ...(options.allowSchema ? { schema } : {}),
    user,
    ssl,
    verifyServerCertificate: verifyServerCertificate as boolean | undefined,
    maxPoolSize: maxPoolSize as number | undefined,
    timeoutSeconds,
  };
}

function sanitizePostgresSettings(value: unknown): PostgresConnectionSettings | undefined {
  return sanitizeBasicDatabaseSettings(value, { allowSchema: true }) as PostgresConnectionSettings | undefined;
}

function sanitizeMySqlSettings(value: unknown): MySqlConnectionSettings | undefined {
  return sanitizeBasicDatabaseSettings(value, { allowSchema: false }) as MySqlConnectionSettings | undefined;
}

function sanitizeMssqlSettings(value: unknown): MssqlConnectionSettings | undefined {
  const sanitized = sanitizeBasicDatabaseSettings(value, { allowSchema: true });
  if (!sanitized || !isRecord(value)) {
    return undefined;
  }

  const { trustServerCertificate, maxPoolSize } = value;
  if (
    (trustServerCertificate !== undefined && typeof trustServerCertificate !== 'boolean') ||
    (maxPoolSize !== undefined &&
      (!Number.isInteger(maxPoolSize) || (maxPoolSize as number) < 1))
  ) {
    return undefined;
  }

  return {
    ...sanitized,
    trustServerCertificate: trustServerCertificate as boolean | undefined,
    maxPoolSize: maxPoolSize as number | undefined,
  };
}

function sanitizeVerticaSettings(value: unknown): VerticaConnectionSettings | undefined {
  return sanitizeBasicDatabaseSettings(value, { allowSchema: true }) as VerticaConnectionSettings | undefined;
}

function parseStoredConnections(value: unknown): {
  readonly connections: StoredConnectionConfig[];
  readonly invalidCount: number;
} {
  if (!Array.isArray(value)) {
    return {
      connections: [],
      invalidCount: 0,
    };
  }

  let invalidCount = 0;
  const connections = value.flatMap((item) => {
    if (!item || typeof item !== 'object') {
      invalidCount += 1;
      return [];
    }

    const candidate = item as Partial<StoredConnectionConfig>;
    if (
      typeof candidate.id !== 'string' ||
      typeof candidate.name !== 'string' ||
      !isConnectionDriverId(candidate.driver)
    ) {
      invalidCount += 1;
      return [];
    }

    const settings =
      candidate.driver === 'trino'
        ? sanitizeTrinoSettings(candidate.settings)
        : candidate.driver === 'postgres'
          ? sanitizePostgresSettings(candidate.settings)
          : candidate.driver === 'mysql'
            ? sanitizeMySqlSettings(candidate.settings)
            : candidate.driver === 'mssql'
              ? sanitizeMssqlSettings(candidate.settings)
              : candidate.driver === 'vertica'
                ? sanitizeVerticaSettings(candidate.settings)
                : undefined;
    if (!settings) {
      invalidCount += 1;
      return [];
    }

    return [
      {
        id: candidate.id,
        name: candidate.name,
        driver: candidate.driver,
        settings,
        activeSchemas: normalizeConnectionSchemaSelections(candidate.activeSchemas),
      } as StoredConnectionConfig,
    ];
  });

  return {
    connections,
    invalidCount,
  };
}

function buildStoredConnectionConfig(
  connectionId: string,
  draft: ConnectionDraft,
  activeSchemas: readonly ConnectionSchemaSelection[] | undefined,
): StoredConnectionConfig {
  const persistedBase = {
    id: connectionId,
    name: draft.name,
    activeSchemas: normalizeConnectionSchemaSelections(activeSchemas),
  };

  if (draft.driver === 'trino') {
    return {
      ...persistedBase,
      driver: draft.driver,
      settings: draft.settings,
    };
  }

  return {
    ...persistedBase,
    driver: draft.driver,
    settings: draft.settings,
  };
}

export class ConnectionManager {
  private readonly onDidChangeConnectionsEmitter = new EventEmitter<void>();
  private activeConnectionId: string | undefined;
  private invalidConnectionWarningShown = false;

  readonly onDidChangeConnections: Event<void> = this.onDidChangeConnectionsEmitter.event;

  constructor(private readonly context: ExtensionContext) {
    this.maybeWarnAboutInvalidConnections();
    this.context.subscriptions.push(
      workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`${EXTENSION_PREFIX}.connections`)) {
          this.maybeWarnAboutInvalidConnections();
          const activeConnectionStillExists = this.getConnections().some(
            (connection) => connection.id === this.activeConnectionId,
          );
          if (!activeConnectionStillExists) {
            this.activeConnectionId = undefined;
          }

          this.onDidChangeConnectionsEmitter.fire();
        }
      }),
    );
  }

  getConnections(): StoredConnectionConfig[] {
    const stored = workspace.getConfiguration(EXTENSION_PREFIX).get<unknown>('connections', []);
    const { connections } = parseStoredConnections(stored);
    return connections.sort((left, right) => left.name.localeCompare(right.name));
  }

  getConnection(connectionId: string): StoredConnectionConfig | undefined {
    return this.getConnections().find((connection) => connection.id === connectionId);
  }

  getActiveConnection(): StoredConnectionConfig | undefined {
    if (!this.activeConnectionId) {
      return undefined;
    }

    return this.getConnection(this.activeConnectionId);
  }

  async saveConnection(draft: ConnectionDraft): Promise<StoredConnectionConfig> {
    const storedConnection: StoredConnectionConfig = buildStoredConnectionConfig(
      randomUUID(),
      draft,
      draft.activeSchemas,
    );

    const connections = this.getConnections();
    connections.push(storedConnection);

    await workspace
      .getConfiguration(EXTENSION_PREFIX)
      .update('connections', connections, ConfigurationTarget.Global);

    if (draft.password && draft.password.trim().length > 0) {
      await this.context.secrets.store(getConnectionSecretKey(storedConnection.id), draft.password);
    }

    this.onDidChangeConnectionsEmitter.fire();
    return storedConnection;
  }

  async updateConnection(
    connectionId: string,
    draft: ConnectionDraft,
    passwordUpdate: ConnectionPasswordUpdate = { kind: 'preserve' },
  ): Promise<StoredConnectionConfig> {
    const existingConnection = this.getConnection(connectionId);
    if (!existingConnection) {
      throw new Error(`Connection ${connectionId} was not found.`);
    }

    const updatedConnection: StoredConnectionConfig = buildStoredConnectionConfig(
      existingConnection.id,
      draft,
      normalizeConnectionSchemaSelections(draft.activeSchemas) ?? existingConnection.activeSchemas,
    );

    const nextConnections = this.getConnections().map((connection) =>
      connection.id === connectionId ? updatedConnection : connection,
    );

    await workspace
      .getConfiguration(EXTENSION_PREFIX)
      .update('connections', nextConnections, ConfigurationTarget.Global);

    const secretKey = getConnectionSecretKey(connectionId);
    if (passwordUpdate.kind === 'set') {
      await this.context.secrets.store(secretKey, passwordUpdate.value);
    } else if (passwordUpdate.kind === 'clear') {
      await this.context.secrets.delete(secretKey);
    }

    this.onDidChangeConnectionsEmitter.fire();
    return updatedConnection;
  }

  async removeConnection(connectionId: string): Promise<void> {
    const nextConnections = this.getConnections().filter((connection) => connection.id !== connectionId);
    await workspace
      .getConfiguration(EXTENSION_PREFIX)
      .update('connections', nextConnections, ConfigurationTarget.Global);

    await this.context.secrets.delete(getConnectionSecretKey(connectionId));

    if (this.activeConnectionId === connectionId) {
      this.activeConnectionId = undefined;
    }

    this.onDidChangeConnectionsEmitter.fire();
  }

  async updateConnectionSchemaScope(
    connectionId: string,
    activeSchemas: StoredConnectionConfig['activeSchemas'],
  ): Promise<StoredConnectionConfig> {
    const existingConnection = this.getConnection(connectionId);
    if (!existingConnection) {
      throw new Error(`Connection ${connectionId} was not found.`);
    }

    const updatedConnection: StoredConnectionConfig = {
      ...existingConnection,
      activeSchemas: normalizeConnectionSchemaSelections(activeSchemas),
    };

    const nextConnections = this.getConnections().map((connection) =>
      connection.id === connectionId ? updatedConnection : connection,
    );

    await workspace
      .getConfiguration(EXTENSION_PREFIX)
      .update('connections', nextConnections, ConfigurationTarget.Global);

    this.onDidChangeConnectionsEmitter.fire();
    return updatedConnection;
  }

  async setActiveConnection(connectionId: string | undefined): Promise<void> {
    this.activeConnectionId = connectionId;
    this.onDidChangeConnectionsEmitter.fire();
  }

  async disconnect(): Promise<void> {
    this.activeConnectionId = undefined;
    this.onDidChangeConnectionsEmitter.fire();
  }

  isActiveConnection(connectionId: string): boolean {
    return this.activeConnectionId === connectionId;
  }

  async getPassword(connectionId: string): Promise<string | undefined> {
    return this.context.secrets.get(getConnectionSecretKey(connectionId));
  }

  private maybeWarnAboutInvalidConnections(): void {
    if (this.invalidConnectionWarningShown) {
      return;
    }

    const stored = workspace.getConfiguration(EXTENSION_PREFIX).get<unknown>('connections', []);
    const { invalidCount } = parseStoredConnections(stored);
    if (invalidCount === 0) {
      return;
    }

    this.invalidConnectionWarningShown = true;
    void window.showWarningMessage(
      `DBeagle ignored ${invalidCount} saved connection${invalidCount === 1 ? '' : 's'} that use a legacy or unsupported format. Recreate them from the current connection form before release use.`,
    );
  }
}
