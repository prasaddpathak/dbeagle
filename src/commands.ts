import {
  commands,
  InputBoxValidationMessage,
  TextDocument,
  TextEditor,
  window,
} from 'vscode';

import { getConfiguration } from './config';
import { COMMANDS, VIEW_IDS } from './constants';
import { getDriverDisplayName } from './drivers/interfaces';
import { ConnectionManager } from './managers/connectionManager';
import { DriverManager } from './managers/driverManager';
import { ConnectionTreeProvider } from './providers/connectionTreeProvider';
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
): Promise<StoredConnectionConfig | undefined> {
  const draft = await promptForConnectionDraft({}, { includePassword: true });
  if (!draft) {
    return undefined;
  }

  return connectionManager.saveConnection(draft);
}

async function connectToConnection(
  connectionManager: ConnectionManager,
  connectionTreeProvider: ConnectionTreeProvider,
  connection: StoredConnectionConfig,
): Promise<void> {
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
) {
  const registrations = [
    commands.registerCommand(COMMANDS.addConnection, async () => {
      const connection = await createConnection(connectionManager);
      if (!connection) {
        return;
      }

      connectionTreeProvider.refresh();
      await window.showInformationMessage(`Saved connection ${connection.name}.`);
    }),
    commands.registerCommand(COMMANDS.connect, async (value?: unknown) => {
      const selected = isConnectionSelectionArg(value)
        ? connectionManager.getConnection(value.connectionId)
        : await chooseConnection(connectionManager, driverManager);
      if (!selected) {
        return;
      }

      const connection =
        selected === 'create' ? await createConnection(connectionManager) : selected;

      if (!connection) {
        return;
      }

      await connectToConnection(connectionManager, connectionTreeProvider, connection);
    }),
    commands.registerCommand(COMMANDS.disconnect, async () => {
      const activeConnection = connectionManager.getActiveConnection();
      if (!activeConnection) {
        await window.showInformationMessage('No active DBeagle connection to disconnect.');
        return;
      }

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
        const updatedConnection = await connectionManager.updateConnection(connection.id, draft, passwordUpdate);
        connectionTreeProvider.refresh();
        await window.showInformationMessage(`Updated connection ${updatedConnection.name}.`);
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

      const duplicatedConnection = await connectionManager.saveConnection({
        ...draft,
        password: await connectionManager.getPassword(connection.id),
      });
      connectionTreeProvider.refresh();
      await window.showInformationMessage(`Duplicated connection as ${duplicatedConnection.name}.`);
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

      const streamRequest = driverManager.createStreamQueryRequest(sql, {
        pageSize: configuration.resultGridPageSize,
        timeoutSeconds: activeConnection.timeoutSeconds ?? configuration.queryTimeoutSeconds,
      });
      const preview = sql.length > 160 ? `${sql.slice(0, 157)}...` : sql;
      const driver = driverManager.getDriver(activeConnection);
      if (!driver) {
        await window.showInformationMessage(
          `Driver abstraction ready for ${driverManager.getDriverDisplayName(activeConnection.driver)}, but the runtime driver is not registered yet. Phase 1.6 will wire streaming execution.\n\n${preview}`,
        );
        return;
      }

      await window.showInformationMessage(
        `Prepared a ${streamRequest.kind} query for ${activeConnection.name} with page size ${streamRequest.pageSize}. Next step: hand it to the ${driver.displayName} driver.\n\n${preview}`,
      );
    }),
    commands.registerCommand(COMMANDS.refreshSchema, async () => {
      connectionTreeProvider.refresh();

      const activeConnection = connectionManager.getActiveConnection();
      if (!activeConnection) {
        await window.showInformationMessage(
          'Schema refresh scaffolded. Connect to a database to route metadata queries through the driver layer in phase 1.6.',
        );
        return;
      }

      const metadataRequest = driverManager.createBoundedQueryRequest(
        'select 1',
        {
          rowLimit: 1,
          purpose: 'metadata',
          timeoutSeconds: activeConnection.timeoutSeconds ?? getConfiguration().queryTimeoutSeconds,
        },
      );
      await window.showInformationMessage(
        `Schema refresh will use ${metadataRequest.kind} metadata queries through the ${driverManager.getDriverDisplayName(activeConnection.driver)} driver once phase 1.6 lands.`,
      );
    }),
    commands.registerCommand(COMMANDS.focusConnections, async () => {
      await commands.executeCommand(`${VIEW_IDS.connections}.focus`);
    }),
  ];

  return registrations;
}
