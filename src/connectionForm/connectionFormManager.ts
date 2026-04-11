import {
  Disposable,
  ExtensionContext,
  Uri,
  ViewColumn,
  Webview,
  WebviewPanel,
  window,
} from 'vscode';

import { ConnectionManager } from '../managers/connectionManager';
import { DriverManager } from '../managers/driverManager';
import { ConnectionTreeProvider } from '../providers/connectionTreeProvider';
import type { StoredConnectionConfig } from '../types/connections';
import {
  buildInitialValues,
  buildInitializeMessage,
} from './formValues';
import { runConnectionFormAction } from './actions';
import {
  getDriverDisplayName,
  supportsConnectionForm,
} from '../drivers/descriptors';
import { getConnectionDriverIcon } from '../providers/connectionTreeIcons';
import type {
  ConnectionFormMode,
  ConnectionFormOutboundMessage,
  ConnectionFormPasswordMode,
  ConnectionFormRunActionMessage,
  ConnectionFormValues,
} from './protocol';
import { getConnectionFormHtml } from './webview';
import { isConnectionFormAction, isConnectionFormInboundMessage } from './messages';

const CONNECTION_FORM_VIEW_TYPE = 'dbeagle.connectionForm';
interface ConnectionFormLaunchOptions {
  readonly mode: ConnectionFormMode;
  readonly title: string;
  readonly description: string;
  readonly sourceConnection?: StoredConnectionConfig;
  readonly passwordMode: ConnectionFormPasswordMode;
  readonly preferredAction: 'save' | 'saveAndConnect';
  readonly hasStoredPassword: boolean;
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
      preferredAction: options.preferSaveAndConnect ? 'saveAndConnect' : 'save',
      hasStoredPassword: false,
    });
  }

  async openEdit(
    connection: StoredConnectionConfig,
    options: { readonly preferSaveAndConnect?: boolean } = {},
  ): Promise<ConnectionFormOutcome | undefined> {
    if (!supportsConnectionForm(connection.driver)) {
      await window.showErrorMessage(
        `${getDriverDisplayName(connection.driver)} connections cannot be edited in the current form yet.`,
      );
      return undefined;
    }

    const hasSavedPassword = Boolean(await this.connectionManager.getPassword(connection.id));

    return this.openSession({
      mode: 'edit',
      title: 'Edit Connection',
      description: 'Update the saved connection settings.',
      sourceConnection: connection,
      passwordMode: hasSavedPassword ? 'preserve' : 'clear',
      preferredAction: options.preferSaveAndConnect ? 'saveAndConnect' : 'save',
      hasStoredPassword: hasSavedPassword,
    });
  }

  async openDuplicate(
    connection: StoredConnectionConfig,
    options: { readonly preferSaveAndConnect?: boolean } = {},
  ): Promise<ConnectionFormOutcome | undefined> {
    if (!supportsConnectionForm(connection.driver)) {
      await window.showErrorMessage(
        `${getDriverDisplayName(connection.driver)} connections cannot be duplicated in the current form yet.`,
      );
      return undefined;
    }

    const hasSavedPassword = Boolean(await this.connectionManager.getPassword(connection.id));

    return this.openSession({
      mode: 'duplicate',
      title: 'Duplicate Connection',
      description: 'Create a new connection from these settings.',
      sourceConnection: connection,
      passwordMode: hasSavedPassword ? 'preserve' : 'clear',
      preferredAction: options.preferSaveAndConnect ? 'saveAndConnect' : 'save',
      hasStoredPassword: hasSavedPassword,
    });
  }

  private async openSession(options: ConnectionFormLaunchOptions): Promise<ConnectionFormOutcome | undefined> {
    this.closeSession(undefined);

    const existingPassword = options.sourceConnection
      ? await this.connectionManager.getPassword(options.sourceConnection.id)
      : undefined;
    const sourceConnection =
      options.sourceConnection?.driver === 'trino'
        ? {
            ...options.sourceConnection,
            settings: {
              ...options.sourceConnection.settings,
              headers: await this.connectionManager.getTrinoHeaders(options.sourceConnection.id),
            },
          }
        : options.sourceConnection;
    const initialValues = buildInitialValues(
      options.mode === 'duplicate' && sourceConnection
        ? {
            ...sourceConnection,
            name: `${sourceConnection.name} Copy`,
          }
        : sourceConnection ?? {},
      options.passwordMode,
      {
        allowUnselectedDriver: options.mode === 'create' && !options.sourceConnection,
      },
    );

    const panel = window.createWebviewPanel(
      CONNECTION_FORM_VIEW_TYPE,
      options.title,
      ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          Uri.joinPath(this.context.extensionUri, 'dist', 'webview'),
          Uri.joinPath(this.context.extensionUri, 'resources', 'icons', 'drivers'),
        ],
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
      const initializeMessage = buildInitializeMessage(session.options, session.initialValues);
      await this.postMessage(session, {
        ...initializeMessage,
        driverOptions: initializeMessage.driverOptions.map((option) => ({
          ...option,
          iconUri: session.panel.webview.asWebviewUri(
            getConnectionDriverIcon(this.context.extensionUri, option.value) as Uri,
          ).toString(),
        })),
      });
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
      void window.showErrorMessage(message);
    } finally {
      session.busy = false;
    }
  }

  private async runAction(
    session: ConnectionFormSession,
    message: ConnectionFormRunActionMessage,
  ): Promise<ActionResult> {
    return runConnectionFormAction(
      {
        connectionManager: this.connectionManager,
        driverManager: this.driverManager,
        connectionTreeProvider: this.connectionTreeProvider,
      },
      {
        options: session.options,
        existingPassword: session.existingPassword,
      },
      message,
    );
  }

  private async postMessage(session: ConnectionFormSession, message: ConnectionFormOutboundMessage): Promise<void> {
    if (session.resolved) {
      return;
    }

    await session.panel.webview.postMessage(message);
  }
}
