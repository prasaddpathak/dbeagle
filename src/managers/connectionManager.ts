import { randomUUID } from 'node:crypto';

import {
  ConfigurationTarget,
  Event,
  EventEmitter,
  ExtensionContext,
  workspace,
} from 'vscode';

import { EXTENSION_PREFIX } from '../constants';
import { normalizeConnectionSchemaSelections } from '../metadata/schemaScope';
import {
  ConnectionDraft,
  ConnectionPasswordUpdate,
  StoredConnectionConfig,
} from '../types/connections';

function getConnectionSecretKey(connectionId: string): string {
  return `${EXTENSION_PREFIX}.connection.password.${connectionId}`;
}

function sanitizeStoredConnections(value: unknown): StoredConnectionConfig[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') {
      return [];
    }

    const candidate = item as Partial<StoredConnectionConfig>;
    if (
      typeof candidate.id !== 'string' ||
      typeof candidate.name !== 'string' ||
      candidate.driver !== 'trino' ||
      typeof candidate.host !== 'string' ||
      typeof candidate.port !== 'number' ||
      typeof candidate.ssl !== 'boolean'
    ) {
      return [];
    }

    return [
      {
        ...candidate,
        activeSchemas: normalizeConnectionSchemaSelections(candidate.activeSchemas),
      } as StoredConnectionConfig,
    ];
  });
}

export class ConnectionManager {
  private readonly onDidChangeConnectionsEmitter = new EventEmitter<void>();
  private activeConnectionId: string | undefined;

  readonly onDidChangeConnections: Event<void> = this.onDidChangeConnectionsEmitter.event;

  constructor(private readonly context: ExtensionContext) {
    this.context.subscriptions.push(
      workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`${EXTENSION_PREFIX}.connections`)) {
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
    return sanitizeStoredConnections(stored).sort((left, right) => left.name.localeCompare(right.name));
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
    const storedConnection: StoredConnectionConfig = {
      id: randomUUID(),
      name: draft.name,
      driver: draft.driver,
      host: draft.host,
      port: draft.port,
      catalog: draft.catalog,
      schema: draft.schema,
      activeSchemas: normalizeConnectionSchemaSelections(draft.activeSchemas),
      user: draft.user,
      ssl: draft.ssl,
      properties: draft.properties,
      headers: draft.headers,
      timeoutSeconds: draft.timeoutSeconds,
    };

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

    const updatedConnection: StoredConnectionConfig = {
      id: existingConnection.id,
      name: draft.name,
      driver: draft.driver,
      host: draft.host,
      port: draft.port,
      catalog: draft.catalog,
      schema: draft.schema,
      activeSchemas: normalizeConnectionSchemaSelections(draft.activeSchemas) ?? existingConnection.activeSchemas,
      user: draft.user,
      ssl: draft.ssl,
      properties: draft.properties,
      headers: draft.headers,
      timeoutSeconds: draft.timeoutSeconds,
    };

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
}
