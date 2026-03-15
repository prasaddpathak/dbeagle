import { randomUUID } from 'node:crypto';

import {
  commands,
  InputBoxValidationMessage,
  ProgressLocation,
  TextDocument,
  TextEditor,
  window,
} from 'vscode';

import { getConfiguration } from './config';
import { COMMANDS, VIEW_IDS } from './constants';
import { DriverResultIngestor } from './drivers/resultIngestor';
import type { ConnectionConfig } from './drivers/interfaces';
import { getDriverDisplayName } from './drivers/interfaces';
import { ConnectionManager } from './managers/connectionManager';
import { DriverManager } from './managers/driverManager';
import type { NativeBinding } from './native/nativeBinding';
import { ConnectionTreeProvider } from './providers/connectionTreeProvider';
import { getSqlParserBinding } from './sql/sqlParser';
import {
  ConnectionDraft,
  ConnectionPasswordUpdate,
  StoredConnectionConfig,
} from './types/connections';

interface PromptForTextOptions {
  readonly value?: string;
  readonly password?: boolean;
  readonly validateInput?: (value: string) => string | InputBoxValidationMessage | undefined;
}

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

function getActiveSqlText(editor: TextEditor | undefined, executeOnSelection: boolean): string | undefined {
  if (!editor) {
    return undefined;
  }

  const { document, selection } = editor;
  const selectedText = document.getText(selection).trim();
  if (executeOnSelection && selectedText.length > 0) {
    return selectedText;
  }

  const fullText = document.getText().trim();
  return fullText.length > 0 ? fullText : undefined;
}

function isLikelySqlDocument(document: TextDocument): boolean {
  return ['sql', 'trino', 'postgres'].includes(document.languageId);
}

function validatePort(value: string): string | undefined {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return 'Enter a numeric port.';
  }

  const port = Number(trimmed);
  if (port < 1 || port > 65535) {
    return 'Enter a port between 1 and 65535.';
  }

  return undefined;
}

function toConnectionConfig(
  connectionId: string,
  draft: ConnectionDraft,
  password: string | undefined,
): ConnectionConfig {
  return {
    id: connectionId,
    name: draft.name,
    driver: draft.driver,
    host: draft.host,
    port: draft.port,
    catalog: draft.catalog,
    schema: draft.schema,
    user: draft.user,
    password,
    ssl: draft.ssl,
    properties: draft.properties,
    headers: draft.headers,
    timeoutSeconds: draft.timeoutSeconds,
  };
}

async function verifyConnectionBeforePersistence(
  driverManager: DriverManager,
  connection: ConnectionConfig,
  action: 'saving' | 'updating' | 'duplicating',
): Promise<boolean> {
  try {
    const testResult = await window.withProgress(
      {
        location: ProgressLocation.Notification,
        title: `Testing ${connection.name}`,
      },
      async () => driverManager.testConnection(connection),
    );
    if (!testResult.ok) {
      await window.showErrorMessage(
        `Could not verify ${connection.name} before ${action}. ${testResult.message ?? ''}`.trim(),
      );
      return false;
    }

    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The connection test failed.';
    await window.showErrorMessage(`Could not verify ${connection.name} before ${action}. ${message}`);
    return false;
  }
}

async function promptForText(
  prompt: string,
  placeHolder: string,
  options: PromptForTextOptions = {},
): Promise<string | undefined> {
  return window.showInputBox({
    prompt,
    placeHolder,
    value: options.value,
    password: options.password,
    ignoreFocusOut: true,
    validateInput: options.validateInput,
  });
}

