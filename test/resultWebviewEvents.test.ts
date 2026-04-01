import { describe, expect, it } from 'vitest';

import {
  resolveButtonMessage,
  resolveChangeMessage,
  resolveGridKeyboardAction,
  resolveInputMessage,
} from '../webview/results/events';
import { setSelection, syncSessionPresentationState } from '../webview/results/state';
import type { ResultSessionViewModel } from '../webview/results/types';

function createSession(): ResultSessionViewModel {
  return {
    id: 'session-events',
    documentLabel: 'query.sql',
    connectionName: 'Warehouse',
    sql: 'SELECT id, total FROM orders WHERE total > 10',
    sqlPreview: 'SELECT id, total FROM orders',
    statementType: 'query',
    statementIndex: 0,
    totalStatements: 1,
    selectionUsed: false,
    status: 'success',
    statusMessage: 'Query complete.',
    queryId: 'query-1',
    executionTimeMs: 1250,
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z',
    finalized: true,
    truncated: false,
    canCancel: false,
    canInteract: true,
    pageIndex: 1,
    pageSize: 100,
    pageSizeOptions: [50, 100, 250],
    pageCount: 3,
    materializedRows: 3,
    visibleRows: 3,
    pageCountMaterialized: 1,
    pageAvailable: true,
    searchQuery: '',
    filters: [],
    columns: [{ name: 'id', type: 'bigint' }, { name: 'total', type: 'double' }],
    rows: [[1, 9.5], [2, 10.25], [3, 12.75]],
    chart: {
      available: true,
      viewMode: 'grid',
      canInteract: true,
      selectedType: 'bar',
      supportedTypes: ['bar', 'line', 'pie', 'scatter'],
      xOptions: [{ index: 0, name: 'id', type: 'bigint', role: 'numeric' }],
      yOptions: [{ index: 1, name: 'total', type: 'double', role: 'numeric' }],
      xColumnIndex: 0,
      yColumnIndex: 1,
      truncated: false,
      categories: [],
      points: [],
      respectTheme: true,
    },
  };
}

describe('results webview events', () => {
  it('maps search and filter inputs into result messages', () => {
    expect(resolveInputMessage({ id: 'search-input', value: 'Ada' })).toEqual({
      type: 'setSearch',
      query: 'Ada',
    });
    expect(resolveInputMessage({ id: 'filter-1', value: 'west', filterColumn: '1' })).toEqual({
      type: 'setFilter',
      columnIndex: 1,
      value: 'west',
    });
  });

  it('clamps page changes and updates chart mapping from select controls', () => {
    const session = createSession();

    expect(resolveChangeMessage(session, { id: 'page-input', value: '9' })).toEqual({
      pageDraft: '3',
      message: {
        type: 'requestPage',
        pageIndex: 2,
      },
    });
    expect(resolveChangeMessage(session, { id: 'chart-y-column', value: '0' })).toEqual({
      message: {
        type: 'setChartMapping',
        xColumnIndex: 0,
        yColumnIndex: 0,
      },
    });
  });

  it('resolves button actions for selection copy and export actions', () => {
    const session = createSession();
    syncSessionPresentationState(session);
    setSelection(session, {
      kind: 'cell',
      anchor: { rowIndex: 0, columnPosition: 0 },
      focus: { rowIndex: 1, columnPosition: 1 },
    });

    expect(resolveButtonMessage(session, { id: 'copy-selection' }, undefined)).toEqual({
      type: 'copyText',
      text: '1\t9.5\n2\t10.25',
      label: 'Copied the selected grid values.',
    });
    expect(resolveButtonMessage(session, { id: 'copy-sql' }, undefined)).toEqual({
      type: 'copyText',
      text: 'SELECT id, total FROM orders WHERE total > 10',
      label: 'Copied the rendered SQL.',
    });
    expect(resolveButtonMessage(session, { id: 'export-json', exportFormat: 'json' }, undefined)).toEqual({
      type: 'export',
      format: 'json',
    });
    expect(
      resolveButtonMessage(
        session,
        { id: 'export-png', exportFormat: 'png' },
        'data:image/png;base64,cG5n',
      ),
    ).toEqual({
      type: 'exportChart',
      dataUrl: 'data:image/png;base64,cG5n',
    });
  });

  it('handles keyboard navigation and escape in the result grid', () => {
    const session = createSession();

    expect(
      resolveGridKeyboardAction({
        session,
        selection: undefined,
        key: 'ArrowRight',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
      }),
    ).toEqual({
      handled: true,
      nextSelection: {
        kind: 'cell',
        anchor: { rowIndex: 0, columnPosition: 1 },
        focus: { rowIndex: 0, columnPosition: 1 },
      },
    });

    expect(
      resolveGridKeyboardAction({
        session,
        selection: {
          kind: 'cell',
          anchor: { rowIndex: 1, columnPosition: 0 },
          focus: { rowIndex: 1, columnPosition: 0 },
        },
        key: 'Escape',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
      }),
    ).toEqual({
      handled: true,
      clearSelection: true,
    });
  });
});
