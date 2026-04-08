import { commands, Disposable, window } from 'vscode';

import { getConfiguration } from '../config';
import { COMMANDS, VIEW_IDS } from '../constants';
import { isLikelySqlDocument } from './helpers';
import type { CommandRegistrationDependencies, CommandRegistrations } from './types';

const QUERY_SUCCESS_MESSAGE_TIMEOUT_MS = 2500;
const QUERY_CANCELLED_MESSAGE_TIMEOUT_MS = 3500;
const QUERY_FAILED_MESSAGE_TIMEOUT_MS = 5000;

export function registerQueryCommands(
  dependencies: CommandRegistrationDependencies,
): CommandRegistrations {
  const { connectionManager, queryExecutionManager, queryParametersManager, resultViewManager } = dependencies;
  let activeQueryStatusMessage: Disposable | undefined;

  const showQueryStatusMessage = (message: string, timeoutMs: number): void => {
    activeQueryStatusMessage?.dispose();
    activeQueryStatusMessage = window.setStatusBarMessage(message, timeoutMs);
  };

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
        showQueryStatusMessage(result.message, QUERY_SUCCESS_MESSAGE_TIMEOUT_MS);
        return;
      }

      if (result.outcome === 'cancelled') {
        showQueryStatusMessage(result.message, QUERY_CANCELLED_MESSAGE_TIMEOUT_MS);
        return;
      }

      showQueryStatusMessage(result.message, QUERY_FAILED_MESSAGE_TIMEOUT_MS);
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
    new Disposable(() => {
      activeQueryStatusMessage?.dispose();
    }),
  ];
}
