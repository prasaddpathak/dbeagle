import { describe, expect, it } from 'vitest';

import {
  buildSelectionText,
  getColumnWidth,
  getSelection,
  moveColumn,
  setColumnWidth,
  setSelection,
  syncSessionPresentationState,
} from '../webview/results/state';
import type { ResultSessionViewModel } from '../webview/results/types';

function createSession(id: string, rows: readonly unknown[][]): ResultSessionViewModel {
  return {
    id,
    documentLabel: 'query.sql',
    connectionName: 'Warehouse',
    sql: 'SELECT id, name FROM users',
    sqlPreview: 'SELECT id, name FROM users',
    statementType: 'query',
    statementIndex: 0,
    totalStatements: 1,
    selectionUsed: false,
    status: 'success',
    statusMessage: 'Query complete.',
    queryId: 'query-1',
    executionTimeMs: 42,
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z',
    finalized: true,
    truncated: false,
    canCancel: false,
    canInteract: true,
    pageIndex: 0,
    pageSize: 100,
    pageSizeOptions: [50, 100, 250],
    pageCount: 1,
    materializedRows: rows.length,
    visibleRows: rows.length,
    pageCountMaterialized: 1,
    pageAvailable: true,
    searchQuery: '',
    filters: [],
    columns: [{ name: 'id' }, { name: 'name' }],
    rows,
    chart: {
      available: false,
      viewMode: 'grid',
      canInteract: false,
      selectedType: 'bar',
      supportedTypes: [],
      xOptions: [],
      yOptions: [],
      truncated: false,
      categories: [],
      points: [],
      respectTheme: true,
    },
  };
}

describe('results webview state', () => {
  it('builds copied grid text using the current column order', () => {
    const session = createSession('session-copy', [
      [1, 'Ada'],
      [2, 'Grace'],
    ]);

    syncSessionPresentationState(session);
    moveColumn(session, 1, 0);
    setSelection(session, {
      kind: 'cell',
      anchor: { rowIndex: 0, columnPosition: 0 },
      focus: { rowIndex: 1, columnPosition: 1 },
    });

    expect(buildSelectionText(session)).toBe('Ada\t1\nGrace\t2');
  });

  it('clears row selections when the session data changes', () => {
    const initialSession = createSession('session-refresh', [
      [1, 'Ada'],
      [2, 'Grace'],
    ]);

    syncSessionPresentationState(initialSession);
    setSelection(initialSession, {
      kind: 'row',
      anchorRowIndex: 0,
      focusRowIndex: 1,
    });

    const refreshedSession = createSession('session-refresh', [[3, 'Carla']]);
    syncSessionPresentationState(refreshedSession);

    expect(getSelection(refreshedSession)).toBeUndefined();
    expect(buildSelectionText(refreshedSession)).toBeUndefined();
  });

  it('scopes column widths to each session', () => {
    const sessionA = createSession('session-a', [[1, 'Ada']]);
    const sessionB = createSession('session-b', [[2, 'Grace']]);

    syncSessionPresentationState(sessionA);
    syncSessionPresentationState(sessionB);
    setColumnWidth(sessionA, 0, 240);

    expect(getColumnWidth(sessionA, 0)).toBe(240);
    expect(getColumnWidth(sessionB, 0)).toBe(180);
  });
});
