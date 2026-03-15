import {
  commands,
  ProgressLocation,
  TextDocument,
  window,
} from 'vscode';

import { ConnectionFormManager } from './connectionForm/connectionFormManager';
import { getConfiguration } from './config';
import { COMMANDS, VIEW_IDS } from './constants';
import { ConnectionManager } from './managers/connectionManager';
import { DriverManager } from './managers/driverManager';
import type { NativeBinding } from './native/nativeBinding';
import { ConnectionTreeProvider } from './providers/connectionTreeProvider';
import type { QueryExecutionManager } from './query/executionManager';
import type { ResultViewManager } from './results/resultViewManager';
import type { StoredConnectionConfig } from './types/connections';

interface ConnectionSelectionArg {
  readonly connectionId: string;
}

interface ConnectionTreeRefreshArg extends ConnectionSelectionArg {
  readonly kind?: string;
}

interface TablePreviewArg extends ConnectionSelectionArg {
  readonly catalog: string;
  readonly schema: string;
  readonly table: string;
}

function formatDuration(milliseconds: number | undefined): string {
  if (milliseconds === undefined) {
    return 'unknown time';
  }

  if (milliseconds < 1000) {
    return `${milliseconds}ms`;
  }

  return `${(milliseconds / 1000).toFixed(2)}s`;
}