async function promptForOptionalText(
  prompt: string,
  placeHolder: string,
  initialValue?: string,
): Promise<string | undefined> {
  const value = await window.showInputBox({
    prompt,
    placeHolder,
    value: initialValue,
    ignoreFocusOut: true,
  });

  return value?.trim().length ? value.trim() : undefined;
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

async function promptForConnectionDraft(
  seed: Partial<ConnectionDraft> = {},
  options: {
    readonly includePassword?: boolean;
  } = {},
): Promise<ConnectionDraft | undefined> {
  const driverLabel = seed.driver ? getDriverDisplayName(seed.driver) : 'Trino';
  const name = await promptForText(
    'Connection name',
    `Local ${driverLabel}`,
    {
      value: seed.name,
      validateInput: (value) => (value.trim().length === 0 ? 'A connection name is required.' : undefined),
    },
  );
  if (!name) {
    return undefined;
  }

  const host = await promptForText(
    `${driverLabel} host`,
    'trino.example.com',
    {
      value: seed.host,
      validateInput: (value) => (value.trim().length === 0 ? 'A host is required.' : undefined),
    },
  );
  if (!host) {
    return undefined;
  }

  const portRaw = await promptForText(
    `${driverLabel} port`,
    '8080',
    {
      value: typeof seed.port === 'number' ? String(seed.port) : undefined,
      validateInput: validatePort,
    },
  );
  if (!portRaw) {
    return undefined;
  }

  const catalog = await promptForOptionalText('Default catalog (optional)', 'system', seed.catalog);
  const schema = await promptForOptionalText('Default schema (optional)', 'information_schema', seed.schema);
  const user = await promptForOptionalText('User (optional)', 'analytics', seed.user);
  const password =
    options.includePassword === false
      ? undefined
      : await promptForText('Password (stored in SecretStorage, optional)', '', {
          password: true,
        });
  const sslChoice = await window.showQuickPick(
    [
      {
        label: 'Yes',
        description: 'Connect using HTTPS / SSL',
        ssl: true,
        picked: seed.ssl === true,
      },
      {
        label: 'No',
        description: 'Connect over plain HTTP',
        ssl: false,
        picked: seed.ssl !== true,
      },
    ],
    {
      title: 'Use SSL?',
      ignoreFocusOut: true,
    },
  );

  if (!sslChoice) {
    return undefined;
  }

  return {
    name: name.trim(),
    driver: 'trino',
    host: host.trim(),
    port: Number(portRaw),
    catalog,
    schema,
    user,
    password: password?.trim() || undefined,
    ssl: sslChoice.ssl,
    properties: seed.properties,
    headers: seed.headers,
    timeoutSeconds: seed.timeoutSeconds,
  };
}

async function promptForPasswordUpdate(hasSavedPassword: boolean): Promise<ConnectionPasswordUpdate | undefined> {
  const choice = await window.showQuickPick(
    hasSavedPassword
      ? [
          {
            label: 'Keep saved password',
            description: 'Retain the existing SecretStorage password',
            action: 'preserve' as const,
          },
          {
            label: 'Replace saved password',
            description: 'Store a new password in SecretStorage',
            action: 'set' as const,
          },
          {
            label: 'Remove saved password',
            description: 'Delete the stored password',
            action: 'clear' as const,
          },
        ]
      : [
          {
            label: 'Leave password blank',
            description: 'Do not store a password for this connection',
            action: 'preserve' as const,
          },
          {
            label: 'Add password',
            description: 'Store a password in SecretStorage',
            action: 'set' as const,
          },
        ],
    {
      title: 'Password handling',
      ignoreFocusOut: true,
    },
  );

  if (!choice) {
    return undefined;
  }

  if (choice.action === 'preserve') {
    return { kind: 'preserve' };
  }

  if (choice.action === 'clear') {
    return { kind: 'clear' };
  }

  const password = await promptForText(
    'Password (stored in SecretStorage)',
    hasSavedPassword ? 'Leave blank to remove the saved password' : 'Leave blank to keep no password stored',
    {
      password: true,
    },
  );
  if (password === undefined) {
    return undefined;
  }

  const trimmedPassword = password.trim();
  if (trimmedPassword.length === 0) {
    return hasSavedPassword ? { kind: 'clear' } : { kind: 'preserve' };
  }

  return { kind: 'set', value: trimmedPassword };
}

async function chooseConnection(
  connectionManager: ConnectionManager,
  driverManager: DriverManager,
): Promise<StoredConnectionConfig | 'create' | undefined> {
  const connections = connectionManager.getConnections();

  if (connections.length === 0) {
    return 'create';
  }

  const selection = await window.showQuickPick(
    [
      ...connections.map((connection) => ({
        label: connection.name,
        description: `${connection.host}:${connection.port}`,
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

  if (connections.length === 0) {
    await window.showInformationMessage('No saved DBeagle connections yet.');
    return undefined;
  }

  const selection = await window.showQuickPick(
    connections.map((connection) => ({
      label: connection.name,
      description: `${connection.host}:${connection.port}`,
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

async function createConnection(
  connectionManager: ConnectionManager,
  driverManager: DriverManager,
): Promise<StoredConnectionConfig | undefined> {
  const draft = await promptForConnectionDraft({}, { includePassword: true });
  if (!draft) {
    return undefined;
  }

  const canSave = await verifyConnectionBeforePersistence(
    driverManager,
    toConnectionConfig(randomUUID(), draft, draft.password),
    'saving',
  );
  if (!canSave) {
    return undefined;
  }

  return connectionManager.saveConnection(draft);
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
  await window.showInformationMessage(`Connected to ${connection.name}. ${securityHint}`);
}

export function registerCommands(
  connectionManager: ConnectionManager,
  driverManager: DriverManager,
  connectionTreeProvider: ConnectionTreeProvider,
  nativeBinding: NativeBinding,
) {
  const registrations = [
    commands.registerCommand(COMMANDS.addConnection, async () => {
      const connection = await createConnection(connectionManager, driverManager);
      if (!connection) {
        return;
      }

      connectionTreeProvider.refresh();
      await window.showInformationMessage(`Tested and saved connection ${connection.name}.`);
    }),
    commands.registerCommand(COMMANDS.connect, async (value?: unknown) => {
      const selected = isConnectionSelectionArg(value)
        ? connectionManager.getConnection(value.connectionId)
        : await chooseConnection(connectionManager, driverManager);
      if (!selected) {
        return;
      }

      const connection =
        selected === 'create' ? await createConnection(connectionManager, driverManager) : selected;

      if (!connection) {
        return;
      }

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

      const draft = await promptForConnectionDraft(
        {
          ...connection,
          password: undefined,
        },
        { includePassword: false },
      );
      if (!draft) {
        return;
      }

      const hasSavedPassword = Boolean(await connectionManager.getPassword(connection.id));
      const passwordUpdate = await promptForPasswordUpdate(hasSavedPassword);
      if (!passwordUpdate) {
        return;
      }

      try {
        const preservedPassword =
          passwordUpdate.kind === 'preserve'
            ? await connectionManager.getPassword(connection.id)
            : passwordUpdate.kind === 'set'
              ? passwordUpdate.value
              : undefined;
        const canUpdate = await verifyConnectionBeforePersistence(
          driverManager,
          toConnectionConfig(connection.id, draft, preservedPassword),
          'updating',
        );
        if (!canUpdate) {
          return;
        }

        const updatedConnection = await connectionManager.updateConnection(connection.id, draft, passwordUpdate);
        await driverManager.disconnect(connection);
        connectionTreeProvider.refresh();
        await window.showInformationMessage(`Tested and updated connection ${updatedConnection.name}.`);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The selected connection is no longer available.';
        await window.showErrorMessage(`Could not update the connection. ${message}`);
      }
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

      const draft = await promptForConnectionDraft(
        {
          ...connection,
          name: `${connection.name} Copy`,
          password: undefined,
        },
        { includePassword: false },
      );
      if (!draft) {
        return;
      }

      const duplicateDraft = {
        ...draft,
        password: await connectionManager.getPassword(connection.id),
      };
      const canDuplicate = await verifyConnectionBeforePersistence(
        driverManager,
        toConnectionConfig(randomUUID(), duplicateDraft, duplicateDraft.password),
        'duplicating',
      );
      if (!canDuplicate) {
        return;
      }

      const duplicatedConnection = await connectionManager.saveConnection(duplicateDraft);
      connectionTreeProvider.refresh();
      await window.showInformationMessage(`Tested and duplicated connection as ${duplicatedConnection.name}.`);
    }),
    commands.registerCommand(COMMANDS.runQuery, async () => {
      const editor = window.activeTextEditor;
      const configuration = getConfiguration();
      const sql = getActiveSqlText(editor, configuration.executeOnSelection);
      const activeConnection = connectionManager.getActiveConnection();

      if (!editor || !isLikelySqlDocument(editor.document)) {
        await window.showWarningMessage('Open a SQL editor before running a DBeagle query.');
        return;
      }

      if (!activeConnection) {
        await window.showWarningMessage('Connect to a database before running a DBeagle query.');
        return;
      }

      if (!sql) {
        await window.showWarningMessage('There is no SQL to run in the active editor.');
        return;
      }

      if (configuration.blockMutations) {
        const readOnlyCheck = getSqlParserBinding().checkReadOnly(sql, 'trino');
        if (!readOnlyCheck.readOnly) {
          const blockedStatement = readOnlyCheck.statements.find((statement) => !statement.readOnly);
          const reason = blockedStatement?.reason ?? 'Mutating SQL is blocked while DBeagle is read-only.';
          await window.showErrorMessage(reason);
          return;
        }
      }

      const driver = driverManager.getDriver(activeConnection);
      if (!driver) {
        await window.showErrorMessage(
          `No runtime driver is registered for ${driverManager.getDriverDisplayName(activeConnection.driver)}.`,
        );
        return;
      }

      const abortController = new AbortController();
      const streamRequest = driverManager.createStreamQueryRequest(sql, {
        pageSize: configuration.resultGridPageSize,
        timeoutSeconds: activeConnection.timeoutSeconds ?? configuration.queryTimeoutSeconds,
        abortSignal: abortController.signal,
      });
      const ingestor = new DriverResultIngestor(nativeBinding);
      let lastRowCount = 0;
      let lastPageCount = 0;
      let firstPagePreview = 'No rows returned.';
      let executionTimeMs: number | undefined;

      try {
        await window.withProgress(
          {
            location: ProgressLocation.Notification,
            title: `Running query on ${activeConnection.name}`,
            cancellable: driver.features.supportsCancellation,
          },
          async (progress, token) => {
            token.onCancellationRequested(() => {
              abortController.abort();
            });

            for await (const page of driverManager.stream(activeConnection, streamRequest)) {
              ingestor.appendPage(page);
              lastRowCount += page.rows.length;
              lastPageCount += 1;
              executionTimeMs = page.stats?.executionTimeMs ?? executionTimeMs;

              if (lastPageCount === 1) {
                firstPagePreview = formatPreview(page.rows, page.columns);
              }

              progress.report({
                message: `${lastRowCount} rows streamed into Rust across ${lastPageCount} page${lastPageCount === 1 ? '' : 's'}`,
              });
            }

            ingestor.finalize();
          },
        );
      } catch (error) {
        ingestor.finalize();
        const message = error instanceof Error ? error.message : 'The query execution failed.';
        if (abortController.signal.aborted || message.includes('cancelled')) {
          await window.showWarningMessage(`Cancelled the query for ${activeConnection.name}.`);
          return;
        }

        await window.showErrorMessage(`Query failed for ${activeConnection.name}. ${message}`);
        return;
      }

      const preview = firstPagePreview.length > 400 ? `${firstPagePreview.slice(0, 397)}...` : firstPagePreview;
      await window.showInformationMessage(
        `Query complete. Streamed ${lastRowCount} row${lastRowCount === 1 ? '' : 's'} in ${formatDuration(executionTimeMs)}.\n\n${preview}`,
      );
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
      connectionTreeProvider.refresh(targetConnectionId);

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
  ];

  return registrations;
}
