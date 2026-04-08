import { randomUUID } from 'node:crypto';

import { ProgressLocation, window } from 'vscode';

import type { ConnectionConfig, DriverHealthStatus } from '../drivers/interfaces';
import { ConnectionManager } from '../managers/connectionManager';
import { DriverManager } from '../managers/driverManager';
import { ConnectionTreeProvider } from '../providers/connectionTreeProvider';
import type { StoredConnectionConfig } from '../types/connections';
import {
  parseConnectionForm,
  toConnectionConfig,
} from './formValues';
import type {
  ConnectionFormMode,
  ConnectionFormRunActionMessage,
} from './protocol';

export interface ConnectionFormActionSession {
  readonly options: {
    readonly mode: ConnectionFormMode;
    readonly sourceConnection?: StoredConnectionConfig;
  };
  readonly existingPassword?: string;
}

export interface ConnectionFormActionResult {
  readonly message: string;
  readonly connection?: StoredConnectionConfig;
  readonly connected?: boolean;
}

export async function runConnectionFormAction(
  dependencies: {
    readonly connectionManager: ConnectionManager;
    readonly driverManager: DriverManager;
    readonly connectionTreeProvider: ConnectionTreeProvider;
  },
  session: ConnectionFormActionSession,
  message: ConnectionFormRunActionMessage,
): Promise<ConnectionFormActionResult> {
  const parsed = parseConnectionForm(message.form, session.existingPassword);
  const draft = {
    ...parsed.draft,
    // Schema scope is managed through the dedicated Select Active Schemas flow.
    // Preserve the source scope on edit/duplicate and start unscoped on create.
    activeSchemas: session.options.sourceConnection?.activeSchemas,
  };

  if (message.action === 'test') {
    const testResult = await verifyConnection(
      dependencies.driverManager,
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

  const verificationResult = await verifyConnection(
    dependencies.driverManager,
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
    connection = await dependencies.connectionManager.updateConnection(
      session.options.sourceConnection.id,
      draft,
      parsed.passwordUpdate,
    );
    await dependencies.driverManager.disconnect(session.options.sourceConnection);
  } else {
    const password =
      parsed.passwordUpdate.kind === 'set' ? parsed.passwordUpdate.value : parsed.resolvedPassword;
    connection = await dependencies.connectionManager.saveConnection({
      ...draft,
      password,
    });
  }

  let connected = false;
  if (message.action === 'saveAndConnect') {
    try {
      await dependencies.driverManager.connect(connection);
      await dependencies.connectionManager.setActiveConnection(connection.id);
      connected = true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'The connection failed after saving.';
      dependencies.connectionTreeProvider.refresh();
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

  dependencies.connectionTreeProvider.refresh();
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

async function verifyConnection(
  driverManager: DriverManager,
  connection: ConnectionConfig,
  actionLabel: string,
): Promise<DriverHealthStatus> {
  const result = await window.withProgress(
    {
      location: ProgressLocation.Notification,
      title: `Testing ${connection.name}`,
    },
    async () => driverManager.testConnection(connection),
  );

  if (!result.ok) {
    throw new Error(`Could not verify ${connection.name} before ${actionLabel}. ${result.message ?? ''}`.trim());
  }

  return result;
}
