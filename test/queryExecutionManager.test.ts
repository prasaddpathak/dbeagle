import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMocks = vi.hoisted(() => {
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

  class Diagnostic {
    constructor(
      readonly range: Range,
      readonly message: string,
      readonly severity: number,
    ) {}
  }

  class MockEventEmitter<T> {
    private readonly listeners = new Set<(event: T) => void>();

    readonly event = (listener: (event: T) => void) => {
      this.listeners.add(listener);
      return {
        dispose: () => {
          this.listeners.delete(listener);
        },
      };
    };

    fire(event: T): void {
      for (const listener of this.listeners) {
        listener(event);
      }
    }

    dispose(): void {
      this.listeners.clear();
    }
  }

  const diagnosticCollection = {
    set: vi.fn(),
    delete: vi.fn(),
    dispose: vi.fn(),
  };

  const withProgress = vi.fn(async (_options: unknown, task: (...args: unknown[]) => Promise<unknown>) =>
    task(
      { report: vi.fn() },
      {
        onCancellationRequested: vi.fn(),
      },
    ),
  );
  const showErrorMessage = vi.fn().mockResolvedValue(undefined);
  return {
    Position,
    Range,
    Diagnostic,
    EventEmitter: MockEventEmitter,
    diagnosticCollection,
    showErrorMessage,
    withProgress,
  };
});

vi.mock('vscode', () => ({
  Diagnostic: vscodeMocks.Diagnostic,
  DiagnosticSeverity: {
    Error: 0,
  },
  Disposable: class Disposable {
    constructor(private readonly disposeCallback: () => void) {}

    dispose(): void {
      this.disposeCallback();
    }
  },
  EventEmitter: vscodeMocks.EventEmitter,
  Position: vscodeMocks.Position,
  ProgressLocation: {
    Notification: 15,
  },
  Range: vscodeMocks.Range,
  languages: {
    createDiagnosticCollection: vi.fn(() => vscodeMocks.diagnosticCollection),
  },
  window: {
    showErrorMessage: vscodeMocks.showErrorMessage,
    withProgress: vscodeMocks.withProgress,
  },
}));

const sqlParserMocks = vi.hoisted(() => ({
  splitStatements: vi.fn(),
  parseSql: vi.fn(),
  checkReadOnly: vi.fn(),
}));

vi.mock('../src/sql/sqlParser', () => ({
  getSqlParserBinding: () => sqlParserMocks,
}));

import { QueryExecutionManager } from '../src/query/executionManager';

function createDocument(text: string) {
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
        if (remaining === 0) {
          return new vscodeMocks.Position(index, line.length);
        }

        remaining -= 1;
      }
    }

    const lastLineIndex = Math.max(lines.length - 1, 0);
    return new vscodeMocks.Position(lastLineIndex, (lines[lastLineIndex] ?? '').length);
  };

  return {
    languageId: 'sql',
    version: 1,
    uri: {
      toString: () => 'file:///query.sql',
    },
    getText: (range?: { start: { line: number; character: number }; end: { line: number; character: number } }) =>
      range ? text.slice(offsetAt(range.start), offsetAt(range.end)) : text,
    lineAt: (line: number) => ({
      text: lines[line] ?? '',
    }),
    offsetAt,
    positionAt,
  };
}

function createEditor(
  text: string,
  selection?: { start: { line: number; character: number }; end: { line: number; character: number } },
) {
  const document = createDocument(text);

  return {
    document,
    setDecorations: vi.fn(),
    selection:
      selection ??
      new vscodeMocks.Range(new vscodeMocks.Position(0, 0), new vscodeMocks.Position(0, 0)),
  };
}

