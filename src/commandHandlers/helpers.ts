import { ProgressLocation, TextDocument, window } from 'vscode';

import { COMMANDS } from '../constants';
import { DEFAULT_DRIVER_ID, getSupportedSqlLanguageIds } from '../drivers/descriptors';
import type { StoredConnectionConfig } from '../types/connections';
import { getConnectionCatalog, getConnectionNetworkLocation } from '../types/connections';
import type { CommandRegistrationDependencies, ConnectionSelectionArg, ConnectionTreeRefreshArg, TablePreviewArg } from './types';

export function formatDuration(milliseconds: number | undefined): string {
  if (milliseconds === undefined) {
    return 'unknown time';
  }

  if (milliseconds < 1000) {
    return `${milliseconds}ms`;
  }

  return `${(milliseconds / 1000).toFixed(2)}s`;
}

export function formatPreview(rows: readonly (readonly unknown[])[], columns: readonly { name: string }[]): string {
  if (rows.length === 0 || columns.length === 0) {
    return 'No rows returned.';
  }

  const header = columns.map((column) => column.name).join(' | ');
  const body = rows
    .slice(0, 3)
    .map((row) => row.map((value) => (value === null ? 'NULL' : String(value))).join(' | '))
    .join('\n');

  return `${header}\n${body}`;
}

export function escapeSqlIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export function buildQualifiedTableName(catalog: string, schema: string, table: string): string {
  return [catalog, schema, table].map(escapeSqlIdentifier).join('.');
}

export function isLikelySqlDocument(document: TextDocument): boolean {
  return getSupportedSqlLanguageIds().includes(document.languageId);
}

export function isConnectionSelectionArg(value: unknown): value is ConnectionSelectionArg {
  return (
    !!value &&
    typeof value === 'object' &&
    'connectionId' in value &&
    typeof (value as { connectionId?: unknown }).connectionId === 'string'
  );
}

export function isConnectionTreeRefreshArg(value: unknown): value is ConnectionTreeRefreshArg {
  return isConnectionSelectionArg(value);
}

export function isTablePreviewArg(value: unknown): value is TablePreviewArg {
  return (
    isConnectionSelectionArg(value) &&
    typeof (value as { catalog?: unknown }).catalog === 'string' &&
    typeof (value as { schema?: unknown }).schema === 'string' &&
    typeof (value as { table?: unknown }).table === 'string'
  );
}

export async function chooseConnection(
  dependencies: Pick<CommandRegistrationDependencies, 'connectionManager' | 'driverManager'>,
): Promise<StoredConnectionConfig | 'create' | undefined> {
  const { connectionManager, driverManager } = dependencies;
  const connections = connectionManager.getConnections();
  const activeConnection = connectionManager.getActiveConnection();

  if (connections.length === 0) {
    return 'create';
  }

  const selection = await window.showQuickPick(
    [
      ...connections.map((connection) => ({
        label: connection.id === activeConnection?.id ? `$(check) ${connection.name}` : connection.name,
        description:
          connection.id === activeConnection?.id
            ? `Active • ${getConnectionNetworkLocation(connection) ?? driverManager.getDriverDisplayName(connection.driver)}`
            : `${getConnectionNetworkLocation(connection) ?? driverManager.getDriverDisplayName(connection.driver)}`,
        detail: getConnectionCatalog(connection)
          ? `${driverManager.getDriverDisplayName(connection.driver)} • Catalog: ${getConnectionCatalog(connection)}`
          : `Saved ${driverManager.getDriverDisplayName(connection.driver)} connection`,
        connection,
      })),
      {
        label: `Add new ${driverManager.getDriverDisplayName(DEFAULT_DRIVER_ID)} connection`,
        description: 'Create and save a connection',
        detail: 'Stored in DBeagle settings, password kept in SecretStorage',
        connection: 'create' as const,
      },
    ],
    {
      title: 'Select a DBeagle connection',
      ignoreFocusOut: true,
      matchOnDescription: true,
      matchOnDetail: true,
    },
  );

  return selection?.connection;
}

export async function chooseSavedConnection(
  dependencies: Pick<CommandRegistrationDependencies, 'connectionManager' | 'driverManager'>,
  title: string,
): Promise<StoredConnectionConfig | undefined> {
  const { connectionManager, driverManager } = dependencies;
  const connections = connectionManager.getConnections();
  const activeConnection = connectionManager.getActiveConnection();

  if (connections.length === 0) {
    await window.showInformationMessage('No saved DBeagle connections yet.');
    return undefined;
  }

  const selection = await window.showQuickPick(
    connections.map((connection) => ({
      label: connection.id === activeConnection?.id ? `$(check) ${connection.name}` : connection.name,
      description:
        connection.id === activeConnection?.id
          ? `Active • ${getConnectionNetworkLocation(connection) ?? driverManager.getDriverDisplayName(connection.driver)}`
          : `${getConnectionNetworkLocation(connection) ?? driverManager.getDriverDisplayName(connection.driver)}`,
      detail: getConnectionCatalog(connection)
        ? `${driverManager.getDriverDisplayName(connection.driver)} • Catalog: ${getConnectionCatalog(connection)}`
        : `Saved ${driverManager.getDriverDisplayName(connection.driver)} connection`,
      connection,
    })),
    {
      title,
      ignoreFocusOut: true,
      matchOnDescription: true,
      matchOnDetail: true,
    },
  );

  return selection?.connection;
}

export async function resolveConnection(
  dependencies: Pick<CommandRegistrationDependencies, 'connectionManager' | 'driverManager'>,
  value: unknown,
  title: string,
): Promise<StoredConnectionConfig | undefined> {
  if (isConnectionSelectionArg(value)) {
    return dependencies.connectionManager.getConnection(value.connectionId);
  }

  return chooseSavedConnection(dependencies, title);
}

export async function connectToConnection(
  dependencies: Pick<CommandRegistrationDependencies, 'connectionManager' | 'driverManager' | 'connectionTreeProvider'>,
  connection: StoredConnectionConfig,
): Promise<void> {
  const { connectionManager, driverManager, connectionTreeProvider } = dependencies;
  await driverManager.connect(connection);
  await connectionManager.setActiveConnection(connection.id);
  connectionTreeProvider.refresh();

  const passwordState = await connectionManager.getPassword(connection.id);
  const securityHint = passwordState ? 'Password available in SecretStorage.' : 'No password stored.';
  void window.showInformationMessage(`Connected to ${connection.name}. ${securityHint}`);
}

export async function withConnectionProgress<T>(
  title: string,
  task: () => Promise<T>,
): Promise<T> {
  return window.withProgress(
    {
      location: ProgressLocation.Notification,
      title,
    },
    task,
  );
}

export function buildConnectCommandArguments(connectionId: string) {
  return {
    command: COMMANDS.connect,
    title: 'Connect DBeagle Connection',
    arguments: [{ connectionId }],
  };
}
