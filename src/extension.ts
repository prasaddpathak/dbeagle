import { ExtensionContext, languages, window } from 'vscode';

import { ConnectionFormManager } from './connectionForm/connectionFormManager';
import { getConfiguration } from './config';
import { registerCommands } from './commands';
import { VIEW_IDS } from './constants';
import { DriverRegistry } from './drivers/registry';
import { TrinoDriver } from './drivers/trinoDriver';
import { ConnectionManager } from './managers/connectionManager';
import { DriverManager } from './managers/driverManager';
import { ConnectionTreeProvider } from './providers/connectionTreeProvider';
import { QueryAnnotationCodeLensProvider } from './providers/queryAnnotationCodeLensProvider';
import { QueryAnnotationGutterDecorator } from './providers/queryAnnotationGutterDecorator';
import { SqlCompletionProvider } from './providers/sqlCompletionProvider';
import { initializeNativeBinding } from './native/nativeBinding';
import { QueryExecutionManager } from './query/executionManager';
import { ResultViewManager } from './results/resultViewManager';
import { initializeSqlParser } from './sql/sqlParser';
import { ConnectionStatusBar } from './status/connectionStatusBar';

export async function activate(context: ExtensionContext): Promise<void> {
  const configuration = getConfiguration();
  // Load and cache the shared native binding up front so later phases can reuse it.
  const nativeBinding = initializeNativeBinding(configuration.nativeThreads);
  initializeSqlParser();
  const connectionManager = new ConnectionManager(context);
  const driverRegistry = new DriverRegistry([new TrinoDriver()]);
  const driverManager = new DriverManager(connectionManager, driverRegistry);
  const connectionTreeProvider = new ConnectionTreeProvider(connectionManager, driverManager);
  const connectionFormManager = new ConnectionFormManager(
    context,
    connectionManager,
    driverManager,
    connectionTreeProvider,
  );
  const resultViewManager = new ResultViewManager(context, nativeBinding, getConfiguration);
  const queryExecutionManager = new QueryExecutionManager(
    driverManager,
    context.workspaceState,
    resultViewManager,
  );
  const sqlCompletionProvider = new SqlCompletionProvider(connectionManager, driverManager);
  const queryAnnotationCodeLensProvider = new QueryAnnotationCodeLensProvider(queryExecutionManager);
  const queryAnnotationGutterDecorator = new QueryAnnotationGutterDecorator(context, queryExecutionManager);
  const connectionStatusBar = new ConnectionStatusBar(connectionManager, queryExecutionManager);

  context.subscriptions.push(connectionStatusBar);
  context.subscriptions.push(connectionFormManager);
  context.subscriptions.push(resultViewManager);
  context.subscriptions.push(queryExecutionManager);
  context.subscriptions.push(sqlCompletionProvider);
  context.subscriptions.push(queryAnnotationCodeLensProvider);
  context.subscriptions.push(queryAnnotationGutterDecorator);

  context.subscriptions.push(
    window.registerTreeDataProvider(VIEW_IDS.connections, connectionTreeProvider),
    window.registerWebviewViewProvider(VIEW_IDS.results, resultViewManager, {
      webviewOptions: {
        retainContextWhenHidden: true,
      },
    }),
    languages.registerCodeLensProvider(
      [
        { language: 'sql' },
        { language: 'trino' },
        { language: 'postgres' },
      ],
      queryAnnotationCodeLensProvider,
    ),
    languages.registerCompletionItemProvider(
      [
        { language: 'sql' },
        { language: 'trino' },
        { language: 'postgres' },
      ],
      sqlCompletionProvider,
      '.',
    ),
    ...registerCommands(
      connectionManager,
      driverManager,
      connectionTreeProvider,
      connectionFormManager,
      nativeBinding,
      queryExecutionManager,
      resultViewManager,
    ),
  );

  if (configuration.blockMutations) {
    void window.setStatusBarMessage('DBeagle is active in read-only mode.', 4000);
  }
}

export function deactivate(): void {
  // No resources to release yet. This stays explicit so the shutdown path is easy to extend.
}