function formatPreview(rows: readonly (readonly unknown[])[], columns: readonly { name: string }[]): string {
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

function escapeSqlIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function buildQualifiedTableName(catalog: string, schema: string, table: string): string {
  return [catalog, schema, table].map(escapeSqlIdentifier).join('.');
}

function isLikelySqlDocument(document: TextDocument): boolean {
  return ['sql', 'trino', 'postgres'].includes(document.languageId);
}

function isConnectionSelectionArg(value: unknown): value is ConnectionSelectionArg {
  return (
    !!value &&
    typeof value === 'object' &&
    'connectionId' in value &&
    typeof (value as { connectionId?: unknown }).connectionId === 'string'
  );
}

function isConnectionTreeRefreshArg(value: unknown): value is ConnectionTreeRefreshArg {
  return isConnectionSelectionArg(value);
}

function isTablePreviewArg(value: unknown): value is TablePreviewArg {
  return (
    isConnectionSelectionArg(value) &&
    typeof (value as { catalog?: unknown }).catalog === 'string' &&
    typeof (value as { schema?: unknown }).schema === 'string' &&
    typeof (value as { table?: unknown }).table === 'string'
  );
}

async function chooseConnection(
  connectionManager: ConnectionManager,
  driverManager: DriverManager,
): Promise<StoredConnectionConfig | 'create' | undefined> {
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
            ? `Active • ${connection.host}:${connection.port}`
            : `${connection.host}:${connection.port}`,
        detail: connection.catalog
          ? `${driverManager.getDriverDisplayName(connection.driver)} • Catalog: ${connection.catalog}`
          : `Saved ${driverManager.getDriverDisplayName(connection.driver)} connection`,
        connection,
      })),
      {
        label: `Add new ${driverManager.getDriverDisplayName('trino')} connection`,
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

async function chooseSavedConnection(
  connectionManager: ConnectionManager,
  driverManager: DriverManager,
  title: string,
): Promise<StoredConnectionConfig | undefined> {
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
          ? `Active • ${connection.host}:${connection.port}`
          : `${connection.host}:${connection.port}`,
      detail: connection.catalog
        ? `${driverManager.getDriverDisplayName(connection.driver)} • Catalog: ${connection.catalog}`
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

async function resolveConnection(
  value: unknown,
  connectionManager: ConnectionManager,
  driverManager: DriverManager,
  title: string,
): Promise<StoredConnectionConfig | undefined> {
  if (isConnectionSelectionArg(value)) {
    return connectionManager.getConnection(value.connectionId);
  }

  return chooseSavedConnection(connectionManager, driverManager, title);
}

async function connectToConnection(
  connectionManager: ConnectionManager,
  driverManager: DriverManager,
  connectionTreeProvider: ConnectionTreeProvider,
  connection: StoredConnectionConfig,
): Promise<void> {
  await driverManager.connect(connection);
  await connectionManager.setActiveConnection(connection.id);
  connectionTreeProvider.refresh();

  const passwordState = await connectionManager.getPassword(connection.id);
  const securityHint = passwordState ? 'Password available in SecretStorage.' : 'No password stored.';
  void window.showInformationMessage(`Connected to ${connection.name}. ${securityHint}`);
}

export function registerCommands(
  connectionManager: ConnectionManager,
  driverManager: DriverManager,
  connectionTreeProvider: ConnectionTreeProvider,
  connectionFormManager: ConnectionFormManager,
  _nativeBinding: NativeBinding,
  queryExecutionManager: QueryExecutionManager,
  resultViewManager: ResultViewManager,
) {
  const registrations = [
    commands.registerCommand(COMMANDS.addConnection, async () => {
      await connectionFormManager.openCreate();
    }),
    commands.registerCommand(COMMANDS.connect, async (value?: unknown) => {
      const selected = isConnectionSelectionArg(value)
        ? connectionManager.getConnection(value.connectionId)
        : await chooseConnection(connectionManager, driverManager);
      if (!selected) {
        return;
      }

      if (selected === 'create') {
        await connectionFormManager.openCreate({ preferSaveAndConnect: true });
        return;
      }

      const connection = selected;

      try {
        await window.withProgress(
          {
            location: ProgressLocation.Notification,
            title: `Connecting to ${connection.name}`,
          },
          async () => {
            await connectToConnection(connectionManager, driverManager, connectionTreeProvider, connection);
          },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The Trino connection failed.';
        await window.showErrorMessage(`Could not connect to ${connection.name}. ${message}`);
      }
    }),
    commands.registerCommand(COMMANDS.disconnect, async () => {
      const activeConnection = connectionManager.getActiveConnection();
      if (!activeConnection) {
        await window.showInformationMessage('No active DBeagle connection to disconnect.');
        return;
      }

      await driverManager.disconnect(activeConnection);
      await connectionManager.disconnect();
      connectionTreeProvider.refresh();
      await window.showInformationMessage(`Disconnected from ${activeConnection.name}.`);
    }),
    commands.registerCommand(COMMANDS.editConnection, async (value?: unknown) => {
      const connection = await resolveConnection(
        value,
        connectionManager,
        driverManager,
        'Select a connection to edit',
      );
      if (!connection) {
        return;
      }

      await connectionFormManager.openEdit(connection);
    }),
    commands.registerCommand(COMMANDS.removeConnection, async (value?: unknown) => {
      const connection = await resolveConnection(
        value,
        connectionManager,
        driverManager,
        'Select a connection to remove',
      );
      if (!connection) {
        return;
      }

      const confirmation = await window.showWarningMessage(
        `Remove the saved connection ${connection.name}?`,
        { modal: true },
        'Remove',
      );
      if (confirmation !== 'Remove') {
        return;
      }

      await driverManager.disconnect(connection);
      await connectionManager.removeConnection(connection.id);
      connectionTreeProvider.refresh();
      await window.showInformationMessage(`Removed connection ${connection.name}.`);
    }),
    commands.registerCommand(COMMANDS.duplicateConnection, async (value?: unknown) => {
      const connection = await resolveConnection(
        value,
        connectionManager,
        driverManager,
        'Select a connection to duplicate',
      );
      if (!connection) {
        return;
      }

      await connectionFormManager.openDuplicate(connection);
    }),
    commands.registerCommand(COMMANDS.runQuery, async () => {
      const editor = window.activeTextEditor;
      const activeConnection = connectionManager.getActiveConnection();

      if (!editor || !isLikelySqlDocument(editor.document)) {
        await window.showWarningMessage('Open a SQL editor before running a DBeagle query.');
        return;
      }

      if (!activeConnection) {
        await window.showWarningMessage('Connect to a database before running a DBeagle query.');
        return;
      }

      const result = await queryExecutionManager.executeEditorQuery(
        editor,
        activeConnection,
        getConfiguration(),
      );

      if (result.outcome === 'success') {
        await window.showInformationMessage(result.message);
        return;
      }

      if (result.outcome === 'cancelled') {
        await window.showWarningMessage(result.message);
        return;
      }

      await window.showErrorMessage(result.message);
    }),
    commands.registerCommand(COMMANDS.detachResults, async () => {
      await resultViewManager.detachActiveSession(getConfiguration());
    }),
    commands.registerCommand(COMMANDS.previewTable, async (value?: unknown) => {
      if (!isTablePreviewArg(value)) {
        await window.showWarningMessage('Select a table or view from the DBeagle tree to preview it.');
        return;
      }

      const connection = connectionManager.getConnection(value.connectionId);
      if (!connection) {
        await window.showWarningMessage('The selected DBeagle connection is no longer available.');
        return;
      }

      if (!connectionManager.isActiveConnection(connection.id)) {
        await window.showWarningMessage('Connect to the selected database before previewing a table.');
        return;
      }

      const driver = driverManager.getDriver(connection);
      if (!driver) {
        await window.showErrorMessage(
          `No runtime driver is registered for ${driverManager.getDriverDisplayName(connection.driver)}.`,
        );
        return;
      }

      const qualifiedTableName = buildQualifiedTableName(value.catalog, value.schema, value.table);
      const previewSql = `SELECT * FROM ${qualifiedTableName} LIMIT 100`;

      try {
        const result = await window.withProgress(
          {
            location: ProgressLocation.Notification,
            title: `Previewing ${value.table}`,
          },
          async () =>
            driverManager.execute(
              connection,
              driverManager.createBoundedQueryRequest(previewSql, {
                rowLimit: 100,
                purpose: 'preview',
                timeoutSeconds: connection.timeoutSeconds ?? getConfiguration().queryTimeoutSeconds,
              }),
            ),
        );

        const preview = formatPreview(result.rows, result.columns);
        const summary = result.truncated
          ? `Showing the first ${result.rowCount} rows from ${value.catalog}.${value.schema}.${value.table}.`
          : `Previewed ${result.rowCount} row${result.rowCount === 1 ? '' : 's'} from ${value.catalog}.${value.schema}.${value.table}.`;
        const detail = preview.length > 400 ? `${preview.slice(0, 397)}...` : preview;

        await window.showInformationMessage(`${summary} Completed in ${formatDuration(result.executionTimeMs)}.\n\n${detail}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The preview query failed.';
        await window.showErrorMessage(`Could not preview ${value.catalog}.${value.schema}.${value.table}. ${message}`);
      }
    }),
    commands.registerCommand(COMMANDS.refreshSchema, async (value?: unknown) => {
      const targetConnectionId = isConnectionTreeRefreshArg(value) ? value.connectionId : undefined;
      const activeConnection =
        targetConnectionId !== undefined
          ? connectionManager.getConnection(targetConnectionId)
          : connectionManager.getActiveConnection();

      if (!activeConnection) {
        await window.showInformationMessage('Connect to a database before refreshing the schema.');
        return;
      }

      if (!connectionManager.isActiveConnection(activeConnection.id)) {
        await window.showInformationMessage(`Connect to ${activeConnection.name} before refreshing its schema.`);
        return;
      }

      connectionTreeProvider.refresh(targetConnectionId);

      const driver = driverManager.getDriver(activeConnection);
      if (!driver) {
        await window.showErrorMessage(
          `No runtime driver is registered for ${driverManager.getDriverDisplayName(activeConnection.driver)}.`,
        );
        return;
      }

      try {
        const summary = await window.withProgress(
          {
            location: ProgressLocation.Notification,
            title: `Refreshing schema for ${activeConnection.name}`,
          },
          async (progress) => {
            const catalogs = await driverManager.getCatalogs(activeConnection);
            const selectedCatalog = activeConnection.catalog ?? catalogs[0]?.name;

            progress.report({ message: `Loaded ${catalogs.length} catalog${catalogs.length === 1 ? '' : 's'}` });

            if (!selectedCatalog) {
              return `Schema refresh completed, but no catalogs were returned by ${driver.displayName}.`;
            }

            const schemas = await driverManager.getSchemas(activeConnection, selectedCatalog);
            const selectedSchema = activeConnection.schema ?? schemas[0]?.name;

            progress.report({
              message: `${selectedCatalog}: ${schemas.length} schema${schemas.length === 1 ? '' : 's'}`,
            });

            if (!selectedSchema) {
              return `Schema refresh completed for ${selectedCatalog}. No schemas were returned.`;
            }

            const tables = await driverManager.getTables(activeConnection, selectedCatalog, selectedSchema);
            let detail = `${selectedCatalog}.${selectedSchema}: ${tables.length} table${tables.length === 1 ? '' : 's'} or views`;

            if (tables[0]) {
              const columns = await driverManager.getColumns(
                activeConnection,
                selectedCatalog,
                selectedSchema,
                tables[0].name,
              );
              detail += `. Sample: ${tables[0].name} has ${columns.length} column${columns.length === 1 ? '' : 's'}`;
            }

            return `Schema refresh complete. ${catalogs.length} catalog${catalogs.length === 1 ? '' : 's'} available. ${detail}.`;
          },
        );

        await window.showInformationMessage(summary);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The schema refresh failed.';
        await window.showErrorMessage(`Could not refresh schema for ${activeConnection.name}. ${message}`);
      }
    }),
    commands.registerCommand(COMMANDS.focusConnections, async () => {
      await commands.executeCommand(`${VIEW_IDS.connections}.focus`);
    }),
    commands.registerCommand(COMMANDS.focusResults, async () => {
      await commands.executeCommand(`${VIEW_IDS.results}.focus`);
    }),
  ];

  return registrations;
}