function createManager(overrides: {
  stream?: (sql: string) => AsyncIterable<import('../src/drivers/interfaces').QueryResultPage>;
  resolveExecutableInput?: (
    editor: {
      document: ReturnType<typeof createDocument>;
      selection: { start: { line: number; character: number }; end: { line: number; character: number } };
    },
    configuration: { executeOnSelection: boolean },
  ) => Promise<import('../src/query/queryParametersManager').QueryParametersResolveResult>;
} = {}) {
  const streamSqls: string[] = [];
  const cancel = vi.fn();
  const historyState = {
    get: vi.fn().mockReturnValue([]),
    update: vi.fn().mockResolvedValue(undefined),
  };
  const createStreamQueryRequest = vi.fn((sql: string, options: Record<string, unknown>) => ({
    kind: 'stream',
    sql,
    ...options,
  }));
  const driverManager = {
    getDriver: vi.fn().mockReturnValue({
      features: {
        supportsCancellation: true,
      },
    }),
    getDriverDisplayName: vi.fn().mockReturnValue('Trino'),
    createStreamQueryRequest,
    stream: vi.fn((_: unknown, request: { sql: string }) => {
      streamSqls.push(request.sql);
      if (overrides.stream) {
        return overrides.stream(request.sql);
      }

      return (async function* () {
        yield {
          columns: [{ name: 'value' }],
          rows: [[request.sql]],
          pageNumber: 0,
          isLast: true,
          queryId: `${request.sql}-query`,
          stats: {
            executionTimeMs: 25,
          },
        };
      })();
    }),
    cancel,
  } as unknown as import('../src/managers/driverManager').DriverManager;
  const createdSessions: Array<{
    appendPage: ReturnType<typeof vi.fn>;
    complete: ReturnType<typeof vi.fn>;
    fail: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
  }> = [];
  const createSession = vi.fn(() => {
    const session = {
      appendPage: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
      cancel: vi.fn(),
    };
    createdSessions.push(session);
    return session;
  });
  const queryParametersManager = {
    resolveExecutableInput: vi.fn(async (editor, configuration) => {
      if (overrides.resolveExecutableInput) {
        return overrides.resolveExecutableInput(
          editor as never,
          configuration as never,
        );
      }

      const selectedText = editor.document.getText(editor.selection);
      const input =
        configuration.executeOnSelection && selectedText.trim().length > 0
          ? {
              sql: selectedText,
              selectionUsed: true,
              baseOffset: editor.document.offsetAt(editor.selection.start),
            }
          : editor.document.getText().trim().length > 0
            ? {
                sql: editor.document.getText(),
                selectionUsed: false,
                baseOffset: 0,
              }
            : undefined;

      if (!input) {
        return {
          kind: 'noSql',
          message: 'There is no SQL to run in the active editor.',
        } as const;
      }

      return {
        kind: 'resolved',
        fields: [],
        input: {
          ...input,
          templateSql: input.sql,
          hasParameters: false,
          parameterNames: [],
        },
      } as const;
    }),
    focusView: vi.fn().mockResolvedValue(undefined),
  } as unknown as import('../src/query/queryParametersManager').QueryParametersManager;

  return {
    manager: new QueryExecutionManager(
      driverManager,
      historyState,
      {
        createSession,
      } as unknown as import('../src/results/resultViewManager').ResultViewManager,
      queryParametersManager,
    ),
    driverManager,
    historyState,
    queryParametersManager,
    createStreamQueryRequest,
    streamSqls,
    cancel,
    createSession,
    createdSessions,
  };
}

