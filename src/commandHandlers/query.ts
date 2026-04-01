import { commands, window } from 'vscode';

import { getConfiguration } from '../config';
import { COMMANDS, VIEW_IDS } from '../constants';
import { isLikelySqlDocument } from './helpers';
import type { CommandRegistrationDependencies, CommandRegistrations } from './types';

export function registerQueryCommands(
  dependencies: CommandRegistrationDependencies,
): CommandRegistrations {
  const { connectionManager, queryExecutionManager, queryParametersManager, resultViewManager } = dependencies;

  return [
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
    commands.registerCommand(COMMANDS.clearQueryParameters, async () => {
      const editor = window.activeTextEditor;
      if (!editor || !isLikelySqlDocument(editor.document)) {
        await window.showWarningMessage('Open a SQL editor before clearing DBeagle query parameters.');
        return;
      }

      await queryParametersManager.clearVisibleParameters(editor);
    }),
    commands.registerCommand(COMMANDS.focusParameters, async () => {
      await queryParametersManager.focusView();
    }),
    commands.registerCommand(COMMANDS.detachResults, async () => {
      await resultViewManager.detachActiveSession(getConfiguration());
    }),
    commands.registerCommand(COMMANDS.focusResults, async () => {
      await commands.executeCommand(`${VIEW_IDS.results}.focus`);
    }),
  ];
}
