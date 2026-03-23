import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMocks = vi.hoisted(() => {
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
    MarkdownString,
    Position,
    Range,
  };
});

vi.mock('vscode', () => ({
  CompletionItem: vscodeMocks.CompletionItem,
  CompletionItemKind: vscodeMocks.CompletionItemKind,
  CompletionList: vscodeMocks.CompletionList,
  Disposable: vscodeMocks.Disposable,
  MarkdownString: vscodeMocks.MarkdownString,
  Position: vscodeMocks.Position,
  Range: vscodeMocks.Range,
}));

const sqlParserMocks = vi.hoisted(() => ({
  completionContext: vi.fn(),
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
  const token = {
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

  return token;
}

function createActiveConnection() {
  return {
    id: 'connection-1',
    name: 'Warehouse',
    driver: 'trino' as const,
    host: 'localhost',
    port: 8080,
    catalog: 'sales',
    schema: 'analytics',
    ssl: true,
  };
}

function createConnectionManager(
  activeConnection: ReturnType<typeof createActiveConnection> | undefined = createActiveConnection(),
) {
  return {
    getActiveConnection: vi.fn().mockReturnValue(activeConnection),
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

describe('SqlCompletionProvider', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    sqlParserMocks.completionContext.mockReset();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    consoleWarnSpy.mockRestore();
  });

  it('returns debounced keyword completions', async () => {
    const provider = new SqlCompletionProvider(createConnectionManager(undefined), createDriverManager());
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 3,
        currentWord: 'sel',
        suggestionKinds: ['keyword'],
      }),
    );

    const request = provider.provideCompletionItems(
      createDocument('sel'),
      new vscodeMocks.Position(0, 3),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await vi.advanceTimersByTimeAsync(60);
    const result = await request;

    expect(sqlParserMocks.completionContext).toHaveBeenCalledTimes(1);
    expect(result?.items.map((item) => item.label)).toContain('SELECT');
  });

  it('coalesces rapid completion requests into a single parser call', async () => {
    const provider = new SqlCompletionProvider(createConnectionManager(), createDriverManager());
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 18,
        currentWord: 'ord',
        expectsRelation: true,
        suggestionKinds: ['table', 'view'],
      }),
    );

    const document = createDocument('SELECT * FROM ord');
    const firstRequest = provider.provideCompletionItems(
      document,
      new vscodeMocks.Position(0, 17),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );
    const secondRequest = provider.provideCompletionItems(
      document,
      new vscodeMocks.Position(0, 17),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await vi.advanceTimersByTimeAsync(60);
    await Promise.all([firstRequest, secondRequest]);

    expect(sqlParserMocks.completionContext).toHaveBeenCalledTimes(1);
  });

  it('adds table completions from active schema metadata', async () => {
    const driverManager = createDriverManager();
    const provider = new SqlCompletionProvider(createConnectionManager(), driverManager);
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 18,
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

    await vi.advanceTimersByTimeAsync(60);
    const result = await request;

    expect(driverManager.getTables).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'connection-1' }),
      'sales',
      'analytics',
    );
    expect(result?.items.map((item) => item.label)).toContain('orders');
  });

  it('adds qualified schema and table completions after dots', async () => {
    const driverManager = createDriverManager({
      getTables: vi.fn().mockImplementation(
        async (_connection: unknown, _catalog: string, schema: string) =>
          schema === 'analytics'
            ? [
                {
                    catalog: 'sales',
                    schema: 'analytics',
                    name: 'orders',
                    type: 'table' as const,
                  },
              ]
            : [],
      ),
    });
    const provider = new SqlCompletionProvider(createConnectionManager(), driverManager);

    sqlParserMocks.completionContext.mockReturnValueOnce(
      createCompletionContext({
        cursorOffset: 20,
        currentWord: '',
        expectsRelation: true,
        suggestionKinds: ['catalog', 'schema', 'table', 'view'],
      }),
    );
    const schemaRequest = provider.provideCompletionItems(
      createDocument('SELECT * FROM sales.'),
      new vscodeMocks.Position(0, 20),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await vi.advanceTimersByTimeAsync(60);
    const schemaResult = await schemaRequest;

    sqlParserMocks.completionContext.mockReturnValueOnce(
      createCompletionContext({
        cursorOffset: 30,
        currentWord: '',
        expectsRelation: true,
        suggestionKinds: ['catalog', 'schema', 'table', 'view'],
      }),
    );
    const tableRequest = provider.provideCompletionItems(
      createDocument('SELECT * FROM sales.analytics.'),
      new vscodeMocks.Position(0, 30),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await vi.advanceTimersByTimeAsync(60);
    const tableResult = await tableRequest;

    expect(driverManager.getSchemas).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'connection-1' }),
      'sales',
    );
    expect(schemaResult?.items.map((item) => item.label)).toContain('analytics');
    expect(tableResult?.items.map((item) => item.label)).toContain('orders');
  });

  it('shows column details from schema metadata for qualified table access', async () => {
    const driverManager = createDriverManager();
    const provider = new SqlCompletionProvider(createConnectionManager(), driverManager);
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 14,
        currentWord: '',
        expectsColumn: true,
        suggestionKinds: ['column', 'function', 'keyword'],
      }),
    );

    const request = provider.provideCompletionItems(
      createDocument('SELECT orders.'),
      new vscodeMocks.Position(0, 14),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await vi.advanceTimersByTimeAsync(60);
    const result = await request;
    const orderIdItem = result?.items.find((item) => item.label === 'order_id');

    expect(driverManager.getSchemaColumns).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'connection-1' }),
      'sales',
      'analytics',
    );
    expect(orderIdItem?.detail).toBe('orders • bigint');
    expect((orderIdItem?.documentation as { value?: string } | undefined)?.value).toContain(
      'sales.analytics.orders.order_id',
    );
  });

  it('logs metadata load failures while falling back to empty suggestions', async () => {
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

    await vi.advanceTimersByTimeAsync(60);
    const result = await request;

    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('metadata load failed'),
      expect.any(Error),
    );
    expect(result?.items).toEqual([]);
  });

  it('marks oversized completion lists as incomplete after sorting metadata first', async () => {
    const driverManager = createDriverManager({
      getTables: vi.fn().mockResolvedValue(
        Array.from({ length: 250 }, (_, index) => ({
          catalog: 'sales',
          schema: 'analytics',
          name: `table_${String(index).padStart(3, '0')}`,
          type: 'table' as const,
        })),
      ),
    });
    const provider = new SqlCompletionProvider(createConnectionManager(), driverManager);
    sqlParserMocks.completionContext.mockReturnValue(
      createCompletionContext({
        cursorOffset: 14,
        currentWord: '',
        expectsRelation: true,
        suggestionKinds: ['keyword', 'table', 'view'],
      }),
    );

    const request = provider.provideCompletionItems(
      createDocument('SELECT * FROM '),
      new vscodeMocks.Position(0, 14),
      createCancellationToken() as unknown as import('vscode').CancellationToken,
    );

    await vi.advanceTimersByTimeAsync(60);
    const result = await request;

    expect(result?.isIncomplete).toBe(true);
    expect(result?.items).toHaveLength(200);
    expect(result?.items[0]?.label).toBe('table_000');
  });
});
