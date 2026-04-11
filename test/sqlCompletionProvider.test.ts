import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMocks = vi.hoisted(() => {
  const documentChangeListeners = new Set<(event: unknown) => void>();

  class Disposable {
    constructor(private readonly disposeCallback: () => void) {}

    dispose(): void {
      this.disposeCallback();
    }
  }

  class Position {
    constructor(
      readonly line: number,
      readonly character: number,
    ) {}
  }

  class Range {
    constructor(
      readonly start: Position,
      readonly end: Position,
    ) {}
  }

  class MarkdownString {
    constructor(readonly value: string) {}
  }

  class CompletionItem {
    detail?: string;
    documentation?: MarkdownString;
    filterText?: string;
    insertText?: string;
    range?: Range;
    sortText?: string;

    constructor(
      readonly label: string,
      readonly kind: number,
    ) {}
  }

  class CompletionList {
    constructor(
      readonly items: CompletionItem[],
      readonly isIncomplete: boolean,
    ) {}
  }

  return {
    commands: {
      executeCommand: vi.fn(),
    },
    CompletionItem,
    CompletionItemKind: {
      Keyword: 14,
      Function: 3,
      Module: 9,
      Folder: 19,
      Struct: 22,
      Interface: 7,
      Field: 5,
    },
    CompletionList,
    Disposable,
    documentChangeListeners,
    MarkdownString,
    Position,
    Range,
    window: {
      showErrorMessage: vi.fn(),
      activeTextEditor: undefined as
        | {
            readonly document: {
              readonly uri: { readonly toString: () => string };
              readonly offsetAt: (position: { line: number; character: number }) => number;
            };
            readonly selection: { readonly active: InstanceType<typeof Position> };
          }
        | undefined,
    },
    workspace: {
      onDidChangeTextDocument: vi.fn((listener: (event: unknown) => void) => {
        documentChangeListeners.add(listener);
        return {
          dispose: () => {
            documentChangeListeners.delete(listener);
          },
        };
      }),
    },
  };
});

vi.mock('vscode', () => ({
  commands: vscodeMocks.commands,
  CompletionItem: vscodeMocks.CompletionItem,
  CompletionItemKind: vscodeMocks.CompletionItemKind,
  CompletionList: vscodeMocks.CompletionList,
  Disposable: vscodeMocks.Disposable,
  MarkdownString: vscodeMocks.MarkdownString,
  Position: vscodeMocks.Position,
  Range: vscodeMocks.Range,
  window: vscodeMocks.window,
  workspace: vscodeMocks.workspace,
}));

const sqlParserMocks = vi.hoisted(() => ({
  clearCompletionMetadata: vi.fn(),
  completeWithMetadata: vi.fn(),
  completionContext: vi.fn(),
  replaceCompletionMetadata: vi.fn(),
}));

vi.mock('../src/sql/sqlParser', () => ({
  getSqlParserBinding: () => sqlParserMocks,
}));

import { SqlCompletionProvider } from '../src/providers/sqlCompletionProvider';

function createDocument(text: string, languageId = 'sql') {
  const lines = text.split('\n');

  const offsetAt = (position: { line: number; character: number }): number => {
    let offset = 0;
    for (let index = 0; index < position.line; index += 1) {
      offset += lines[index]?.length ?? 0;
      offset += 1;
    }

    return offset + position.character;
  };

  const positionAt = (offset: number) => {
    let remaining = offset;

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      if (remaining <= line.length) {
        return new vscodeMocks.Position(index, remaining);
      }

      remaining -= line.length;
      if (index < lines.length - 1) {
        remaining -= 1;
      }
    }

    const lastLineIndex = Math.max(lines.length - 1, 0);
    return new vscodeMocks.Position(lastLineIndex, (lines[lastLineIndex] ?? '').length);
  };

  return {
    languageId,
    uri: {
      toString: () => 'file:///query.sql',
    },
    getText: () => text,
    offsetAt,
    positionAt,
  } as const;
}

function createCancellationToken() {
  const listeners = new Set<() => void>();
  return {
    isCancellationRequested: false,
    onCancellationRequested: (listener: () => void) => {
      listeners.add(listener);
      return {
        dispose: () => {
          listeners.delete(listener);
        },
      };
    },
  };
}

