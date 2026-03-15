import { randomUUID } from 'node:crypto';

import {
  ConfigurationTarget,
  Event,
  EventEmitter,
  ExtensionContext,
  workspace,
} from 'vscode';

import { EXTENSION_PREFIX } from '../constants';
import { ConnectionDraft, StoredConnectionConfig } from '../types/connections';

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

    return [candidate as StoredConnectionConfig];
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
      user: draft.user,
      ssl: draft.ssl,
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
