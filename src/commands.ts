import {
  commands,
  InputBoxValidationMessage,
  TextDocument,
  TextEditor,
  window,
} from 'vscode';

import { getConfiguration } from './config';
import { COMMANDS, VIEW_IDS } from './constants';
import { ConnectionManager } from './managers/connectionManager';
import { ConnectionTreeProvider } from './providers/connectionTreeProvider';
import { ConnectionDraft, StoredConnectionConfig } from './types/connections';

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
  validateInput?: (value: string) => string | InputBoxValidationMessage | undefined,
): Promise<string | undefined> {
  return window.showInputBox({
    prompt,
    placeHolder,
    ignoreFocusOut: true,
    validateInput,
  });
}

async function promptForOptionalText(prompt: string, placeHolder: string): Promise<string | undefined> {
  const value = await window.showInputBox({
    prompt,
    placeHolder,
    ignoreFocusOut: true,
  });

  return value?.trim().length ? value.trim() : undefined;
}

async function createConnectionDraft(): Promise<ConnectionDraft | undefined> {
  const name = await promptForText(
    'Connection name',
    'Local Trino',
    (value) => (value.trim().length === 0 ? 'A connection name is required.' : undefined),
  );
  if (!name) {
    return undefined;
  }

  const host = await promptForText(
    'Trino host',
    'trino.example.com',
    (value) => (value.trim().length === 0 ? 'A host is required.' : undefined),
  );
  if (!host) {
    return undefined;
  }

  const portRaw = await promptForText(
    'Trino port',
    '8080',
    validatePort,
  );
  if (!portRaw) {
    return undefined;
  }

  const catalog = await promptForOptionalText('Default catalog (optional)', 'system');
  const schema = await promptForOptionalText('Default schema (optional)', 'information_schema');
  const user = await promptForOptionalText('User (optional)', 'analytics');
  const password = await window.showInputBox({
    prompt: 'Password (stored in SecretStorage, optional)',
    password: true,
    ignoreFocusOut: true,
  });
  const sslChoice = await window.showQuickPick(
    [
      {
        label: 'Yes',
        description: 'Connect using HTTPS / SSL',
        ssl: true,
      },
      {
        label: 'No',
        description: 'Connect over plain HTTP',
        ssl: false,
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
  };
}

async function chooseConnection(
  connectionManager: ConnectionManager,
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
        detail: connection.catalog ? `Catalog: ${connection.catalog}` : 'Saved Trino connection',
        connection,
      })),
      {
        label: 'Add new Trino connection',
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

export function registerCommands(
  connectionManager: ConnectionManager,
  connectionTreeProvider: ConnectionTreeProvider,
) {
  const registrations = [
    commands.registerCommand(COMMANDS.connect, async () => {
      const selected = await chooseConnection(connectionManager);
      if (!selected) {
        return;
      }

      const connection =
        selected === 'create' ? await (async () => {
          const draft = await createConnectionDraft();
          if (!draft) {
            return undefined;
          }

          return connectionManager.saveConnection(draft);
        })() : selected;

      if (!connection) {
        return;
      }

      await connectionManager.setActiveConnection(connection.id);
      connectionTreeProvider.refresh();

      const passwordState = await connectionManager.getPassword(connection.id);
      const securityHint = passwordState ? 'Password available in SecretStorage.' : 'No password stored.';
      await window.showInformationMessage(`Connected to ${connection.name}. ${securityHint}`);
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
        await window.showWarningMessage('Connect to Trino before running a DBeagle query.');
        return;
      }

      if (!sql) {
        await window.showWarningMessage('There is no SQL to run in the active editor.');
        return;
      }

      const preview = sql.length > 160 ? `${sql.slice(0, 157)}...` : sql;
      await window.showInformationMessage(
        `Query pipeline scaffold ready for ${activeConnection.name}. Next step: wire Trino streaming execution.\n\n${preview}`,
      );
    }),
    commands.registerCommand(COMMANDS.refreshSchema, async () => {
      connectionTreeProvider.refresh();
      await window.showInformationMessage('Schema refresh scaffolded. Metadata loading lands in the upcoming driver phase.');
    }),
    commands.registerCommand(COMMANDS.focusConnections, async () => {
      await commands.executeCommand(`${VIEW_IDS.connections}.focus`);
    }),
  ];

  return registrations;
}
