import path from 'node:path';
import { RuntimeClient } from './runtime/client';
import type { ConnectionProfile } from './runtime/contracts';
import { RuntimeDatabaseDriver } from './runtime/vscodeDriver';
import { commands, ExtensionContext, TreeView, languages, window, workspace, ConfigurationTarget } from 'vscode';

import { ConnectionFormManager } from './connectionForm/connectionFormManager';
import { getConfiguration } from './config';
import { registerCommands } from './commands';
import { COMMANDS, VIEW_IDS } from './constants';
import { getSupportedSqlLanguageIds } from './drivers/descriptors';
import { DriverRegistry } from './drivers/registry';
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
let activeRuntimeClient: RuntimeClient | undefined;
const SQL_LANGUAGE_SELECTORS = getSupportedSqlLanguageIds().map((language) => ({ language }));

export async function activate(context: ExtensionContext): Promise<void> {
  const configuration = getConfiguration();
  const connectionManager = new ConnectionManager(context);
  activeConnectionManager = connectionManager;
  const runtimeClient = new RuntimeClient({
    executable: process.execPath,
    args: [path.join(context.extensionPath, 'dist', 'cli.js'), 'serve', '--stdio'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DBEAGLE_ROOT: context.extensionPath },
  });
  activeRuntimeClient = runtimeClient;
  context.subscriptions.push(commands.registerCommand('dbeagle.importSharedConnections', async () => {
    const profiles = await runtimeClient.invoke('connections.list') as ConnectionProfile[];
    const existing = connectionManager.getConnections();
    const ids = new Set(existing.map(connection => connection.id));
  const additions = profiles.filter(profile => !ids.has(profile.id)).map(({ mcpEnabled: _mcp, allowWrites: _writes, secretRef: _secret, headersSecretRef: _headers, ...connection }) => connection);
    await workspace.getConfiguration('dbeagle').update('connections', [...existing, ...additions], ConfigurationTarget.Global);
    void window.showInformationMessage(`Imported ${additions.length} shared connection(s). Existing connections were preserved.`);
  }));
  context.subscriptions.push(commands.registerCommand('dbeagle.shareConnection', async () => {
    const selected = await window.showQuickPick(connectionManager.getConnections().map(connection => ({ label: connection.name, description: connection.driver, connection })), { placeHolder: 'Choose a connection to share with CLI and desktop' });
    if (!selected) return;
    const connection = selected.connection;
    const profiles = await runtimeClient.invoke('connections.list') as ConnectionProfile[];
    const previous = profiles.find(profile => profile.id === connection.id);
    const settings = { ...connection.settings };
    delete (settings as { headers?: unknown }).headers;
    const credentialChoice = await window.showQuickPick(['Share profile only', 'Copy credentials to macOS Keychain'], { placeHolder: 'Credentials remain in VS Code unless you choose to copy them' });
    if (!credentialChoice) return;
    const copySecrets = credentialChoice === 'Copy credentials to macOS Keychain';
    await runtimeClient.invoke('connections.save', {
      profile: { ...connection, settings, mcpEnabled: previous?.mcpEnabled ?? false, allowWrites: previous?.allowWrites ?? false, secretRef: previous?.secretRef, headersSecretRef: previous?.headersSecretRef },
      password: copySecrets ? await connectionManager.getPassword(connection.id) : undefined,
      headers: copySecrets && connection.driver === 'trino' ? await connectionManager.getTrinoHeaders(connection.id) : undefined,
    });
    void window.showInformationMessage('Connection shared. Enable MCP access separately in the CLI or desktop when needed.');
  }));

  const driverRegistry = new DriverRegistry(
    (['trino', 'postgres', 'mysql', 'mssql', 'vertica'] as const).map(id => new RuntimeDatabaseDriver(id, runtimeClient, () => !getConfiguration().blockMutations, () => getConfiguration().resultGridMaxRows)),
  );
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
  await activeRuntimeClient?.dispose();
  activeRuntimeClient = undefined;
}
