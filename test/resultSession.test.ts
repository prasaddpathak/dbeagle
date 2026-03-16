import type { TextEditor } from 'vscode';
import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({}));

import type { DBeagleConfiguration } from '../src/config';
import type { NativeResultPageInput, NativeResultStoreApi, NativeViewOptions } from '../src/native/nativeBinding';
import { QueryResultSession } from '../src/results/session';

function createConfiguration(): DBeagleConfiguration {
  return {
    resultGridPageSize: 100,
    resultGridMaxRows: 100000,
    resultGridDefaultView: 'grid',
    resultGridDetachPosition: 'beside',
    queryTimeoutSeconds: 300,
    executeOnSelection: true,
    blockMutations: true,
    chartDefaultType: 'bar',
    chartRespectTheme: true,
    nativeThreads: 0,
  };
}

function createEditor(filePath = '/workspace/query.sql'): TextEditor {
  return {
    document: {
      uri: {
        fsPath: filePath,
        path: filePath,
        toString: () => `file://${filePath}`,
      },
      fileName: filePath,
    },
    viewColumn: 1,
  } as unknown as TextEditor;
}

function createStoreHarness() {
  const state: {
    columns: readonly { readonly name: string; readonly type?: string }[];
    rows: readonly unknown[][];
    finalized: boolean;
  } = {
    columns: [],
    rows: [],
    finalized: false,
  };

  const getVisibleRows = (_options?: NativeViewOptions) => state.rows;

  const store: NativeResultStoreApi = {
    appendPage: vi.fn((page: NativeResultPageInput) => {
      state.columns = page.columns;
      state.rows = [...state.rows, ...page.rows];
      return state.rows.length;
    }),
    finalize: vi.fn(() => {
      state.finalized = true;
    }),
    isFinalized: vi.fn(() => state.finalized),
    rowCount: vi.fn(() => state.rows.length),
    countRows: vi.fn((options?: NativeViewOptions) => getVisibleRows(options).length),
    getPage: vi.fn((offset: number, limit: number, options?: NativeViewOptions) => {
      const visibleRows = getVisibleRows(options);
      return {
        columns: state.columns,
        rows: visibleRows.slice(offset, offset + limit),
        offset,
        limit,
        totalRows: state.rows.length,
        visibleRows: visibleRows.length,
        finalized: state.finalized,
      };
    }),
    chart: vi.fn(() => {
      throw new Error('Chart generation should not be requested for typeless test columns.');
    }),
    exportCsv: vi.fn((_filePath: string, _options?: NativeViewOptions) => getVisibleRows().length),
    exportJson: vi.fn((_filePath: string, _options?: NativeViewOptions) => getVisibleRows().length),
  };

  return { store };
}

function createSession() {
  const harness = createStoreHarness();
  const session = new QueryResultSession(
    'session-1',
    {
      editor: createEditor(),
      connectionName: 'Warehouse',
      sql: 'SELECT * FROM sales.orders',
      pageSize: 100,
      statementIndex: 0,
      totalStatements: 1,
      statementType: 'query',
      selectionUsed: false,
      cancel: vi.fn(),
    },
    vi.fn(),
    {
      createResultStore: () => harness.store,
    },
    createConfiguration(),
  );

  return {
    session,
    store: harness.store,
  };
}

describe('QueryResultSession', () => {
  it('renders the concise completion status message', () => {
    const { session } = createSession();

    session.appendPage({
      columns: [{ name: 'customer_name' }, { name: 'city' }],
      rows: [['Ada', 'London'], ['Grace', 'New York']],
      pageNumber: 0,
      isLast: true,
      stats: {
        executionTimeMs: 1230,
      },
    });
    session.complete({
      executionTimeMs: 1230,
    });

    expect(session.toViewModel().statusMessage).toBe('Query complete. Streamed 2 rows in 1.23s.');
  });

  it('passes the active sort, filter, and search options into exports', () => {
    const { session, store } = createSession();

    session.appendPage({
      columns: [{ name: 'customer_name' }, { name: 'city' }],
      rows: [['Ada', 'London'], ['Grace', 'New York']],
      pageNumber: 0,
      isLast: true,
    });
    session.complete();
    session.toggleSort(1);
    session.setFilter(0, 'Ada');
    session.setSearchQuery('London');

    session.export('csv', '/tmp/results.csv');
    session.export('json', '/tmp/results.json');

    expect(store.exportCsv).toHaveBeenCalledWith('/tmp/results.csv', {
      sort: [{ column: 1, direction: 'asc', nulls: 'last' }],
      filters: [{ column: 0, operator: 'contains', value: 'Ada', caseSensitive: false }],
      search: { query: 'London', caseSensitive: false },
    });
    expect(store.exportJson).toHaveBeenCalledWith('/tmp/results.json', {
      sort: [{ column: 1, direction: 'asc', nulls: 'last' }],
      filters: [{ column: 0, operator: 'contains', value: 'Ada', caseSensitive: false }],
      search: { query: 'London', caseSensitive: false },
    });
  });
});
