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
import { ConnectionManager } from '../managers/connectionManager';
import { DriverManager } from '../managers/driverManager';
import { ConnectionTreeProvider } from '../providers/connectionTreeProvider';
import type { StoredConnectionConfig } from '../types/connections';
import {
  buildInitialValues,
  buildInitializeMessage,
  buildPasswordOptions,
  parseConnectionForm,
  type ParsedConnectionForm,
  toConnectionConfig,
} from './formValues';
import type {
  ConnectionFormAction,
  ConnectionFormInboundMessage,
  ConnectionFormMode,
  ConnectionFormOutboundMessage,
  ConnectionFormPasswordMode,
  ConnectionFormPasswordOption,
  ConnectionFormRunActionMessage,
  ConnectionFormValues,
} from './protocol';
import { getConnectionFormHtml } from './webview';

const CONNECTION_FORM_VIEW_TYPE = 'dbeagle.connectionForm';
const CONNECTION_FORM_ACTIONS: ReadonlySet<ConnectionFormAction> = new Set([
  'test',
  'save',
  'saveAndConnect',
]);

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

interface ActionResult {
  readonly message: string;
  readonly connection?: StoredConnectionConfig;
  readonly connected?: boolean;
}

function isConnectionFormInboundMessage(value: unknown): value is ConnectionFormInboundMessage {
  return !!value && typeof value === 'object' && 'type' in value;
}

function isConnectionFormAction(value: string): value is ConnectionFormAction {
  return CONNECTION_FORM_ACTIONS.has(value as ConnectionFormAction);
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
      title: 'New Connection',
      description: 'Configure connection settings.',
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
      title: 'Edit Connection',
      description: 'Update the saved connection settings.',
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
      title: 'Duplicate Connection',
      description: 'Create a new connection from these settings.',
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
    return getConnectionFormHtml(this.context, webview);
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
    const draft = {
      ...parsed.draft,
      // Schema scope is managed through the dedicated Select Active Schemas flow.
      // Preserve the source scope on edit/duplicate and start unscoped on create.
      activeSchemas: session.options.sourceConnection?.activeSchemas,
    };

    if (message.action === 'test') {
      const testResult = await this.verifyConnection(
        toConnectionConfig(
          session.options.sourceConnection?.id ?? randomUUID(),
          draft,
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
        draft,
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
        draft,
        parsed.passwordUpdate,
      );
      await this.driverManager.disconnect(session.options.sourceConnection);
    } else {
      const password =
        parsed.passwordUpdate.kind === 'set' ? parsed.passwordUpdate.value : parsed.resolvedPassword;
      connection = await this.connectionManager.saveConnection({
        ...draft,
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
        void window.showWarningMessage(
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
    void window.showInformationMessage(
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
    return parseConnectionForm(form, session.existingPassword);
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
