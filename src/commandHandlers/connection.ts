import { commands, window } from 'vscode';

import { COMMANDS } from '../constants';
import { chooseConnection, connectToConnection, resolveConnection, withConnectionProgress, isConnectionSelectionArg } from './helpers';
import type { CommandRegistrationDependencies, CommandRegistrations } from './types';

const CONNECT_COMMAND_IDS = [
  COMMANDS.connect,
  COMMANDS.connectToolbar,
  COMMANDS.connectToolbarTrino,
  COMMANDS.connectToolbarPostgres,
  COMMANDS.connectToolbarMySql,
  COMMANDS.connectToolbarMssql,
  COMMANDS.connectToolbarVertica,
] as const;

export function registerConnectionCommands(
  dependencies: CommandRegistrationDependencies,
): CommandRegistrations {
  const {
    connectionFormManager,
    connectionManager,
    connectionTreeProvider,
    driverManager,
  } = dependencies;

  return [
    commands.registerCommand(COMMANDS.addConnection, async () => {
      await connectionFormManager.openCreate();
    }),
    ...CONNECT_COMMAND_IDS.map((commandId) =>
      commands.registerCommand(commandId, async (value?: unknown) => {
        const selected = isConnectionSelectionArg(value)
          ? connectionManager.getConnection(value.connectionId)
          : await chooseConnection(dependencies);
        if (!selected) {
          return;
        }

        if (selected === 'create') {
          await connectionFormManager.openCreate({ preferSaveAndConnect: true });
          return;
        }

        const connection = selected;

        try {
          await withConnectionProgress(`Connecting to ${connection.name}`, async () => {
            await connectToConnection(dependencies, connection);
          });
        } catch (error) {
          const message =
            error instanceof Error
              ? error.message
              : `The ${driverManager.getDriverDisplayName(connection.driver)} connection failed.`;
          await window.showErrorMessage(`Could not connect to ${connection.name}. ${message}`);
        }
      }),
    ),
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
      const connection = await resolveConnection(dependencies, value, 'Select a connection to edit');
      if (!connection) {
        return;
      }

      await connectionFormManager.openEdit(connection);
    }),
    commands.registerCommand(COMMANDS.removeConnection, async (value?: unknown) => {
      const connection = await resolveConnection(dependencies, value, 'Select a connection to remove');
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
      const connection = await resolveConnection(dependencies, value, 'Select a connection to duplicate');
      if (!connection) {
        return;
      }

      await connectionFormManager.openDuplicate(connection);
    }),
  ];
}
