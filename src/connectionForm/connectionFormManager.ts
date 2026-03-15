import { randomUUID } from 'node:crypto';

import {
  Disposable,
  ExtensionContext,
  ProgressLocation,
  Uri,
  ViewColumn,
  Webview,
  WebviewPanel,
  window,
} from 'vscode';

import type { ConnectionConfig, DriverHealthStatus } from '../drivers/interfaces';
import { getDriverDisplayName } from '../drivers/interfaces';
import { ConnectionManager } from '../managers/connectionManager';
import { DriverManager } from '../managers/driverManager';
import { ConnectionTreeProvider } from '../providers/connectionTreeProvider';
import type { ConnectionDraft, ConnectionPasswordUpdate, StoredConnectionConfig } from '../types/connections';
import type {
  ConnectionFormAction,
  ConnectionFormInboundMessage,
  ConnectionFormInitializeMessage,
  ConnectionFormMode,
  ConnectionFormOutboundMessage,
  ConnectionFormPasswordMode,
  ConnectionFormPasswordOption,
  ConnectionFormRunActionMessage,
  ConnectionFormValues,
} from './protocol';

const CONNECTION_FORM_VIEW_TYPE = 'dbeagle.connectionForm';

interface ConnectionFormLaunchOptions {
  readonly mode: ConnectionFormMode;
  readonly title: string;
  readonly description: string;
  readonly sourceConnection?: StoredConnectionConfig;
  readonly passwordMode: ConnectionFormPasswordMode;
  readonly passwordOptions: readonly ConnectionFormPasswordOption[];
  readonly preferredAction: 'save' | 'saveAndConnect';
}

interface ConnectionFormSession {
  readonly panel: WebviewPanel;
  readonly options: ConnectionFormLaunchOptions;
  readonly initialValues: ConnectionFormValues;
  readonly existingPassword?: string;
  resolve: (value: ConnectionFormOutcome | undefined) => void;
  resolved: boolean;
  busy: boolean;
}

export interface ConnectionFormOutcome {
  readonly connection: StoredConnectionConfig;
  readonly connected: boolean;
}

interface ParsedConnectionForm {
  readonly draft: ConnectionDraft;
  readonly passwordUpdate: ConnectionPasswordUpdate;
  readonly resolvedPassword: string | undefined;
}

interface ActionResult {
  readonly message: string;
  readonly connection?: StoredConnectionConfig;
  readonly connected?: boolean;
}

function createNonce(): string {
  return randomUUID().replace(/-/g, '');
}

function isConnectionFormInboundMessage(value: unknown): value is ConnectionFormInboundMessage {
  return !!value && typeof value === 'object' && 'type' in value;
}

function isConnectionFormAction(value: string): value is ConnectionFormAction {
  return value === 'test' || value === 'save' || value === 'saveAndConnect';
}

function sanitizeOptionalString(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function formatRecordInput(value: Record<string, string> | undefined): string {
  if (!value) {
    return '';
  }

  return Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, recordValue]) => `${key}=${recordValue}`)
    .join('\n');
}

function parseRecordInput(label: string, value: string): Record<string, string> | undefined {
  const lines = value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return undefined;
  }

  const record: Record<string, string> = {};
  for (const line of lines) {
    const separatorIndex = line.indexOf('=');
    if (separatorIndex <= 0) {
      throw new Error(`${label} entries must use key=value format.`);
    }

    const key = line.slice(0, separatorIndex).trim();
    const entryValue = line.slice(separatorIndex + 1).trim();
    if (key.length === 0) {
      throw new Error(`${label} entries must include a key before '='.`);
    }

    record[key] = entryValue;
  }

  return record;
}

function parsePort(value: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new Error('Enter a numeric port.');
  }

  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Enter a port between 1 and 65535.');
  }

  return port;
}

