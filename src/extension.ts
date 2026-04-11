import { commands, ExtensionContext, TreeView, languages, window } from 'vscode';

import { ConnectionFormManager } from './connectionForm/connectionFormManager';
import { getConfiguration } from './config';
import { registerCommands } from './commands';
import { COMMANDS, VIEW_IDS } from './constants';
import { getSupportedSqlLanguageIds } from './drivers/descriptors';
import { MssqlDriver } from './drivers/mssqlDriver';
import { MySqlDriver } from './drivers/mysqlDriver';
import { PostgresDriver } from './drivers/postgresDriver';
import { DriverRegistry } from './drivers/registry';
import { TrinoDriver } from './drivers/trinoDriver';
import { VerticaDriver } from './drivers/verticaDriver';
import { ConnectionManager } from './managers/connectionManager';
import { DriverManager } from './managers/driverManager';
import { ConnectionTreeProvider } from './providers/connectionTreeProvider';
import { QueryAnnotationCodeLensProvider } from './providers/queryAnnotationCodeLensProvider';
import { QueryAnnotationGutterDecorator } from './providers/queryAnnotationGutterDecorator';
import { QueryOutlineProvider, QueryOutlineItemState, revealOutlineItem } from './providers/queryOutlineProvider';
import { ScratchTreeProvider } from './providers/scratchTreeProvider';
import { SqlCompletionProvider } from './providers/sqlCompletionProvider';
import { SqlDocumentSymbolProvider } from './providers/sqlDocumentSymbolProvider';
import { getNativeBinding } from './native/nativeBinding';
import { QueryExecutionManager } from './query/executionManager';
import { QueryParametersManager } from './query/queryParametersManager';
import { ResultViewManager } from './results/resultViewManager';
import { ScratchService } from './scratches/scratchService';
import { ConnectionCommandContext } from './status/connectionCommandContext';
import { ConnectionStatusBar } from './status/connectionStatusBar';

let queryOutlineTreeView: TreeView<QueryOutlineItemState> | undefined;
let activeConnectionManager: ConnectionManager | undefined;
let activeDriverManager: DriverManager | undefined;
const SQL_LANGUAGE_SELECTORS = getSupportedSqlLanguageIds().map((language) => ({ language }));

export async function activate(context: ExtensionContext): Promise<void> {
  const configuration = getConfiguration();
  const connectionManager = new ConnectionManager(context);
  activeConnectionManager = connectionManager;
  const driverRegistry = new DriverRegistry([
    new TrinoDriver(),
    new PostgresDriver(),
    new MySqlDriver(),
    new MssqlDriver(),
    new VerticaDriver(),
  ]);
  const driverManager = new DriverManager(connectionManager, driverRegistry);
  activeDriverManager = driverManager;
  const connectionTreeProvider = new ConnectionTreeProvider(connectionManager, driverManager, context.extensionUri);
  const connectionFormManager = new ConnectionFormManager(
    context,
    connectionManager,
    driverManager,
    connectionTreeProvider,
  );
  const resultViewManager = new ResultViewManager(
    context,
    () => getNativeBinding(getConfiguration().nativeThreads),
    getConfiguration,
  );
  const queryParametersManager = new QueryParametersManager(context, getConfiguration);
  const queryExecutionManager = new QueryExecutionManager(
    driverManager,
    context.workspaceState,
    resultViewManager,
    queryParametersManager,
  );
  const sqlCompletionProvider = new SqlCompletionProvider(connectionManager, driverManager);
  const queryOutlineProvider = new QueryOutlineProvider(connectionManager);
  const scratchService = new ScratchService(context);
  const scratchTreeProvider = new ScratchTreeProvider(scratchService);
  const sqlDocumentSymbolProvider = new SqlDocumentSymbolProvider(connectionManager);
  const queryAnnotationCodeLensProvider = new QueryAnnotationCodeLensProvider(queryExecutionManager);
  const queryAnnotationGutterDecorator = new QueryAnnotationGutterDecorator(context, queryExecutionManager);
  const connectionCommandContext = new ConnectionCommandContext(connectionManager);
  const connectionStatusBar = new ConnectionStatusBar(connectionManager, queryExecutionManager);

  context.subscriptions.push(connectionManager);
  context.subscriptions.push(driverManager);
  context.subscriptions.push(connectionCommandContext);
  context.subscriptions.push(connectionStatusBar);
  context.subscriptions.push(connectionFormManager);
  context.subscriptions.push(resultViewManager);
  context.subscriptions.push(queryParametersManager);
  context.subscriptions.push(queryExecutionManager);
  context.subscriptions.push(sqlCompletionProvider);
  context.subscriptions.push(queryOutlineProvider);
  context.subscriptions.push(scratchService);
  context.subscriptions.push(scratchTreeProvider);
  context.subscriptions.push(queryAnnotationCodeLensProvider);
  context.subscriptions.push(queryAnnotationGutterDecorator);

  queryOutlineTreeView = window.createTreeView(VIEW_IDS.queryOutline, {
    treeDataProvider: queryOutlineProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(queryOutlineTreeView);

  context.subscriptions.push(
    window.registerTreeDataProvider(VIEW_IDS.connections, connectionTreeProvider),
    window.registerTreeDataProvider(VIEW_IDS.scratches, scratchTreeProvider),
    window.registerWebviewViewProvider(VIEW_IDS.parameters, queryParametersManager, {
      webviewOptions: {
        retainContextWhenHidden: true,
      },
    }),
    window.registerWebviewViewProvider(VIEW_IDS.results, resultViewManager, {
      webviewOptions: {
        retainContextWhenHidden: true,
      },
    }),
    languages.registerCodeLensProvider(
      SQL_LANGUAGE_SELECTORS,
      queryAnnotationCodeLensProvider,
    ),
    languages.registerCompletionItemProvider(
      SQL_LANGUAGE_SELECTORS,
      sqlCompletionProvider,
      '.',
    ),
    languages.registerDocumentSymbolProvider(
      SQL_LANGUAGE_SELECTORS,
      sqlDocumentSymbolProvider,
    ),
    commands.registerCommand(COMMANDS.revealOutlineItem, (args: { range: { start: number; end: number } }) => {
      revealOutlineItem(args.range);
    }),
    commands.registerCommand(COMMANDS.expandAllOutline, async () => {
      if (!queryOutlineTreeView) {
        return;
      }
      const rootItems = await queryOutlineProvider.getChildren();
      for (const item of rootItems) {
        await queryOutlineTreeView.reveal(item, { expand: 99, focus: false, select: false });
      }
    }),
    ...registerCommands(
      connectionManager,
      driverManager,
      connectionTreeProvider,
      connectionFormManager,
      queryExecutionManager,
      queryParametersManager,
      resultViewManager,
      scratchService,
    ),
  );

  if (configuration.blockMutations) {
    void window.setStatusBarMessage('DBeagle is active in read-only mode.', 4000);
  }
}

export async function deactivate(): Promise<void> {
  const driverManager = activeDriverManager;
  const connectionManager = activeConnectionManager;
  queryOutlineTreeView?.dispose();

  activeDriverManager = undefined;
  activeConnectionManager = undefined;
  queryOutlineTreeView = undefined;

  await Promise.allSettled([driverManager?.disposeAsync(), connectionManager?.disposeAsync()]);
}