async function fireDocumentChange(event: {
  readonly document: ReturnType<typeof createDocument>;
  readonly contentChanges: readonly {
    readonly rangeOffset: number;
    readonly rangeLength: number;
    readonly text: string;
  }[];
}) {
  const pending: Promise<unknown>[] = [];
  for (const listener of vscodeMocks.documentChangeListeners) {
    const result = listener(event);
    if (result instanceof Promise) {
      pending.push(result);
    }
  }

  await Promise.all(pending);
}

function createActiveConnection() {
  return {
    id: 'connection-1',
    name: 'Warehouse',
    driver: 'trino' as const,
    settings: {
      host: 'localhost',
      port: 8080,
      catalog: 'sales',
      schema: 'analytics',
      ssl: true,
    },
  };
}

function createPostgresActiveConnection() {
  return {
    id: 'connection-pg',
    name: 'Warehouse PG',
    driver: 'postgres' as const,
    settings: {
      host: 'localhost',
      port: 5432,
      catalog: 'app',
      schema: 'public',
      ssl: true,
    },
  };
}

function createMysqlActiveConnection() {
  return {
    id: 'connection-mysql',
    name: 'Warehouse MySQL',
    driver: 'mysql' as const,
    settings: {
      host: 'localhost',
      port: 3306,
      database: 'warehouse',
      user: 'reader',
      ssl: true,
    },
  };
}

function createMssqlActiveConnection() {
  return {
    id: 'connection-mssql',
    name: 'Warehouse SQL Server',
    driver: 'mssql' as const,
    settings: {
      host: 'localhost',
      port: 1433,
      database: 'warehouse',
      schema: 'demo',
      user: 'reader',
      ssl: true,
    },
  };
}

function createVerticaActiveConnection() {
  return {
    id: 'connection-vertica',
    name: 'Warehouse Vertica',
    driver: 'vertica' as const,
    settings: {
      host: 'localhost',
      port: 5433,
      database: 'warehouse',
      schema: 'demo',
      user: 'dbadmin',
      ssl: true,
    },
  };
}

function createConnectionManager(
  activeConnection?: ReturnType<typeof createActiveConnection>,
) {
  const resolvedConnection = arguments.length === 0 ? createActiveConnection() : activeConnection;
  return {
    getActiveConnection: vi.fn().mockReturnValue(resolvedConnection),
    onDidChangeConnections: vi.fn(() => ({
      dispose: vi.fn(),
    })),
  } as unknown as import('../src/managers/connectionManager').ConnectionManager;
}

function createDriverManager(
  overrides: Partial<import('../src/managers/driverManager').DriverManager> = {},
) {
  return {
    getCatalogs: vi.fn().mockResolvedValue([{ name: 'sales' }]),
    getSchemas: vi.fn().mockResolvedValue([{ catalog: 'sales', name: 'analytics' }]),
    getTables: vi.fn().mockResolvedValue([
      {
        catalog: 'sales',
        schema: 'analytics',
        name: 'orders',
        type: 'table' as const,
      },
    ]),
    getSchemaColumns: vi.fn().mockResolvedValue([
      {
        catalog: 'sales',
        schema: 'analytics',
        table: 'orders',
        name: 'order_id',
        type: 'bigint',
        nullable: false,
      },
      {
        catalog: 'sales',
        schema: 'analytics',
        table: 'orders',
        name: 'created_at',
        type: 'timestamp',
        nullable: false,
      },
    ]),
    ...overrides,
  } as unknown as import('../src/managers/driverManager').DriverManager;
}

function createCompletionContext(
  overrides: Partial<import('../src/sql/types').SqlCompletionContext> = {},
): import('../src/sql/types').SqlCompletionContext {
  return {
    dialect: 'trino',
    cursorOffset: 0,
    currentWord: '',
    clause: 'unknown',
    expectsIdentifier: true,
    expectsRelation: false,
    expectsColumn: false,
    withinString: false,
    withinQuotedIdentifier: false,
    parenthesisDepth: 0,
    suggestionKinds: ['keyword', 'function', 'table', 'view'],
    ...overrides,
  };
}

function createCompletionResult(
  items: readonly import('../src/sql/types').SqlCompletionCandidate[],
  isIncomplete = false,
): import('../src/sql/types').SqlCompletionResult {
  return {
    items,
    isIncomplete,
  };
}

async function advanceCompletionTimers() {
  await vi.advanceTimersByTimeAsync(180);
}