function parseTimeoutSeconds(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  if (!/^\d+$/u.test(trimmed)) {
    throw new Error('Timeout must be a whole number of seconds.');
  }

  return Number(trimmed);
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

function buildPasswordOptions(
  mode: ConnectionFormMode,
  hasSavedPassword: boolean,
): readonly ConnectionFormPasswordOption[] {
  if (hasSavedPassword) {
    if (mode === 'duplicate') {
      return [
        {
          value: 'preserve',
          label: 'Copy saved password',
          description: 'Reuse the source connection password without revealing it.',
        },
        {
          value: 'set',
          label: 'Use a new password',
          description: 'Store a different password for the duplicate connection.',
        },
        {
          value: 'clear',
          label: 'No password',
          description: 'Save the duplicate without a stored password.',
        },
      ];
    }

    return [
      {
        value: 'preserve',
        label: 'Keep saved password',
        description: 'Retain the existing SecretStorage password.',
      },
      {
        value: 'set',
        label: 'Replace saved password',
        description: 'Store a new password in SecretStorage.',
      },
      {
        value: 'clear',
        label: 'Remove saved password',
        description: 'Delete the stored password.',
      },
    ];
  }

  return [
    {
      value: 'clear',
      label: 'No password',
      description: 'Leave the password unset for this connection.',
    },
    {
      value: 'set',
      label: 'Store password',
      description: 'Save a password in SecretStorage.',
    },
  ];
}

function buildInitialValues(
  connection: Partial<StoredConnectionConfig>,
  passwordMode: ConnectionFormPasswordMode,
): ConnectionFormValues {
  return {
    name: connection.name ?? '',
    driver: 'trino',
    host: connection.host ?? '',
    port: typeof connection.port === 'number' ? String(connection.port) : '8080',
    catalog: connection.catalog ?? '',
    schema: connection.schema ?? '',
    user: connection.user ?? '',
    password: '',
    passwordMode,
    ssl: connection.ssl ?? true,
    headers: formatRecordInput(connection.headers),
    properties: formatRecordInput(connection.properties),
    timeoutSeconds:
      typeof connection.timeoutSeconds === 'number' ? String(connection.timeoutSeconds) : '',
  };
}

function buildInitializeMessage(
  options: ConnectionFormLaunchOptions,
  form: ConnectionFormValues,
): ConnectionFormInitializeMessage {
  return {
    type: 'initialize',
    mode: options.mode,
    title: options.title,
    description: options.description,
    driverLabel: getDriverDisplayName('trino'),
    driverLocked: true,
    preferredAction: options.preferredAction,
    passwordOptions: options.passwordOptions,
    actionLabels: {
      test: 'Test Connection',
      save: options.mode === 'edit' ? 'Save Changes' : options.mode === 'duplicate' ? 'Save Duplicate' : 'Save Connection',
      saveAndConnect:
        options.mode === 'edit'
          ? 'Save and Connect'
          : options.mode === 'duplicate'
            ? 'Save and Connect'
            : 'Save and Connect',
    },
    form,
    advancedInitiallyExpanded:
      form.headers.trim().length > 0 || form.properties.trim().length > 0 || form.timeoutSeconds.trim().length > 0,
  };
}

export class ConnectionFormManager implements Disposable {
  private activeSession: ConnectionFormSession | undefined;

  constructor(
    private readonly context: ExtensionContext,
    private readonly connectionManager: ConnectionManager,
    private readonly driverManager: DriverManager,
    private readonly connectionTreeProvider: ConnectionTreeProvider,
  ) {}

  dispose(): void {
    this.closeSession(undefined);
  }

  async openCreate(options: { readonly preferSaveAndConnect?: boolean } = {}): Promise<ConnectionFormOutcome | undefined> {
    return this.openSession({
      mode: 'create',
      title: 'New Trino Connection',
      description: 'Configure a read-only Trino connection for DBeagle.',
      passwordMode: 'clear',
      passwordOptions: buildPasswordOptions('create', false),
      preferredAction: options.preferSaveAndConnect ? 'saveAndConnect' : 'save',
    });
  }

  async openEdit(
    connection: StoredConnectionConfig,
    options: { readonly preferSaveAndConnect?: boolean } = {},
  ): Promise<ConnectionFormOutcome | undefined> {
    const hasSavedPassword = Boolean(await this.connectionManager.getPassword(connection.id));

    return this.openSession({
      mode: 'edit',
      title: `Edit ${connection.name}`,
      description: 'Update the saved connection details and keep the password handling explicit.',
      sourceConnection: connection,
      passwordMode: hasSavedPassword ? 'preserve' : 'clear',
      passwordOptions: buildPasswordOptions('edit', hasSavedPassword),
      preferredAction: options.preferSaveAndConnect ? 'saveAndConnect' : 'save',
    });
  }

  async openDuplicate(
    connection: StoredConnectionConfig,
    options: { readonly preferSaveAndConnect?: boolean } = {},
  ): Promise<ConnectionFormOutcome | undefined> {
    const hasSavedPassword = Boolean(await this.connectionManager.getPassword(connection.id));

    return this.openSession({
      mode: 'duplicate',
      title: `Duplicate ${connection.name}`,
      description: 'Create a new saved connection using this one as a starting point.',
      sourceConnection: connection,
      passwordMode: hasSavedPassword ? 'preserve' : 'clear',
      passwordOptions: buildPasswordOptions('duplicate', hasSavedPassword),
      preferredAction: options.preferSaveAndConnect ? 'saveAndConnect' : 'save',
    });
  }

  private async openSession(options: ConnectionFormLaunchOptions): Promise<ConnectionFormOutcome | undefined> {
    this.closeSession(undefined);

    const existingPassword = options.sourceConnection
      ? await this.connectionManager.getPassword(options.sourceConnection.id)
      : undefined;
    const initialValues = buildInitialValues(
      options.mode === 'duplicate' && options.sourceConnection
        ? {
            ...options.sourceConnection,
            name: `${options.sourceConnection.name} Copy`,
          }
        : options.sourceConnection ?? {
            driver: 'trino',
            ssl: true,
          },
      options.passwordMode,
    );

    const panel = window.createWebviewPanel(
      CONNECTION_FORM_VIEW_TYPE,
      options.title,
      ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [Uri.joinPath(this.context.extensionUri, 'dist', 'webview')],
      },
    );
    panel.webview.html = this.getWebviewHtml(panel.webview);

    return new Promise<ConnectionFormOutcome | undefined>((resolve) => {
      const session: ConnectionFormSession = {
        panel,
        options,
        initialValues,
        existingPassword,
        resolve,
        resolved: false,
        busy: false,
      };

      this.activeSession = session;

      panel.onDidDispose(() => {
        if (!session.resolved) {
          session.resolved = true;
          if (this.activeSession === session) {
            this.activeSession = undefined;
          }
          resolve(undefined);
        }
      });

      panel.webview.onDidReceiveMessage((message) => {
        void this.handleMessage(session, message);
      });
    });
  }

  private closeSession(value: ConnectionFormOutcome | undefined): void {
    const session = this.activeSession;
    if (!session || session.resolved) {
      return;
    }

    session.resolved = true;
    this.activeSession = undefined;
    session.resolve(value);
    session.panel.dispose();
  }

  private getWebviewHtml(webview: Webview): string {
    const nonce = createNonce();
    const scriptUri = webview.asWebviewUri(Uri.joinPath(this.context.extensionUri, 'dist', 'webview', 'connection.js'));

    return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DBeagle Connection</title>
  </head>
  <body>
    <div id="app"></div>
    <script nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
  }

  private async handleMessage(session: ConnectionFormSession, rawMessage: unknown): Promise<void> {
    if (!isConnectionFormInboundMessage(rawMessage)) {
      return;
    }

    if (rawMessage.type === 'ready') {
      await this.postMessage(session, buildInitializeMessage(session.options, session.initialValues));
      return;
    }

    if (rawMessage.type !== 'runAction' || !isConnectionFormAction(rawMessage.action) || session.busy) {
      return;
    }

    session.busy = true;
    await this.postMessage(session, {
      type: 'actionState',
      action: rawMessage.action,
      status: 'running',
      message:
        rawMessage.action === 'test'
          ? 'Testing connection settings...'
          : rawMessage.action === 'saveAndConnect'
            ? 'Testing, saving, and connecting...'
            : 'Testing and saving connection...',
    });

    try {
      const result = await this.runAction(session, rawMessage);
      if (rawMessage.action === 'test') {
        await this.postMessage(session, {
          type: 'actionState',
          action: rawMessage.action,
          status: 'success',
          message: result.message,
        });
      } else if (result.connection) {
        this.closeSession({
          connection: result.connection,
          connected: result.connected ?? false,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The connection action failed.';
      await this.postMessage(session, {
        type: 'actionState',
        action: rawMessage.action,
        status: 'error',
        message,
      });
      await window.showErrorMessage(message);
    } finally {
      session.busy = false;
    }
  }

  private async runAction(
    session: ConnectionFormSession,
    message: ConnectionFormRunActionMessage,
  ): Promise<ActionResult> {
    const parsed = this.parseFormValues(session, message.form);

    if (message.action === 'test') {
      const testResult = await this.verifyConnection(
        toConnectionConfig(
          session.options.sourceConnection?.id ?? randomUUID(),
          parsed.draft,
          parsed.resolvedPassword,
        ),
        'testing',
      );
      return {
        message: testResult.message ?? `${parsed.draft.name} is reachable.`,
      };
    }

    const verificationResult = await this.verifyConnection(
      toConnectionConfig(
        session.options.sourceConnection?.id ?? randomUUID(),
        parsed.draft,
        parsed.resolvedPassword,
      ),
      message.action === 'saveAndConnect' ? 'saving and connecting' : 'saving',
    );

    if (!verificationResult.ok) {
      throw new Error(verificationResult.message ?? 'The connection test failed.');
    }

    let connection: StoredConnectionConfig;
    if (session.options.mode === 'edit' && session.options.sourceConnection) {
      connection = await this.connectionManager.updateConnection(
        session.options.sourceConnection.id,
        parsed.draft,
        parsed.passwordUpdate,
      );
      await this.driverManager.disconnect(session.options.sourceConnection);
    } else {
      const password =
        parsed.passwordUpdate.kind === 'set' ? parsed.passwordUpdate.value : parsed.resolvedPassword;
      connection = await this.connectionManager.saveConnection({
        ...parsed.draft,
        password,
      });
    }

    let connected = false;
    if (message.action === 'saveAndConnect') {
      try {
        await this.driverManager.connect(connection);
        await this.connectionManager.setActiveConnection(connection.id);
        connected = true;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'The connection failed after saving.';
        this.connectionTreeProvider.refresh();
        await window.showWarningMessage(
          `Saved ${connection.name}, but automatic connect failed. ${errorMessage}`,
        );
        return {
          message: `Saved ${connection.name}, but automatic connect failed.`,
          connection,
          connected: false,
        };
      }
    }

    this.connectionTreeProvider.refresh();
    await window.showInformationMessage(
      connected
        ? `Tested, saved, and connected ${connection.name}.`
        : session.options.mode === 'edit'
          ? `Tested and updated connection ${connection.name}.`
          : session.options.mode === 'duplicate'
            ? `Tested and duplicated connection as ${connection.name}.`
            : `Tested and saved connection ${connection.name}.`,
    );

    return {
      message: connected ? `Connected to ${connection.name}.` : `Saved ${connection.name}.`,
      connection,
      connected,
    };
  }

  private parseFormValues(session: ConnectionFormSession, form: ConnectionFormValues): ParsedConnectionForm {
    const name = form.name.trim();
    if (name.length === 0) {
      throw new Error('A connection name is required.');
    }

    const host = form.host.trim();
    if (host.length === 0) {
      throw new Error('A host is required.');
    }

    const passwordMode = form.passwordMode;
    const typedPassword = form.password.trim();

    let passwordUpdate: ConnectionPasswordUpdate;
    let resolvedPassword: string | undefined;
    switch (passwordMode) {
      case 'preserve':
        passwordUpdate = { kind: 'preserve' };
        resolvedPassword = session.existingPassword;
        break;
      case 'set':
        if (typedPassword.length === 0) {
          throw new Error('Enter a password or choose a password option that does not store one.');
        }
        passwordUpdate = { kind: 'set', value: typedPassword };
        resolvedPassword = typedPassword;
        break;
      case 'clear':
        passwordUpdate = { kind: 'clear' };
        resolvedPassword = undefined;
        break;
      default:
        throw new Error('Choose how the password should be handled.');
    }

    return {
      draft: {
        name,
        driver: 'trino',
        host,
        port: parsePort(form.port),
        catalog: sanitizeOptionalString(form.catalog),
        schema: sanitizeOptionalString(form.schema),
        user: sanitizeOptionalString(form.user),
        ssl: form.ssl,
        headers: parseRecordInput('Header', form.headers),
        properties: parseRecordInput('Session property', form.properties),
        timeoutSeconds: parseTimeoutSeconds(form.timeoutSeconds),
      },
      passwordUpdate,
      resolvedPassword,
    };
  }

  private async verifyConnection(
    connection: ConnectionConfig,
    actionLabel: string,
  ): Promise<DriverHealthStatus> {
    const result = await window.withProgress(
      {
        location: ProgressLocation.Notification,
        title: `Testing ${connection.name}`,
      },
      async () => this.driverManager.testConnection(connection),
    );

    if (!result.ok) {
      throw new Error(`Could not verify ${connection.name} before ${actionLabel}. ${result.message ?? ''}`.trim());
    }

    return result;
  }

  private async postMessage(session: ConnectionFormSession, message: ConnectionFormOutboundMessage): Promise<void> {
    if (session.resolved) {
      return;
    }

    await session.panel.webview.postMessage(message);
  }
}
