import type { ExtensionContext } from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const registryDriverIds: string[][] = [];

const disposable = {
  dispose: vi.fn(),
};

const vscodeMocks = vi.hoisted(() => ({
  registerCommand: vi.fn(() => disposable),
  createTreeView: vi.fn(() => ({
    dispose: vi.fn(),
    reveal: vi.fn(),
  })),
  registerTreeDataProvider: vi.fn(() => disposable),
  registerWebviewViewProvider: vi.fn(() => disposable),
  setStatusBarMessage: vi.fn(),
  registerCodeLensProvider: vi.fn(() => disposable),
  registerCompletionItemProvider: vi.fn(() => disposable),
  registerDocumentSymbolProvider: vi.fn(() => disposable),
}));

vi.mock('vscode', () => ({
  commands: {
    registerCommand: vscodeMocks.registerCommand,
  },
  languages: {
    registerCodeLensProvider: vscodeMocks.registerCodeLensProvider,
    registerCompletionItemProvider: vscodeMocks.registerCompletionItemProvider,
    registerDocumentSymbolProvider: vscodeMocks.registerDocumentSymbolProvider,
  },
  window: {
    createTreeView: vscodeMocks.createTreeView,
    registerTreeDataProvider: vscodeMocks.registerTreeDataProvider,
    registerWebviewViewProvider: vscodeMocks.registerWebviewViewProvider,
    setStatusBarMessage: vscodeMocks.setStatusBarMessage,
  },
}));

vi.mock('../src/config', () => ({
  getConfiguration: () => ({
    nativeThreads: 2,
    blockMutations: false,
  }),
}));

vi.mock('../src/commands', () => ({
  registerCommands: () => [],
}));

vi.mock('../src/constants', () => ({
  COMMANDS: {
    revealOutlineItem: 'dbeagle.revealOutlineItem',
    expandAllOutline: 'dbeagle.expandAllOutline',
  },
  VIEW_IDS: {
    queryOutline: 'dbeagle.queryOutline',
    connections: 'dbeagle.connections',
    scratches: 'dbeagle.scratches',
    parameters: 'dbeagle.parameters',
    results: 'dbeagle.results',
  },
}));

vi.mock('../src/drivers/descriptors', () => ({
  getSupportedSqlLanguageIds: () => ['sql', 'trino', 'postgres', 'mysql', 'mssql', 'tsql'],
}));

vi.mock('../src/drivers/registry', () => ({
  DriverRegistry: class DriverRegistry {
    constructor(drivers: Array<{ readonly id: string }>) {
      registryDriverIds.push(drivers.map((driver) => driver.id));
    }
  },
}));

vi.mock('../src/drivers/trinoDriver', () => ({
  TrinoDriver: class TrinoDriver {
    readonly id = 'trino';
  },
}));

vi.mock('../src/drivers/postgresDriver', () => ({
  PostgresDriver: class PostgresDriver {
    readonly id = 'postgres';
  },
}));

vi.mock('../src/drivers/mysqlDriver', () => ({
  MySqlDriver: class MySqlDriver {
    readonly id = 'mysql';
  },
}));

vi.mock('../src/drivers/mssqlDriver', () => ({
  MssqlDriver: class MssqlDriver {
    readonly id = 'mssql';
  },
}));

vi.mock('../src/drivers/verticaDriver', () => ({
  VerticaDriver: class VerticaDriver {
    readonly id = 'vertica';
  },
}));

vi.mock('../src/managers/connectionManager', () => ({
  ConnectionManager: class ConnectionManager {
    constructor(_context: ExtensionContext) {}
  },
}));

vi.mock('../src/managers/driverManager', () => ({
  DriverManager: class DriverManager {
    constructor(_connectionManager: unknown, _registry: unknown) {}
  },
}));

function createDisposableClass(moduleName: string) {
  return {
    [moduleName]: class DisposableClass {
      constructor(..._args: unknown[]) {}

      dispose(): void {}
    },
  };
}

vi.mock('../src/connectionForm/connectionFormManager', () => createDisposableClass('ConnectionFormManager'));
vi.mock('../src/providers/connectionTreeProvider', () => createDisposableClass('ConnectionTreeProvider'));
vi.mock('../src/providers/queryAnnotationCodeLensProvider', () => createDisposableClass('QueryAnnotationCodeLensProvider'));
vi.mock('../src/providers/queryAnnotationGutterDecorator', () => createDisposableClass('QueryAnnotationGutterDecorator'));
vi.mock('../src/providers/scratchTreeProvider', () => createDisposableClass('ScratchTreeProvider'));
vi.mock('../src/providers/sqlCompletionProvider', () => createDisposableClass('SqlCompletionProvider'));
vi.mock('../src/providers/sqlDocumentSymbolProvider', () => createDisposableClass('SqlDocumentSymbolProvider'));
vi.mock('../src/query/queryParametersManager', () => createDisposableClass('QueryParametersManager'));
vi.mock('../src/query/executionManager', () => createDisposableClass('QueryExecutionManager'));
vi.mock('../src/results/resultViewManager', () => createDisposableClass('ResultViewManager'));
vi.mock('../src/scratches/scratchService', () => createDisposableClass('ScratchService'));
vi.mock('../src/status/connectionCommandContext', () => createDisposableClass('ConnectionCommandContext'));
vi.mock('../src/status/connectionStatusBar', () => createDisposableClass('ConnectionStatusBar'));

vi.mock('../src/providers/queryOutlineProvider', () => ({
  QueryOutlineProvider: class QueryOutlineProvider {
    constructor(..._args: unknown[]) {}

    dispose(): void {}

    async getChildren(): Promise<never[]> {
      return [];
    }
  },
  QueryOutlineItemState: class QueryOutlineItemState {},
  revealOutlineItem: vi.fn(),
}));

vi.mock('../src/native/nativeBinding', () => ({
  initializeNativeBinding: () => ({}),
}));

vi.mock('../src/sql/sqlParser', () => ({
  initializeSqlParser: vi.fn(),
}));

describe('activate', () => {
  beforeEach(() => {
    registryDriverIds.length = 0;
    vscodeMocks.registerCommand.mockClear();
    vscodeMocks.createTreeView.mockClear();
    vscodeMocks.registerTreeDataProvider.mockClear();
    vscodeMocks.registerWebviewViewProvider.mockClear();
    vscodeMocks.setStatusBarMessage.mockClear();
    vscodeMocks.registerCodeLensProvider.mockClear();
    vscodeMocks.registerCompletionItemProvider.mockClear();
    vscodeMocks.registerDocumentSymbolProvider.mockClear();
  });

  it('registers the shipped Vertica runtime alongside the other drivers', async () => {
    const { activate } = await import('../src/extension');
    const context = {
      extensionUri: { path: '/extension-root' },
      subscriptions: [],
      workspaceState: {},
    } as unknown as ExtensionContext;

    await activate(context);

    expect(registryDriverIds).toEqual([['trino', 'postgres', 'mysql', 'mssql', 'vertica']]);
    expect(vscodeMocks.registerCompletionItemProvider).toHaveBeenCalledWith(
      [
        { language: 'sql' },
        { language: 'trino' },
        { language: 'postgres' },
        { language: 'mysql' },
        { language: 'mssql' },
        { language: 'tsql' },
      ],
      expect.anything(),
      '.',
    );
  });
});