describe('QueryExecutionManager', () => {
  const connection = {
    id: 'connection-1',
    name: 'Warehouse',
    driver: 'trino' as const,
    settings: {
      host: 'localhost',
      port: 8080,
      ssl: true,
      timeoutSeconds: 45,
    },
  };
  const postgresConnection = {
    id: 'connection-pg',
    name: 'Warehouse PG',
    driver: 'postgres' as const,
    settings: {
      host: 'localhost',
      port: 5432,
      ssl: true,
      timeoutSeconds: 45,
    },
  };
  const mysqlConnection = {
    id: 'connection-mysql',
    name: 'Warehouse MySQL',
    driver: 'mysql' as const,
    settings: {
      host: 'localhost',
      port: 3306,
      ssl: true,
      timeoutSeconds: 45,
    },
  };
  const mssqlConnection = {
    id: 'connection-mssql',
    name: 'Warehouse SQL Server',
    driver: 'mssql' as const,
    settings: {
      host: 'localhost',
      port: 1433,
      ssl: true,
      timeoutSeconds: 45,
    },
  };
  const verticaConnection = {
    id: 'connection-vertica',
    name: 'Warehouse Vertica',
    driver: 'vertica' as const,
    settings: {
      host: 'localhost',
      port: 5433,
      ssl: true,
      timeoutSeconds: 45,
    },
  };

  beforeEach(() => {
    sqlParserMocks.splitStatements.mockReset();
    sqlParserMocks.parseSql.mockReset();
    sqlParserMocks.checkReadOnly.mockReset();
    vscodeMocks.diagnosticCollection.set.mockReset();
    vscodeMocks.diagnosticCollection.delete.mockReset();
    vscodeMocks.withProgress.mockClear();
    vscodeMocks.showErrorMessage.mockReset();
  });

  it('executes the active selection when configured and records metadata', async () => {
    const selectionText = 'SELECT 2';
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: selectionText,
        startOffset: 0,
        endOffset: selectionText.length,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [{ index: 0, readOnly: true }],
    });

    const { createdSessions, manager, createSession, createStreamQueryRequest, historyState } = createManager();
    const editor = createEditor('SELECT 1;\nSELECT 2', {
      start: new vscodeMocks.Position(1, 0),
      end: new vscodeMocks.Position(1, selectionText.length),
    });

    const result = await manager.executeEditorQuery(editor as never, connection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('success');
    expect(createStreamQueryRequest).toHaveBeenCalledWith(
      selectionText,
      expect.objectContaining({
        pageSize: 1000,
        timeoutSeconds: 45,
      }),
    );
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionName: 'Warehouse',
        sql: selectionText,
        pageSize: 1000,
      }),
    );
    expect(createdSessions[0]?.appendPage).toHaveBeenCalledTimes(1);
    expect(createdSessions[0]?.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        executionTimeMs: 25,
        queryId: 'SELECT 2-query',
      }),
    );
    expect(historyState.update).toHaveBeenCalledWith(
      'dbeagle.queryHistory',
      expect.arrayContaining([
        expect.objectContaining({
          selectionUsed: true,
          statementCount: 1,
          sourceLength: selectionText.length,
        }),
      ]),
    );
    expect(manager.getExecutionAnnotations(editor.document as never)).toEqual([
      expect.objectContaining({
        title: '✓ 25ms',
        tooltip: expect.stringContaining('Warehouse'),
      }),
    ]);
  });

  it('executes split statements sequentially', async () => {
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: 'SELECT 1',
        startOffset: 0,
        endOffset: 8,
        terminated: true,
      },
      {
        index: 1,
        text: 'SELECT 2',
        startOffset: 10,
        endOffset: 18,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }, { statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [
        { index: 0, readOnly: true },
        { index: 1, readOnly: true },
      ],
    });

    const { manager, streamSqls, historyState } = createManager();
    const editor = createEditor('SELECT 1; SELECT 2');

    const result = await manager.executeEditorQuery(editor as never, connection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('success');
    expect(result.message).toBe('Query complete. Streamed 2 rows in 25ms.');
    expect(streamSqls).toEqual(['SELECT 1', 'SELECT 2']);
    expect(historyState.update).toHaveBeenCalledWith(
      'dbeagle.queryHistory',
      expect.arrayContaining([
        expect.objectContaining({
          statementCount: 2,
          totalRowCount: 2,
        }),
      ]),
    );
  });

  it('blocks mutating SQL and marks the statement range', async () => {
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: 'DELETE FROM orders',
        startOffset: 0,
        endOffset: 18,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'delete' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: false,
      statements: [
        {
          index: 0,
          readOnly: false,
          reason:
            'Only SELECT, WITH, EXPLAIN, SHOW, DESCRIBE, and USE statements are allowed in read-only mode.',
        },
      ],
    });

    const { manager, driverManager, historyState } = createManager();
    const editor = createEditor('DELETE FROM orders');

    const result = await manager.executeEditorQuery(editor as never, connection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('failed');
    expect(vscodeMocks.diagnosticCollection.set).toHaveBeenCalledTimes(1);
    expect(vscodeMocks.showErrorMessage).toHaveBeenCalledWith(
      'Only SELECT, WITH, EXPLAIN, SHOW, DESCRIBE, and USE statements are allowed in read-only mode.',
    );
    expect((driverManager as { stream: ReturnType<typeof vi.fn> }).stream).not.toHaveBeenCalled();
    expect(historyState.update).toHaveBeenCalledWith(
      'dbeagle.queryHistory',
      expect.arrayContaining([
        expect.objectContaining({
          outcome: 'failed',
          statementTypes: ['delete'],
        }),
      ]),
    );
  });

  it('truncates streamed results at the configured row limit', async () => {
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: 'SELECT value FROM numbers',
        startOffset: 0,
        endOffset: 25,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [{ index: 0, readOnly: true }],
    });

    const { cancel, createdSessions, manager } = createManager({
      stream: () =>
        (async function* () {
          yield {
            columns: [{ name: 'value' }],
            rows: [[1], [2]],
            pageNumber: 0,
            isLast: false,
            queryId: 'query-1',
          };
          yield {
            columns: [{ name: 'value' }],
            rows: [[3], [4]],
            pageNumber: 1,
            isLast: false,
            queryId: 'query-1',
            stats: {
              executionTimeMs: 40,
            },
          };
        })(),
    });
    const editor = createEditor('SELECT value FROM numbers');

    const result = await manager.executeEditorQuery(editor as never, connection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      resultGridMaxRows: 3,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('success');
    expect(result.message).toBe('Query complete. Streamed 3 rows in 40ms.');
    expect(createdSessions[0]?.appendPage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        rows: [[1], [2]],
      }),
    );
    expect(createdSessions[0]?.appendPage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        rows: [[3]],
      }),
    );
    expect(createdSessions[0]?.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        truncated: true,
        statusMessage: 'Result truncated at 3 rows to respect the configured DBeagle limit.',
      }),
    );
    expect(cancel).toHaveBeenCalledWith(connection, 'query-1');
  });

  it('preserves backend truncation on a final page below the frontend cap', async () => {
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: 'SELECT value FROM numbers',
        startOffset: 0,
        endOffset: 25,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [{ index: 0, readOnly: true }],
    });

    const { cancel, createdSessions, manager } = createManager({
      stream: () =>
        (async function* () {
          yield {
            columns: [{ name: 'value' }],
            rows: [[1], [2]],
            pageNumber: 0,
            isLast: false,
            queryId: 'query-1',
          };
          yield {
            columns: [{ name: 'value' }],
            rows: [[3]],
            pageNumber: 1,
            isLast: true,
            truncated: true,
            queryId: 'query-1',
            stats: {
              executionTimeMs: 40,
            },
          };
        })(),
    });
    const editor = createEditor('SELECT value FROM numbers');

    const result = await manager.executeEditorQuery(editor as never, connection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      resultGridMaxRows: 100,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('success');
    expect(result.message).toBe('Query complete. Streamed 3 rows in 40ms.');
    expect(createdSessions[0]?.appendPage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        rows: [[1], [2]],
      }),
    );
    expect(createdSessions[0]?.appendPage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        rows: [[3]],
      }),
    );
    expect(createdSessions[0]?.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        truncated: true,
        statusMessage: 'Result truncated at 3 rows to respect the configured DBeagle limit.',
      }),
    );
    expect(cancel).toHaveBeenCalledWith(connection, 'query-1');
  });

  it('treats row-limit stream teardown cancellation as a truncated success', async () => {
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: 'SELECT value FROM numbers',
        startOffset: 0,
        endOffset: 25,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [{ index: 0, readOnly: true }],
    });

    const { cancel, createdSessions, manager } = createManager({
      stream: () => {
        const pages = [
          {
            columns: [{ name: 'value' }],
            rows: [[1], [2]],
            pageNumber: 0,
            isLast: false,
            queryId: 'query-1',
          },
          {
            columns: [{ name: 'value' }],
            rows: [[3], [4]],
            pageNumber: 1,
            isLast: false,
            queryId: 'query-1',
            stats: {
              executionTimeMs: 40,
            },
          },
        ];
        let pageIndex = 0;

        return {
          [Symbol.asyncIterator]() {
            return this;
          },
          async next() {
            const page = pages[pageIndex];
            pageIndex += 1;
            return page ? { done: false as const, value: page } : { done: true as const, value: undefined };
          },
          async return() {
            throw new Error('The Trino query was cancelled.');
          },
        };
      },
    });
    const editor = createEditor('SELECT value FROM numbers');

    const result = await manager.executeEditorQuery(editor as never, connection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      resultGridMaxRows: 3,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('success');
    expect(result.message).toBe('Query complete. Streamed 3 rows in 40ms.');
    expect(createdSessions[0]?.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        truncated: true,
        statusMessage: 'Result truncated at 3 rows to respect the configured DBeagle limit.',
      }),
    );
    expect(createdSessions[0]?.fail).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith(connection, 'query-1');
  });

  it('highlights execution errors with line and column information', async () => {
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: 'SELECT 1\nFROM missing_table',
        startOffset: 0,
        endOffset: 27,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [{ index: 0, readOnly: true }],
    });

    const { createdSessions, manager } = createManager({
      stream: () =>
        (async function* () {
          yield* [];
          throw new Error('line 2:6: Column missing_table cannot be resolved');
        })(),
    });
    const editor = createEditor('SELECT 1\nFROM missing_table');

    const result = await manager.executeEditorQuery(editor as never, connection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('failed');
    expect(createdSessions[0]?.fail).toHaveBeenCalledWith('line 2:6: Column missing_table cannot be resolved');
    const diagnostic = vscodeMocks.diagnosticCollection.set.mock.calls[0][1][0];
    expect(diagnostic.range.start.line).toBe(1);
    expect(diagnostic.range.start.character).toBe(5);
    expect(result.message).toContain('Query failed for Warehouse.');
  });

  it('clamps diagnostic ranges when the reported column is past the line end', async () => {
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: 'SELECT 1\nFROM x',
        startOffset: 0,
        endOffset: 15,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [{ index: 0, readOnly: true }],
    });

    const { manager } = createManager({
      stream: () =>
        (async function* () {
          yield* [];
          throw new Error('line 2:100: Column x cannot be resolved');
        })(),
    });
    const editor = createEditor('SELECT 1\nFROM x');

    const result = await manager.executeEditorQuery(editor as never, connection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('failed');
    const diagnostic = vscodeMocks.diagnosticCollection.set.mock.calls[0][1][0];
    expect(diagnostic.range.start.line).toBe(1);
    expect(diagnostic.range.start.character).toBe(6);
    expect(diagnostic.range.end.character).toBe(6);
  });

  it('evaluates read-only safety against resolved SQL when parameters are present', async () => {
    const resolvedSql = 'SELECT 1; DELETE FROM users';
    const templateSql = 'SELECT $raw_sql';

    sqlParserMocks.splitStatements.mockImplementation((sql: string) => {
      if (sql === templateSql) {
        return [
          {
            index: 0,
            text: templateSql,
            startOffset: 0,
            endOffset: templateSql.length,
            terminated: false,
          },
        ];
      }

      return [
        {
          index: 0,
          text: 'SELECT 1',
          startOffset: 0,
          endOffset: 8,
          terminated: true,
        },
        {
          index: 1,
          text: 'DELETE FROM users',
          startOffset: 10,
          endOffset: 27,
          terminated: false,
        },
      ];
    });
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }, { statementType: 'delete' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: false,
      statements: [
        { index: 0, readOnly: true },
        { index: 1, readOnly: false, reason: 'Mutating SQL is blocked while DBeagle is read-only.' },
      ],
    });

    const { driverManager, manager } = createManager({
      resolveExecutableInput: async () => ({
        kind: 'resolved',
        fields: [],
        input: {
          sql: resolvedSql,
          templateSql,
          selectionUsed: false,
          baseOffset: 0,
          hasParameters: true,
          parameterNames: ['raw_sql'],
        },
      }),
    });
    const editor = createEditor(templateSql);

    const result = await manager.executeEditorQuery(editor as never, connection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('failed');
    expect(sqlParserMocks.checkReadOnly).toHaveBeenCalledWith(resolvedSql, 'trino');
    expect(driverManager.stream).not.toHaveBeenCalled();
  });

  it('passes resolved SQL into result sessions while keeping template SQL available', async () => {
    const resolvedSql = 'SELECT 42';
    const templateSql = 'SELECT $value';

    sqlParserMocks.splitStatements.mockImplementation((sql: string) => [
      {
        index: 0,
        text: sql,
        startOffset: 0,
        endOffset: sql.length,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [{ index: 0, readOnly: true }],
    });

    const { createSession, manager } = createManager({
      resolveExecutableInput: async () => ({
        kind: 'resolved',
        fields: [],
        input: {
          sql: resolvedSql,
          templateSql,
          selectionUsed: false,
          baseOffset: 0,
          hasParameters: true,
          parameterNames: ['value'],
        },
      }),
    });
    const editor = createEditor(templateSql);

    const result = await manager.executeEditorQuery(editor as never, connection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('success');
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sql: resolvedSql,
        templateSql,
      }),
    );
  });

  it('validates PostgreSQL queries with the PostgreSQL parser dialect', async () => {
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: "SELECT CURRENT_DATE - INTERVAL '6' MONTH",
        startOffset: 0,
        endOffset: 40,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [{ index: 0, readOnly: true }],
    });

    const { manager } = createManager();
    const editor = createEditor("SELECT CURRENT_DATE - INTERVAL '6' MONTH");

    const result = await manager.executeEditorQuery(editor as never, postgresConnection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('success');
    expect(sqlParserMocks.parseSql).toHaveBeenCalledWith(
      "SELECT CURRENT_DATE - INTERVAL '6' MONTH",
      'postgres',
    );
    expect(sqlParserMocks.checkReadOnly).toHaveBeenCalledWith(
      "SELECT CURRENT_DATE - INTERVAL '6' MONTH",
      'postgres',
    );
  });

  it('surfaces parser message text and location when MySQL validation fails', async () => {
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: 'WITH x AS (\nSELECT 1\nFROM demo',
        startOffset: 0,
        endOffset: 30,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockImplementation(() => {
      throw 'sql parser error: INTERVAL requires a unit after the literal value at Line: 2, Column: 1';
    });

    const { manager } = createManager();
    const editor = createEditor('WITH x AS (\nSELECT 1\nFROM demo');

    const result = await manager.executeEditorQuery(editor as never, mysqlConnection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('failed');
    expect(result.message).toContain(
      'sql parser error: INTERVAL requires a unit after the literal value at Line: 2, Column: 1',
    );
    const diagnostic = vscodeMocks.diagnosticCollection.set.mock.calls[0][1][0];
    expect(diagnostic.range.start.line).toBe(1);
    expect(diagnostic.range.start.character).toBe(0);
  });

  it('validates SQL Server queries with the SQL Server parser dialect', async () => {
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: 'SELECT TOP 5 [name] FROM [demo].[customers]',
        startOffset: 0,
        endOffset: 42,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [{ index: 0, readOnly: true }],
    });

    const { manager } = createManager();
    const editor = createEditor('SELECT TOP 5 [name] FROM [demo].[customers]');

    const result = await manager.executeEditorQuery(editor as never, mssqlConnection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('success');
    expect(sqlParserMocks.parseSql).toHaveBeenCalledWith(
      'SELECT TOP 5 [name] FROM [demo].[customers]',
      'mssql',
    );
    expect(sqlParserMocks.checkReadOnly).toHaveBeenCalledWith(
      'SELECT TOP 5 [name] FROM [demo].[customers]',
      'mssql',
    );
  });

  it('validates Vertica queries with the Vertica parser dialect', async () => {
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: "SELECT CURRENT_DATE - INTERVAL '6' MONTH",
        startOffset: 0,
        endOffset: 40,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [{ index: 0, readOnly: true }],
    });

    const { manager } = createManager();
    const editor = createEditor("SELECT CURRENT_DATE - INTERVAL '6' MONTH");

    const result = await manager.executeEditorQuery(editor as never, verticaConnection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    expect(result.outcome).toBe('success');
    expect(sqlParserMocks.parseSql).toHaveBeenCalledWith(
      "SELECT CURRENT_DATE - INTERVAL '6' MONTH",
      'vertica',
    );
    expect(sqlParserMocks.checkReadOnly).toHaveBeenCalledWith(
      "SELECT CURRENT_DATE - INTERVAL '6' MONTH",
      'vertica',
    );
  });

  it('emits execution state changes while a query is running', async () => {
    let releaseStream = () => undefined;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: 'SELECT 1',
        startOffset: 0,
        endOffset: 8,
        terminated: true,
      },
      {
        index: 1,
        text: 'SELECT 2',
        startOffset: 10,
        endOffset: 18,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }, { statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [
        { index: 0, readOnly: true },
        { index: 1, readOnly: true },
      ],
    });

    const { manager } = createManager({
      stream: (sql) =>
        (async function* () {
          await streamGate;
          yield {
            columns: [{ name: 'value' }],
            rows: [[sql]],
            pageNumber: 0,
            isLast: true,
            queryId: `${sql}-query`,
            stats: {
              executionTimeMs: 25,
            },
          };
        })(),
    });
    const editor = createEditor('SELECT 1; SELECT 2');
    const states: Array<{
      activeExecutionCount: number;
      activeStatementCount: number;
      connectionNames: string[];
    }> = [];
    const disposable = manager.onDidChangeExecutionState((state) => {
      states.push({
        activeExecutionCount: state.activeExecutionCount,
        activeStatementCount: state.activeStatementCount,
        connectionNames: [...state.connectionNames],
      });
    });

    const pendingExecution = manager.executeEditorQuery(editor as never, connection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });
    await Promise.resolve();

    expect(manager.getExecutionState()).toEqual({
      activeExecutionCount: 1,
      activeStatementCount: 2,
      connectionNames: ['Warehouse'],
    });
    expect(states[0]).toEqual({
      activeExecutionCount: 1,
      activeStatementCount: 2,
      connectionNames: ['Warehouse'],
    });

    releaseStream();
    await pendingExecution;

    expect(manager.getExecutionState()).toEqual({
      activeExecutionCount: 0,
      activeStatementCount: 0,
      connectionNames: [],
    });
    expect(states.at(-1)).toEqual({
      activeExecutionCount: 0,
      activeStatementCount: 0,
      connectionNames: [],
    });

    disposable.dispose();
  });

  it('stores success annotations at the start of the statement range', async () => {
    const sql = 'SELECT 1';
    sqlParserMocks.splitStatements.mockReturnValue([
      {
        index: 0,
        text: sql,
        startOffset: 0,
        endOffset: sql.length,
        terminated: false,
      },
    ]);
    sqlParserMocks.parseSql.mockReturnValue({
      statements: [{ statementType: 'query' }],
    });
    sqlParserMocks.checkReadOnly.mockReturnValue({
      readOnly: true,
      statements: [{ index: 0, readOnly: true }],
    });

    const { manager } = createManager();
    const editor = createEditor(sql);

    await manager.executeEditorQuery(editor as never, connection, {
      executeOnSelection: true,
      resultGridPageSize: 1000,
      queryTimeoutSeconds: 300,
      blockMutations: true,
      resultGridMaxRows: 100000,
      resultGridDefaultView: 'grid',
      resultGridDetachPosition: 'beside',
      chartDefaultType: 'bar',
      chartRespectTheme: true,
      nativeThreads: 0,
    });

    const [annotation] = manager.getExecutionAnnotations(editor.document as never);

    expect(annotation).toBeDefined();
    expect(annotation?.title).toBe('✓ 25ms');
    expect(annotation?.range.start).toEqual(new vscodeMocks.Position(0, 0));
    expect(annotation?.range.end).toEqual(new vscodeMocks.Position(0, 0));
  });
});