describe('SqlCompletionProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vscodeMocks.commands.executeCommand.mockReset();
    vscodeMocks.window.showErrorMessage.mockReset();
    vscodeMocks.window.activeTextEditor = undefined;
    vscodeMocks.workspace.onDidChangeTextDocument.mockClear();
    sqlParserMocks.clearCompletionMetadata.mockReset();
    sqlParserMocks.completeWithMetadata.mockReset().mockReturnValue(createCompletionResult([]));
    sqlParserMocks.completionContext.mockReset();
    sqlParserMocks.replaceCompletionMetadata.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vscodeMocks.documentChangeListeners.clear();
    vscodeMocks.window.activeTextEditor = undefined;
  });

  it('returns debounced keyword completions without syncing metadata', async () => {
    const provider = new SqlCompletionProvider(createConnectionManager(undefined), createDriverManager());
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 3,
        currentWord: 'sel',
        suggestionKinds: ['keyword'],
      }),
    );
    sqlParserMocks.completeWithMetadata.mockReturnValue(
      createCompletionResult([
        {
          kind: 'keyword',
          label: 'SELECT',
          insertText: 'SELECT',
          sortText: '2:select',
        },
      ]),
    );

    const request = provider.provideCompletionItems(
      createDocument('sel'),
      new vscodeMocks.Position(0, 3),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await advanceCompletionTimers();
    const result = await request;

    expect(sqlParserMocks.completionContext).toHaveBeenCalledTimes(1);
    expect(sqlParserMocks.replaceCompletionMetadata).not.toHaveBeenCalled();
    expect(sqlParserMocks.completeWithMetadata).toHaveBeenCalledWith(
      '__dbeagle_no_connection__',
      'sel',
      3,
      'ansi',
      undefined,
      undefined,
      200,
    );
    expect(result?.items.map((item) => item.label)).toContain('SELECT');
  });

  it('uses the active connection dialect for generic sql documents', async () => {
    const provider = new SqlCompletionProvider(
      createConnectionManager(createPostgresActiveConnection()),
      createDriverManager(),
    );
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        dialect: 'postgres',
        cursorOffset: 6,
        currentWord: 'selec',
        suggestionKinds: ['keyword'],
      }),
    );
    sqlParserMocks.completeWithMetadata.mockReturnValue(
      createCompletionResult([
        {
          kind: 'keyword',
          label: 'SELECT',
          insertText: 'SELECT',
          sortText: '2:select',
        },
      ]),
    );

    const request = provider.provideCompletionItems(
      createDocument('selec'),
      new vscodeMocks.Position(0, 5),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await advanceCompletionTimers();
    await request;

    expect(sqlParserMocks.completionContext).toHaveBeenCalledWith('selec', 5, 'postgres');
    expect(sqlParserMocks.completeWithMetadata).toHaveBeenCalledWith(
      'connection-pg',
      'selec',
      5,
      'postgres',
      undefined,
      undefined,
      200,
    );
  });

  it('uses the mysql dialect for active MySQL connections and mysql documents', async () => {
    const provider = new SqlCompletionProvider(
      createConnectionManager(createMysqlActiveConnection()),
      createDriverManager({
        getCatalogs: vi.fn().mockResolvedValue([{ name: 'warehouse' }]),
        getSchemas: vi.fn().mockResolvedValue([{ catalog: 'warehouse', name: 'warehouse' }]),
        getTables: vi.fn().mockResolvedValue([
          {
            catalog: 'warehouse',
            schema: 'warehouse',
            name: 'orders',
            type: 'table' as const,
          },
        ]),
        getSchemaColumns: vi.fn().mockResolvedValue([]),
      }),
    );
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        dialect: 'mysql',
        cursorOffset: 6,
        currentWord: 'selec',
        suggestionKinds: ['keyword'],
      }),
    );
    sqlParserMocks.completeWithMetadata.mockReturnValue(
      createCompletionResult([
        {
          kind: 'keyword',
          label: 'SELECT',
          insertText: 'SELECT',
          sortText: '2:select',
        },
      ]),
    );

    const request = provider.provideCompletionItems(
      createDocument('selec', 'mysql'),
      new vscodeMocks.Position(0, 5),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await advanceCompletionTimers();
    await request;

    expect(sqlParserMocks.completionContext).toHaveBeenCalledWith('selec', 5, 'mysql');
    expect(sqlParserMocks.completeWithMetadata).toHaveBeenCalledWith(
      'connection-mysql',
      'selec',
      5,
      'mysql',
      undefined,
      undefined,
      200,
    );
  });

  it('uses the mssql dialect for active SQL Server connections and mssql documents', async () => {
    const provider = new SqlCompletionProvider(
      createConnectionManager(createMssqlActiveConnection()),
      createDriverManager({
        getCatalogs: vi.fn().mockResolvedValue([{ name: 'warehouse' }]),
        getSchemas: vi.fn().mockResolvedValue([{ catalog: 'warehouse', name: 'demo' }]),
        getTables: vi.fn().mockResolvedValue([
          {
            catalog: 'warehouse',
            schema: 'demo',
            name: 'orders',
            type: 'table' as const,
          },
        ]),
        getSchemaColumns: vi.fn().mockResolvedValue([]),
      }),
    );
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        dialect: 'mssql',
        cursorOffset: 6,
        currentWord: 'selec',
        suggestionKinds: ['keyword'],
      }),
    );
    sqlParserMocks.completeWithMetadata.mockReturnValue(
      createCompletionResult([
        {
          kind: 'keyword',
          label: 'SELECT',
          insertText: 'SELECT',
          sortText: '2:select',
        },
      ]),
    );

    const request = provider.provideCompletionItems(
      createDocument('selec', 'mssql'),
      new vscodeMocks.Position(0, 5),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await advanceCompletionTimers();
    await request;

    expect(sqlParserMocks.completionContext).toHaveBeenCalledWith('selec', 5, 'mssql');
    expect(sqlParserMocks.completeWithMetadata).toHaveBeenCalledWith(
      'connection-mssql',
      'selec',
      5,
      'mssql',
      undefined,
      undefined,
      200,
    );
  });

  it('uses the vertica dialect for active Vertica connections on generic sql documents', async () => {
    const provider = new SqlCompletionProvider(
      createConnectionManager(createVerticaActiveConnection()),
      createDriverManager({
        getCatalogs: vi.fn().mockResolvedValue([{ name: 'warehouse' }]),
        getSchemas: vi.fn().mockResolvedValue([{ catalog: 'warehouse', name: 'demo' }]),
        getTables: vi.fn().mockResolvedValue([
          {
            catalog: 'warehouse',
            schema: 'demo',
            name: 'orders',
            type: 'table' as const,
          },
        ]),
        getSchemaColumns: vi.fn().mockResolvedValue([]),
      }),
    );
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        dialect: 'vertica',
        cursorOffset: 6,
        currentWord: 'selec',
        suggestionKinds: ['keyword'],
      }),
    );
    sqlParserMocks.completeWithMetadata.mockReturnValue(
      createCompletionResult([
        {
          kind: 'keyword',
          label: 'SELECT',
          insertText: 'SELECT',
          sortText: '2:select',
        },
      ]),
    );

    const request = provider.provideCompletionItems(
      createDocument('selec'),
      new vscodeMocks.Position(0, 5),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await advanceCompletionTimers();
    await request;

    expect(sqlParserMocks.completionContext).toHaveBeenCalledWith('selec', 5, 'vertica');
    expect(sqlParserMocks.completeWithMetadata).toHaveBeenCalledWith(
      'connection-vertica',
      'selec',
      5,
      'vertica',
      undefined,
      undefined,
      200,
    );
  });

  it('auto-triggers suggest when whitespace follows a Phase 2.2 context keyword', async () => {
    const provider = new SqlCompletionProvider(createConnectionManager(), createDriverManager());
    const cases = [
      {
        text: 'SELECT * FROM ',
        context: createCompletionContext({
          cursorOffset: 14,
          currentWord: '',
          expectsRelation: true,
          suggestionKinds: ['table', 'view'],
        }),
      },
      {
        text: 'SELECT * FROM sales.analytics.orders LEFT JOIN ',
        context: createCompletionContext({
          cursorOffset: 47,
          currentWord: '',
          expectsRelation: true,
          suggestionKinds: ['table', 'view'],
        }),
      },
      {
        text: 'SELECT * FROM sales.analytics.orders WHERE ',
        context: createCompletionContext({
          cursorOffset: 43,
          currentWord: '',
          expectsColumn: true,
          suggestionKinds: ['column', 'function', 'keyword'],
        }),
      },
      {
        text: 'SELECT * FROM sales.analytics.orders CROSS JOIN ',
        context: createCompletionContext({
          cursorOffset: 48,
          currentWord: '',
          expectsRelation: true,
          suggestionKinds: ['table', 'view'],
        }),
      },
      {
        text: 'SELECT * FROM sales.analytics.orders NATURAL JOIN ',
        context: createCompletionContext({
          cursorOffset: 50,
          currentWord: '',
          expectsRelation: true,
          suggestionKinds: ['table', 'view'],
        }),
      },
      {
        text: 'SELECT * FROM sales.analytics.orders FULL OUTER JOIN ',
        context: createCompletionContext({
          cursorOffset: 53,
          currentWord: '',
          expectsRelation: true,
          suggestionKinds: ['table', 'view'],
        }),
      },
    ] as const;

    for (const testCase of cases) {
      sqlParserMocks.completionContext.mockReturnValueOnce(testCase.context);
      const document = createDocument(testCase.text);
      const cursor = document.positionAt(testCase.text.length);
      vscodeMocks.window.activeTextEditor = {
        document,
        selection: {
          active: cursor,
        },
      };

      await fireDocumentChange({
        document,
        contentChanges: [
          {
            rangeOffset: testCase.text.length - 1,
            rangeLength: 0,
            text: ' ',
          },
        ],
      });
    }

    expect(vscodeMocks.commands.executeCommand).toHaveBeenCalledTimes(6);
    expect(vscodeMocks.commands.executeCommand).toHaveBeenNthCalledWith(1, 'editor.action.triggerSuggest');
    expect(vscodeMocks.commands.executeCommand).toHaveBeenNthCalledWith(2, 'editor.action.triggerSuggest');
    expect(vscodeMocks.commands.executeCommand).toHaveBeenNthCalledWith(3, 'editor.action.triggerSuggest');
    expect(vscodeMocks.commands.executeCommand).toHaveBeenNthCalledWith(4, 'editor.action.triggerSuggest');
    expect(vscodeMocks.commands.executeCommand).toHaveBeenNthCalledWith(5, 'editor.action.triggerSuggest');
    expect(vscodeMocks.commands.executeCommand).toHaveBeenNthCalledWith(6, 'editor.action.triggerSuggest');
    provider.dispose();
  });

  it('does not auto-trigger suggest after whitespace that follows a completed relation', async () => {
    const provider = new SqlCompletionProvider(createConnectionManager(), createDriverManager());
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 21,
        currentWord: '',
        expectsRelation: true,
        suggestionKinds: ['table', 'view'],
      }),
    );

    const document = createDocument('SELECT * FROM orders ');
    vscodeMocks.window.activeTextEditor = {
      document,
      selection: {
        active: new vscodeMocks.Position(0, 21),
      },
    };

    await fireDocumentChange({
      document,
      contentChanges: [
        {
          rangeOffset: 20,
          rangeLength: 0,
          text: ' ',
        },
      ],
    });

    expect(vscodeMocks.commands.executeCommand).not.toHaveBeenCalled();
    provider.dispose();
  });

  it('auto-triggers even if the visible selection has not caught up to the text change yet', async () => {
    const provider = new SqlCompletionProvider(createConnectionManager(), createDriverManager());
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 14,
        currentWord: '',
        expectsRelation: true,
        suggestionKinds: ['table', 'view'],
      }),
    );

    const document = createDocument('SELECT * FROM ');
    vscodeMocks.window.activeTextEditor = {
      document,
      selection: {
        active: new vscodeMocks.Position(0, 13),
      },
    };

    await fireDocumentChange({
      document,
      contentChanges: [
        {
          rangeOffset: 13,
          rangeLength: 0,
          text: ' ',
        },
      ],
    });

    expect(vscodeMocks.commands.executeCommand).toHaveBeenCalledWith('editor.action.triggerSuggest');
    provider.dispose();
  });

  it('auto-triggers after join-condition ON but not for non-join ON contexts', async () => {
    const provider = new SqlCompletionProvider(createConnectionManager(), createDriverManager());
    sqlParserMocks.completionContext.mockReturnValueOnce(
      createCompletionContext({
        cursorOffset: 49,
        currentWord: '',
        expectsColumn: true,
        suggestionKinds: ['column', 'function', 'keyword'],
      }),
    );

    const joinDocument = createDocument('SELECT * FROM sales.analytics.orders LEFT JOIN other ON ');
    vscodeMocks.window.activeTextEditor = {
      document: joinDocument,
      selection: {
        active: joinDocument.positionAt(joinDocument.getText().length),
      },
    };

    await fireDocumentChange({
      document: joinDocument,
      contentChanges: [
        {
          rangeOffset: joinDocument.getText().length - 1,
          rangeLength: 0,
          text: ' ',
        },
      ],
    });

    sqlParserMocks.completionContext.mockReturnValueOnce(
      createCompletionContext({
        cursorOffset: 36,
        currentWord: '',
        expectsColumn: true,
        suggestionKinds: ['column', 'function', 'keyword'],
      }),
    );

    const nonJoinDocument = createDocument('SELECT rank() OVER (ORDER BY score ON ');
    vscodeMocks.window.activeTextEditor = {
      document: nonJoinDocument,
      selection: {
        active: nonJoinDocument.positionAt(nonJoinDocument.getText().length),
      },
    };

    await fireDocumentChange({
      document: nonJoinDocument,
      contentChanges: [
        {
          rangeOffset: nonJoinDocument.getText().length - 1,
          rangeLength: 0,
          text: ' ',
        },
      ],
    });

    expect(vscodeMocks.commands.executeCommand).toHaveBeenCalledTimes(1);
    expect(vscodeMocks.commands.executeCommand).toHaveBeenCalledWith('editor.action.triggerSuggest');
    provider.dispose();
  });

  it('syncs relation metadata into wasm without loading columns', async () => {
    const driverManager = createDriverManager();
    const provider = new SqlCompletionProvider(createConnectionManager(), driverManager);
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 17,
        currentWord: 'ord',
        expectsRelation: true,
        suggestionKinds: ['table', 'view'],
      }),
    );
    sqlParserMocks.completeWithMetadata.mockReturnValue(
      createCompletionResult([
        {
          kind: 'table',
          label: 'orders',
          insertText: 'orders',
          sortText: '0:orders',
        },
      ]),
    );

    const request = provider.provideCompletionItems(
      createDocument('SELECT * FROM ord'),
      new vscodeMocks.Position(0, 17),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await advanceCompletionTimers();
    const result = await request;

    expect(driverManager.getTables).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'connection-1' }),
      'sales',
      'analytics',
    );
    expect(driverManager.getSchemaColumns).not.toHaveBeenCalled();
    expect(sqlParserMocks.replaceCompletionMetadata).toHaveBeenCalledWith('connection-1', {
      catalogs: [{ name: 'sales' }],
      schemas: [{ catalog: 'sales', name: 'analytics' }],
      tables: [{ catalog: 'sales', schema: 'analytics', name: 'orders', type: 'table' }],
      columns: [],
    });
    expect(sqlParserMocks.completeWithMetadata).toHaveBeenCalledWith(
      'connection-1',
      'SELECT * FROM ord',
      17,
      'trino',
      'sales',
      'analytics',
      200,
    );
    expect(result?.items.map((item) => item.label)).toEqual(['orders']);
  });

  it('loads scoped columns before asking wasm for column completions', async () => {
    const driverManager = createDriverManager();
    const provider = new SqlCompletionProvider(createConnectionManager(), driverManager);
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 14,
        currentWord: '',
        expectsIdentifier: true,
        expectsColumn: true,
        suggestionKinds: ['column', 'function', 'keyword'],
      }),
    );
    sqlParserMocks.completeWithMetadata.mockReturnValue(
      createCompletionResult(
        [
          {
            kind: 'column',
            label: 'order_id',
            detail: 'orders • bigint',
            documentation: 'Column `sales.analytics.orders.order_id`',
            insertText: 'order_id',
            sortText: '0:order_id:orders',
          },
        ],
        true,
      ),
    );

    const request = provider.provideCompletionItems(
      createDocument('SELECT orders.'),
      new vscodeMocks.Position(0, 14),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await advanceCompletionTimers();
    const result = await request;
    const item = result?.items[0];

    expect(driverManager.getSchemaColumns).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'connection-1' }),
      'sales',
      'analytics',
    );
    expect(sqlParserMocks.replaceCompletionMetadata).toHaveBeenCalledWith(
      'connection-1',
      expect.objectContaining({
        columns: [
          expect.objectContaining({ name: 'order_id' }),
          expect.objectContaining({ name: 'created_at' }),
        ],
      }),
    );
    expect(result?.isIncomplete).toBe(true);
    expect(item?.detail).toBe('orders • bigint');
    expect((item?.documentation as { value?: string } | undefined)?.value).toContain(
      'sales.analytics.orders.order_id',
    );
  });

  it('reuses one pending metadata sync across rapid completion requests', async () => {
    const driverManager = createDriverManager();
    const provider = new SqlCompletionProvider(createConnectionManager(), driverManager);
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 14,
        currentWord: '',
        expectsRelation: true,
        suggestionKinds: ['table', 'view'],
      }),
    );

    const document = createDocument('SELECT * FROM ');
    const firstRequest = provider.provideCompletionItems(
      document,
      new vscodeMocks.Position(0, 14),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );
    const secondRequest = provider.provideCompletionItems(
      document,
      new vscodeMocks.Position(0, 14),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await advanceCompletionTimers();
    await Promise.all([firstRequest, secondRequest]);

    expect(sqlParserMocks.completionContext).toHaveBeenCalledTimes(1);
    expect(driverManager.getTables).toHaveBeenCalledTimes(1);
    expect(sqlParserMocks.replaceCompletionMetadata).toHaveBeenCalledTimes(1);
  });

  it('surfaces metadata load failures instead of syncing an empty snapshot', async () => {
    const driverManager = createDriverManager({
      getTables: vi.fn().mockRejectedValue(new Error('metadata outage')),
    });
    const provider = new SqlCompletionProvider(createConnectionManager(), driverManager);
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 17,
        currentWord: 'ord',
        expectsRelation: true,
        suggestionKinds: ['table', 'view'],
      }),
    );

    const request = provider.provideCompletionItems(
      createDocument('SELECT * FROM ord'),
      new vscodeMocks.Position(0, 17),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await advanceCompletionTimers();
    const result = await request;

    expect(vscodeMocks.window.showErrorMessage).toHaveBeenCalledWith(
      'DBeagle could not load completion metadata for connection-1:sales:analytics. metadata outage',
    );
    expect(sqlParserMocks.replaceCompletionMetadata).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
  });

  it('filters synced metadata to the selected schema scope', async () => {
    const scopedConnection = {
      ...createActiveConnection(),
      settings: {
        ...createActiveConnection().settings,
        schema: undefined,
      },
      activeSchemas: [{ catalog: 'sales', schema: 'reporting' }],
    };
    const driverManager = createDriverManager({
      getSchemas: vi.fn().mockResolvedValue([
        { catalog: 'sales', name: 'analytics' },
        { catalog: 'sales', name: 'reporting' },
      ]),
      getTables: vi.fn().mockImplementation(async (_connection: unknown, _catalog: string, schema: string) =>
        schema === 'reporting'
          ? [
              {
                catalog: 'sales',
                schema: 'reporting',
                name: 'daily_rollup',
                type: 'view' as const,
              },
            ]
          : [
              {
                catalog: 'sales',
                schema: 'analytics',
                name: 'orders',
                type: 'table' as const,
              },
            ],
      ),
    });
    const provider = new SqlCompletionProvider(createConnectionManager(scopedConnection), driverManager);
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 14,
        currentWord: '',
        expectsRelation: true,
        suggestionKinds: ['table', 'view'],
      }),
    );
    sqlParserMocks.completeWithMetadata.mockReturnValue(
      createCompletionResult([
        {
          kind: 'view',
          label: 'daily_rollup',
          insertText: 'daily_rollup',
          sortText: '0:daily_rollup',
        },
      ]),
    );

    const request = provider.provideCompletionItems(
      createDocument('SELECT * FROM '),
      new vscodeMocks.Position(0, 14),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await advanceCompletionTimers();
    const result = await request;

    expect(driverManager.getTables).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'connection-1' }),
      'sales',
      'reporting',
    );
    expect(sqlParserMocks.replaceCompletionMetadata).toHaveBeenCalledWith('connection-1', {
      catalogs: [{ name: 'sales' }],
      schemas: [{ catalog: 'sales', name: 'reporting' }],
      tables: [{ catalog: 'sales', schema: 'reporting', name: 'daily_rollup', type: 'view' }],
      columns: [],
    });
    expect(sqlParserMocks.completeWithMetadata).toHaveBeenCalledWith(
      'connection-1',
      'SELECT * FROM ',
      14,
      'trino',
      'sales',
      'reporting',
      200,
    );
    expect(result?.items.map((item) => item.label)).toEqual(['daily_rollup']);
  });
});
