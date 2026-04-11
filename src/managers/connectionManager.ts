import { randomUUID } from 'node:crypto';

import {
  ConfigurationTarget,
  Disposable,
  Event,
  EventEmitter,
  ExtensionContext,
  window,
  workspace,
} from 'vscode';

import { EXTENSION_PREFIX } from '../constants';
import { normalizeConnectionSchemaSelections } from '../metadata/schemaScope';
import { buildStoredConnectionConfig, parseStoredConnections } from './connectionStorage';
import {
  ConnectionDraft,
  ConnectionPasswordUpdate,
  StoredConnectionConfig,
  TrinoConnectionSettings,
  TrinoStoredConnectionConfig,
} from '../types/connections';

function getConnectionSecretKey(connectionId: string): string {
  return `${EXTENSION_PREFIX}.connection.password.${connectionId}`;
}

function getConnectionHeadersSecretKey(connectionId: string): string {
  return `${EXTENSION_PREFIX}.connection.headers.${connectionId}`;
}

function normalizeHeaders(
  value: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!value) {
    return undefined;
  }

  return Object.keys(value)
    .sort()
    .reduce<Record<string, string>>((headers, key) => {
      headers[key] = value[key];
      return headers;
    }, {});
}

function stripStoredTrinoHeaders(connection: StoredConnectionConfig): StoredConnectionConfig {
  if (connection.driver !== 'trino' || connection.settings.headers === undefined) {
    return connection;
  }

  const settings = { ...connection.settings };
  delete (settings as { headers?: Record<string, string> }).headers;
  return {
    ...connection,
    settings,
  };
}

function hasLegacyStoredTrinoHeaders(
  connection: StoredConnectionConfig,
): connection is TrinoStoredConnectionConfig {
  return connection.driver === 'trino' && connection.settings.headers !== undefined;
}

function parseHeadersSecret(rawValue: string | undefined): Record<string, string> | undefined {
  if (!rawValue) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(rawValue) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }

    return Object.fromEntries(
      Object.entries(parsed).flatMap(([key, value]) =>
        typeof value === 'string' ? [[key, value]] : [],
      ),
    );
  } catch {
    return undefined;
  }
}

export class ConnectionManager implements Disposable {
  private readonly onDidChangeConnectionsEmitter = new EventEmitter<void>();
  private readonly configurationSubscription: Disposable;
  private activeConnectionId: string | undefined;
  private invalidConnectionWarningShown = false;
  private legacyHeadersMigration: Promise<void> | undefined;
  private disposed = false;

  readonly onDidChangeConnections: Event<void> = this.onDidChangeConnectionsEmitter.event;

  constructor(private readonly context: ExtensionContext) {
    this.maybeWarnAboutInvalidConnections();
    this.scheduleLegacyTrinoHeadersMigration();
    this.configurationSubscription = workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration(`${EXTENSION_PREFIX}.connections`)) {
        return;
      }

      this.maybeWarnAboutInvalidConnections();
      this.scheduleLegacyTrinoHeadersMigration();
      const activeConnectionStillExists = this.getConnections().some(
        (connection) => connection.id === this.activeConnectionId,
      );
      if (!activeConnectionStillExists) {
        this.activeConnectionId = undefined;
      }

      this.onDidChangeConnectionsEmitter.fire();
    });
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
    await this.storeTrinoHeaders(storedConnection.id, draft.driver === 'trino' ? draft.settings.headers : undefined);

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
    await this.storeTrinoHeaders(connectionId, draft.driver === 'trino' ? draft.settings.headers : undefined);

    this.onDidChangeConnectionsEmitter.fire();
    return updatedConnection;
  }

  async removeConnection(connectionId: string): Promise<void> {
    const nextConnections = this.getConnections().filter((connection) => connection.id !== connectionId);
    await workspace
      .getConfiguration(EXTENSION_PREFIX)
      .update('connections', nextConnections, ConfigurationTarget.Global);

    await this.context.secrets.delete(getConnectionSecretKey(connectionId));
    await this.context.secrets.delete(getConnectionHeadersSecretKey(connectionId));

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

    const updatedConnection = stripStoredTrinoHeaders({
      ...existingConnection,
      activeSchemas: normalizeConnectionSchemaSelections(activeSchemas),
    });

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

  async getTrinoHeaders(connectionId: string): Promise<Record<string, string> | undefined> {
    const storedSecret = await this.context.secrets.get(getConnectionHeadersSecretKey(connectionId));
    const secretHeaders = parseHeadersSecret(storedSecret);
    if (secretHeaders && Object.keys(secretHeaders).length > 0) {
      return normalizeHeaders(secretHeaders);
    }

    const connection = this.getConnection(connectionId);
    if (connection?.driver !== 'trino') {
      return undefined;
    }

    return normalizeHeaders(connection.settings.headers);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    this.configurationSubscription.dispose();
    this.onDidChangeConnectionsEmitter.dispose();
  }

  async disposeAsync(): Promise<void> {
    this.dispose();
    await this.legacyHeadersMigration;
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
      `DBeagle ignored ${invalidCount} saved connection${invalidCount === 1 ? '' : 's'} that ${invalidCount === 1 ? 'does' : 'do'} not match the current V1 connection schema. Recreate ${invalidCount === 1 ? 'it' : 'them'} from the current connection form.`,
    );
  }

  private async storeTrinoHeaders(
    connectionId: string,
    headers: TrinoConnectionSettings['headers'],
  ): Promise<void> {
    const normalizedHeaders = normalizeHeaders(headers);
    const secretKey = getConnectionHeadersSecretKey(connectionId);
    if (!normalizedHeaders || Object.keys(normalizedHeaders).length === 0) {
      await this.context.secrets.delete(secretKey);
      return;
    }

    await this.context.secrets.store(secretKey, JSON.stringify(normalizedHeaders));
  }

  private scheduleLegacyTrinoHeadersMigration(): void {
    if (this.disposed || this.legacyHeadersMigration) {
      return;
    }

    const legacyConnections = this.getConnections().filter(hasLegacyStoredTrinoHeaders);
    if (legacyConnections.length === 0) {
      return;
    }

    this.legacyHeadersMigration = this.migrateLegacyTrinoHeaders(legacyConnections)
      .catch((error) => {
        console.error('DBeagle failed to migrate legacy Trino headers into SecretStorage.', error);
      })
      .finally(() => {
        this.legacyHeadersMigration = undefined;
      });
  }

  private async migrateLegacyTrinoHeaders(
    legacyConnections: readonly TrinoStoredConnectionConfig[],
  ): Promise<void> {
    const migratedConnectionIds = new Set(legacyConnections.map((connection) => connection.id));

    for (const connection of legacyConnections) {
      await this.storeTrinoHeaders(connection.id, connection.settings.headers);
    }

    const nextConnections = this.getConnections().map((connection) =>
      migratedConnectionIds.has(connection.id) ? stripStoredTrinoHeaders(connection) : connection,
    );
    await workspace
      .getConfiguration(EXTENSION_PREFIX)
      .update('connections', nextConnections, ConfigurationTarget.Global);
  }
}
