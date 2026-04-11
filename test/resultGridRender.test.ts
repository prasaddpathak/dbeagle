import { describe, expect, it } from 'vitest';

import { renderGridCard } from '../webview/results/renderGrid';
import type { ResultSessionViewModel } from '../webview/results/types';

function createSession(): ResultSessionViewModel {
  return {
    id: 'session-grid-render',
    documentLabel: 'query.sql',
    connectionName: 'Warehouse',
    sql: 'SELECT id, total FROM orders',
    sqlPreview: 'SELECT id, total FROM orders',
    statementType: 'query',
    statementIndex: 0,
    totalStatements: 1,
    selectionUsed: false,
    status: 'success',
    statusMessage: 'Query complete.',
    queryId: 'query-1',
    executionTimeMs: 30,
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
    materializedRows: 2,
    visibleRows: 2,
    pageCountMaterialized: 1,
    pageAvailable: true,
    searchQuery: '',
    filters: [],
    columns: [
      { name: 'id', type: 'bigint' },
      { name: 'total', type: 'double' },
    ],
    rows: [
      [1, 9.5],
      [2, 10.25],
    ],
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

describe('result grid rendering', () => {
  it('renders sticky header, filter, and row-index hooks without pinning the first data column', () => {
    const html = renderGridCard(createSession());

    expect(html).toContain('class="row-num mono sticky-row-index sticky-header-cell sticky-corner"');
    expect(html).toContain('class="row-num sticky-row-index sticky-filter-cell sticky-corner"');
    expect(html).toContain('class="sticky-header-cell"');
    expect(html).toContain('class="sticky-filter-cell ');
    expect(html).toContain('sticky-corner');
    expect((html.match(/sticky-row-index/g) ?? []).length).toBe(4);
    expect((html.match(/sticky-corner/g) ?? []).length).toBe(2);
    expect(html).not.toContain('pinned-column');
    expect(html).not.toContain('result-cell sticky-row-index');
  });

  it('renders a completion card for successful non-tabular statements', () => {
    const html = renderGridCard({
      ...createSession(),
      sql: 'DROP TABLE demo.addresses',
      sqlPreview: 'DROP TABLE demo.addresses',
      statementType: 'drop',
      statusMessage: 'Query complete. Streamed 0 rows in 12ms.',
      materializedRows: 0,
      visibleRows: 0,
      rows: [],
      columns: [],
    });

    expect(html).toContain('DROP completed');
    expect(html).not.toContain('No rows on this page.');
  });
});
