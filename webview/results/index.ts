import {
  RESULT_CHART_TYPES,
  isResultChartType,
} from '../../src/results/charting';
import type { ChartColumnOption, ResultChartType, ResultViewMode } from '../../src/results/charting';

declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void };
  }
}

interface ColumnMetadata {
  readonly name: string;
  readonly type?: string;
}

interface ResultSortState {
  readonly columnIndex: number;
  readonly direction: 'asc' | 'desc';
}

interface ResultFilterState {
  readonly columnIndex: number;
  readonly value: string;
}

interface ResultCellSelection {
  readonly rowIndex: number;
  readonly columnIndex: number;
}

interface OrderedColumn {
  readonly originalIndex: number;
  readonly visibleIndex: number;
  readonly column: ColumnMetadata;
}

interface GridCellPosition {
  readonly rowIndex: number;
  readonly columnPosition: number;
}

type GridSelection =
  | {
      readonly kind: 'cell';
      readonly anchor: GridCellPosition;
      readonly focus: GridCellPosition;
    }
  | {
      readonly kind: 'row';
      readonly anchorRowIndex: number;
      readonly focusRowIndex: number;
    }
  | {
      readonly kind: 'column';
      readonly anchorColumnPosition: number;
      readonly focusColumnPosition: number;
    };

interface ResultChartCategoryDatum {
  readonly label: string;
  readonly value: number;
}

interface ResultChartScatterDatum {
  readonly x: number;
  readonly y: number;
  readonly label: string;
}

interface ResultChartViewModel {
  readonly available: boolean;
  readonly viewMode: ResultViewMode;
  readonly canInteract: boolean;
  readonly selectedType: ResultChartType;
  readonly supportedTypes: readonly ResultChartType[];
  readonly xOptions: readonly ChartColumnOption[];
  readonly yOptions: readonly ChartColumnOption[];
  readonly xColumnIndex?: number;
  readonly yColumnIndex?: number;
  readonly source?: 'aggregated' | 'sampled';
  readonly truncated: boolean;
  readonly categories: readonly ResultChartCategoryDatum[];
  readonly points: readonly ResultChartScatterDatum[];
  readonly reason?: string;
  readonly respectTheme: boolean;
}

interface ResultSessionViewModel {
  readonly id: string;
  readonly documentLabel: string;
  readonly connectionName: string;
  readonly sqlPreview: string;
  readonly statementType: string;
  readonly statementIndex: number;
  readonly totalStatements: number;
  readonly selectionUsed: boolean;
  readonly status: 'streaming' | 'success' | 'cancelled' | 'failed';
  readonly statusMessage: string;
  readonly errorMessage?: string;
  readonly queryId?: string;
  readonly executionTimeMs?: number;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly finalized: boolean;
  readonly canCancel: boolean;
  readonly canInteract: boolean;
  readonly pageIndex: number;
  readonly pageSize: number;
  readonly pageSizeOptions: readonly number[];
  readonly pageCount: number;
  readonly materializedRows: number;
  readonly visibleRows: number;
  readonly pageCountMaterialized: number;
  readonly pageAvailable: boolean;
  readonly searchQuery: string;
  readonly sort?: ResultSortState;
  readonly filters: readonly ResultFilterState[];
  readonly selectedCell?: ResultCellSelection;
  readonly columns: readonly ColumnMetadata[];
  readonly rows: readonly unknown[][];
  readonly chart: ResultChartViewModel;
}

interface ExtensionStateMessage {
  readonly type: 'state';
  readonly session?: ResultSessionViewModel;
  readonly mainView: boolean;
}

const vscode = window.acquireVsCodeApi?.();
const root = document.getElementById('app');

const filterTimers = new Map<number, number>();
const columnWidths = new Map<number, number>();
const sessionSelections = new Map<string, GridSelection>();
const sessionColumnOrders = new Map<string, number[]>();
const sessionColumnSignatures = new Map<string, string>();
const sessionDataSignatures = new Map<string, string>();
type ChartInstance = {
  destroy(): void;
  toBase64Image(type?: string, quality?: number): string;
};

type ChartConstructor = new (canvas: HTMLCanvasElement, config: unknown) => ChartInstance;

let chartJsModulePromise: Promise<{ default: ChartConstructor }> | undefined;
let chartInstance: ChartInstance | undefined;

let currentState: ExtensionStateMessage = {
  type: 'state',
  mainView: document.body.dataset.mainView === 'true',
};
let pageDraft = '1';
let searchDraft = '';
let eventsBound = false;
let exportMenuOpen = false;
let detailsMenuOpen = false;
let draggedColumnPosition: number | undefined;

interface FocusSnapshot {
  readonly selector: string;
  readonly selectionStart?: number | null;
  readonly selectionEnd?: number | null;
}

interface GridScrollSnapshot {
  readonly left: number;
  readonly top: number;
}

function postMessage(message: unknown): void {
  vscode?.postMessage(message);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderIcon(
  name:
    | 'success'
    | 'failed'
    | 'cancelled'
    | 'streaming'
    | 'grid'
    | 'chart'
    | 'play'
    | 'connection'
    | 'copy'
    | 'download'
    | 'cancel'
    | 'detach'
    | 'csv'
    | 'json'
    | 'png'
    | 'chevron'
    | 'chevronLeft'
    | 'chevronRight'
    | 'info',
): string {
  switch (name) {
    case 'success':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 4.6 6.6 11.2 2.8 7.4l1-1 2.8 2.8 5.6-5.6z" fill="currentColor"/></svg>';
    case 'failed':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.3 3.3 3.7 3.7 3.7-3.7 1 1L9 8l3.7 3.7-1 1L8 9 4.3 12.7l-1-1L7 8 3.3 4.3z" fill="currentColor"/></svg>';
    case 'cancelled':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8a5 5 0 1 0 10 0A5 5 0 0 0 3 8Zm1.2 0a3.8 3.8 0 0 1 6.2-2.9l-5.1 5.1A3.8 3.8 0 0 1 4.2 8Zm6.5 2.9 5.1-5.1A3.8 3.8 0 0 1 10.7 10.9Z" transform="translate(-1)" fill="currentColor"/></svg>';
    case 'streaming':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="currentColor"/></svg>';
    case 'grid':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 2h13v11h-13Zm1 1v2h11V3Zm0 3v2h3V6Zm4 0v2h3V6Zm4 0v2h3V6Zm-8 3v3h3V9Zm4 0v3h3V9Zm4 0v3h3V9Z" fill="currentColor"/></svg>';
    case 'chart':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 13h12v1H1V2h1Zm2-1H3V7h1Zm4 0H6V4h2Zm4 0h-2V6h2Z" fill="currentColor"/></svg>';
    case 'play':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3.5v9l8-4.5Z" fill="currentColor"/></svg>';
    case 'connection':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 2a2.5 2.5 0 0 0-2.45 2H2v2h2.05A2.5 2.5 0 1 0 6.5 2Zm0 1.2a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6ZM9.5 8a2.5 2.5 0 0 0-2.45 2H2v2h5.05A2.5 2.5 0 1 0 9.5 8Zm0 1.2a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6ZM10 5h4v1.2h-4Zm2 5h2v1.2h-2Z" fill="currentColor"/></svg>';
    case 'copy':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 2h7v9H5Zm1 1v7h5V3ZM3 5h1v8h7v1H3Z" fill="currentColor"/></svg>';
    case 'download':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7 2h2v6h2.5L8 11.5 4.5 8H7Zm-4 10h10v2H3Z" fill="currentColor"/></svg>';
    case 'cancel':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3h10v10H3Zm1 1v8h8V4Z" fill="currentColor"/></svg>';
    case 'detach':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h7v1H3v8h8V7h1v6H2Zm7-1h5v5h-1V3.7L8.4 8.3 7.7 7.6 12.3 3H9Z" fill="currentColor"/></svg>';
    case 'csv':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h12v10H2Zm1 1v8h10V4Zm1 2h2v1H4Zm0 2h2v1H4Zm0 2h2v1H4Zm3-4h5v1H7Zm0 2h5v1H7Zm0 2h5v1H7Z" fill="currentColor"/></svg>';
    case 'json':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3H5C4.4 3 4 3.4 4 4v2c0 .6-.4 1-1 1v2c.6 0 1 .4 1 1v2c0 .6.4 1 1 1h1v-1H5V9.5C5 8.7 4.7 8.2 4.2 8c.5-.2.8-.7.8-1.5V4h1Zm4 0v1h1v2.5c0 .8.3 1.3.8 1.5-.5.2-.8.7-.8 1.5V12h-1v1h1c.6 0 1-.4 1-1v-2c0-.6.4-1 1-1V7c-.6 0-1-.4-1-1V4c0-.6-.4-1-1-1Z" fill="currentColor"/></svg>';
    case 'png':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2h7l3 3v9H3Zm1 1v10h8V6H9V3Zm5 0v2h2Z" fill="currentColor"/></svg>';
    case 'chevron':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m5.5 6 2.5 2.5L10.5 6l1 1L8 10.5 4.5 7z" fill="currentColor"/></svg>';
    case 'chevronLeft':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.8 3.8 5.6 8l4.2 4.2-1 1L3.6 8l5.2-5.2Z" fill="currentColor"/></svg>';
    case 'chevronRight':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6.2 3.8 1-1L12.4 8l-5.2 5.2-1-1L10.4 8Z" fill="currentColor"/></svg>';
    case 'info':
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2a6 6 0 1 0 6 6A6 6 0 0 0 8 2Zm0 2.2a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8Zm1 7.6H7V7h2Z" fill="currentColor"/></svg>';
  }
}

function formatValue(value: unknown): string {
  if (value === null) {
    return 'NULL';
  }

  if (value === undefined) {
    return '';
  }

  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '[Object]';
    }
  }

  return String(value);
}

function formatDuration(milliseconds: number | undefined): string {
  if (milliseconds === undefined) {
    return '';
  }

  if (milliseconds < 1000) {
    return `${milliseconds}ms`;
  }

  return `${(milliseconds / 1000).toFixed(2)}s`;
}

function formatCount(value: number): string {
  return new Intl.NumberFormat().format(value);
}

function renderTypeGlyph(type: string | undefined): string {
  const normalized = (type ?? '').toLowerCase();

  if (normalized.includes('timestamp')) {
    return '<span class="type-glyph" title="timestamp"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2a6 6 0 1 0 6 6A6 6 0 0 0 8 2Zm0 1.2A4.8 4.8 0 1 1 3.2 8 4.8 4.8 0 0 1 8 3.2Zm-.6 1.6h1.2v3l2 1.2-.6 1-2.6-1.5Z" fill="currentColor"/></svg></span>';
  }

  if (normalized === 'date') {
    return '<span class="type-glyph" title="date"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2h1v2H4Zm7 0h1v2h-1ZM2 4h12v10H2Zm1 2v7h10V6Z" fill="currentColor"/></svg></span>';
  }

  if (normalized.includes('double') || normalized.includes('real') || normalized.includes('float') || normalized.includes('decimal')) {
    return '<span class="type-glyph type-text" title="' + escapeHtml(type ?? 'number') + '">1.23</span>';
  }

  if (normalized.includes('int') || normalized.includes('bigint') || normalized.includes('smallint') || normalized.includes('tinyint')) {
    return '<span class="type-glyph type-text" title="' + escapeHtml(type ?? 'integer') + '">#</span>';
  }

  if (normalized.includes('char') || normalized.includes('string') || normalized.includes('varchar')) {
    return '<span class="type-glyph type-text" title="' + escapeHtml(type ?? 'text') + '">abc</span>';
  }

  if (normalized.includes('bool')) {
    return '<span class="type-glyph type-text" title="' + escapeHtml(type ?? 'boolean') + '">T/F</span>';
  }

  if (normalized.includes('json')) {
    return '<span class="type-glyph type-text" title="' + escapeHtml(type ?? 'json') + '">{ }</span>';
  }

  return `<span class="type-glyph type-text" title="${escapeHtml(type ?? 'unknown')}">•</span>`;
}

function highlightMatch(value: string, query: string): string {
  if (query.trim().length === 0) {
    return escapeHtml(value);
  }

  const haystack = value.toLowerCase();
  const needle = query.toLowerCase();
  const index = haystack.indexOf(needle);
  if (index < 0) {
    return escapeHtml(value);
  }

  const before = escapeHtml(value.slice(0, index));
  const match = escapeHtml(value.slice(index, index + query.length));
  const after = escapeHtml(value.slice(index + query.length));
  return `${before}<mark>${match}</mark>${after}`;
}

function renderStatusSummary(session: ResultSessionViewModel): string {
  const icon =
    session.status === 'success'
      ? 'success'
      : session.status === 'failed'
        ? 'failed'
        : session.status === 'cancelled'
          ? 'cancelled'
          : 'streaming';
  const label =
    session.status === 'success'
      ? 'Completed'
      : session.status === 'failed'
        ? 'Failed'
        : session.status === 'cancelled'
          ? 'Cancelled'
          : 'Running';
  const title = session.errorMessage ?? session.statusMessage;
  const duration = formatDuration(session.executionTimeMs);

  if (session.status === 'failed' || session.status === 'cancelled') {
    return `
      <span class="status-pill ${escapeHtml(session.status)} icon-only" title="${escapeHtml(title)}" aria-label="${escapeHtml(label)}">
        <span class="icon icon-${icon}">${renderIcon(icon)}</span>
      </span>
    `;
  }

  return `
    <span class="status-pill ${escapeHtml(session.status)}" title="${escapeHtml(title)}">
      <span class="icon icon-${icon}">${renderIcon(icon)}</span>
      <span>${escapeHtml(label)}</span>
      ${duration ? `<span class="dim">${escapeHtml(duration)}</span>` : ''}
    </span>
  `;
}

function renderActionButton(
  id: string,
  icon: Parameters<typeof renderIcon>[0],
  label: string,
  disabled = false,
  pressed = false,
  text = '',
): string {
  return `
    <button
      id="${id}"
      class="icon-button ${text ? 'with-text' : ''}"
      title="${escapeHtml(label)}"
      aria-label="${escapeHtml(label)}"
      ${pressed ? 'aria-pressed="true"' : ''}
      ${disabled ? 'disabled' : ''}
    >
      <span class="icon">${renderIcon(icon)}</span>
      ${text ? `<span class="button-text">${escapeHtml(text)}</span>` : ''}
    </button>
  `;
}

function renderExportMenu(session: ResultSessionViewModel): string {
  const items =
    session.chart.viewMode === 'chart'
      ? [{ id: 'png', label: 'Export PNG', icon: 'png' as const }]
      : [
          { id: 'csv', label: 'Export CSV', icon: 'csv' as const },
          { id: 'json', label: 'Export JSON', icon: 'json' as const },
        ];

  return `
    <div class="menu-wrap">
      <button
        id="export-toggle"
        class="icon-button menu-toggle"
        title="Export"
        aria-label="Export"
        aria-expanded="${exportMenuOpen ? 'true' : 'false'}"
      >
        <span class="icon">${renderIcon('download')}</span>
        <span class="icon chevron">${renderIcon('chevron')}</span>
      </button>
      <div class="menu ${exportMenuOpen ? 'open' : ''}" id="export-menu" role="menu">
        ${items
          .map(
            (item) => `
              <button class="menu-item" data-export-format="${item.id}" role="menuitem">
                <span class="icon">${renderIcon(item.icon)}</span>
                <span>${escapeHtml(item.label)}</span>
              </button>
            `,
          )
          .join('')}
      </div>
    </div>
  `;
}

function getFilterValue(session: ResultSessionViewModel, columnIndex: number): string {
  return session.filters.find((filter) => filter.columnIndex === columnIndex)?.value ?? '';
}

function getColumnWidth(columnIndex: number): number {
  return columnWidths.get(columnIndex) ?? 180;
}

function getColumnSignature(session: ResultSessionViewModel): string {
  return session.columns.map((column) => `${column.name}::${column.type ?? ''}`).join('\u0001');
}

function getDataSignature(session: ResultSessionViewModel): string {
  return [
    session.queryId ?? '',
    session.pageIndex,
    session.pageSize,
    session.visibleRows,
    session.rows.length,
    session.status,
    getColumnSignature(session),
  ].join('::');
}

function normalizeColumnOrder(order: readonly number[] | undefined, columnCount: number): number[] {
  const normalized: number[] = [];
  const seen = new Set<number>();

  for (const index of order ?? []) {
    if (Number.isInteger(index) && index >= 0 && index < columnCount && !seen.has(index)) {
      normalized.push(index);
      seen.add(index);
    }
  }

  for (let index = 0; index < columnCount; index += 1) {
    if (!seen.has(index)) {
      normalized.push(index);
    }
  }

  return normalized;
}

function getColumnOrder(session: ResultSessionViewModel): number[] {
  const signature = getColumnSignature(session);
  const previousSignature = sessionColumnSignatures.get(session.id);

  if (signature !== previousSignature) {
    const nextOrder = session.columns.map((_, index) => index);
    sessionColumnSignatures.set(session.id, signature);
    sessionColumnOrders.set(session.id, nextOrder);
    return nextOrder;
  }

  const normalized = normalizeColumnOrder(sessionColumnOrders.get(session.id), session.columns.length);
  sessionColumnOrders.set(session.id, normalized);
  return normalized;
}

function getOrderedColumns(session: ResultSessionViewModel): OrderedColumn[] {
  return getColumnOrder(session).map((originalIndex, visibleIndex) => ({
    originalIndex,
    visibleIndex,
    column: session.columns[originalIndex],
  }));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function normalizeSelection(
  session: ResultSessionViewModel,
  selection: GridSelection | undefined,
): GridSelection | undefined {
  if (!selection) {
    return undefined;
  }

  const rowLimit = session.rows.length - 1;
  const columnLimit = session.columns.length - 1;

  if (columnLimit < 0) {
    return undefined;
  }

  switch (selection.kind) {
    case 'cell':
      if (rowLimit < 0) {
        return undefined;
      }

      return {
        kind: 'cell',
        anchor: {
          rowIndex: clamp(selection.anchor.rowIndex, 0, rowLimit),
          columnPosition: clamp(selection.anchor.columnPosition, 0, columnLimit),
        },
        focus: {
          rowIndex: clamp(selection.focus.rowIndex, 0, rowLimit),
          columnPosition: clamp(selection.focus.columnPosition, 0, columnLimit),
        },
      };
    case 'row':
      if (rowLimit < 0) {
        return undefined;
      }

      return {
        kind: 'row',
        anchorRowIndex: clamp(selection.anchorRowIndex, 0, rowLimit),
        focusRowIndex: clamp(selection.focusRowIndex, 0, rowLimit),
      };
    case 'column':
      return {
        kind: 'column',
        anchorColumnPosition: clamp(selection.anchorColumnPosition, 0, columnLimit),
        focusColumnPosition: clamp(selection.focusColumnPosition, 0, columnLimit),
      };
  }
}

function getSelection(session: ResultSessionViewModel): GridSelection | undefined {
  const normalized = normalizeSelection(session, sessionSelections.get(session.id));
  if (normalized) {
    sessionSelections.set(session.id, normalized);
    return normalized;
  }

  sessionSelections.delete(session.id);
  return undefined;
}

function setSelection(session: ResultSessionViewModel, selection: GridSelection | undefined): void {
  const normalized = normalizeSelection(session, selection);
  if (normalized) {
    sessionSelections.set(session.id, normalized);
    return;
  }

  sessionSelections.delete(session.id);
}

function clearSelection(session: ResultSessionViewModel): void {
  sessionSelections.delete(session.id);
}

function hasCopyableSelection(session: ResultSessionViewModel): boolean {
  return !!getSelection(session);
}

function isSelectedRow(selection: GridSelection | undefined, rowIndex: number): boolean {
  return (
    selection?.kind === 'row' &&
    rowIndex >= Math.min(selection.anchorRowIndex, selection.focusRowIndex) &&
    rowIndex <= Math.max(selection.anchorRowIndex, selection.focusRowIndex)
  );
}

function isSelectedColumn(selection: GridSelection | undefined, columnPosition: number): boolean {
  return (
    selection?.kind === 'column' &&
    columnPosition >= Math.min(selection.anchorColumnPosition, selection.focusColumnPosition) &&
    columnPosition <= Math.max(selection.anchorColumnPosition, selection.focusColumnPosition)
  );
}

function isSelectedCell(
  selection: GridSelection | undefined,
  rowIndex: number,
  columnPosition: number,
): boolean {
  if (!selection) {
    return false;
  }

  if (selection.kind === 'row') {
    return isSelectedRow(selection, rowIndex);
  }

  if (selection.kind === 'column') {
    return isSelectedColumn(selection, columnPosition);
  }

  const minRow = Math.min(selection.anchor.rowIndex, selection.focus.rowIndex);
  const maxRow = Math.max(selection.anchor.rowIndex, selection.focus.rowIndex);
  const minColumn = Math.min(selection.anchor.columnPosition, selection.focus.columnPosition);
  const maxColumn = Math.max(selection.anchor.columnPosition, selection.focus.columnPosition);

  return rowIndex >= minRow && rowIndex <= maxRow && columnPosition >= minColumn && columnPosition <= maxColumn;
}

function isSelectionFocusCell(
  selection: GridSelection | undefined,
  rowIndex: number,
  columnPosition: number,
): boolean {
  return (
    selection?.kind === 'cell' &&
    selection.focus.rowIndex === rowIndex &&
    selection.focus.columnPosition === columnPosition
  );
}

function moveColumn(session: ResultSessionViewModel, fromPosition: number, toPosition: number): void {
  const nextOrder = [...getColumnOrder(session)];
  if (
    fromPosition < 0 ||
    fromPosition >= nextOrder.length ||
    toPosition < 0 ||
    toPosition >= nextOrder.length ||
    fromPosition === toPosition
  ) {
    return;
  }

  const [moved] = nextOrder.splice(fromPosition, 1);
  nextOrder.splice(toPosition, 0, moved);
  sessionColumnOrders.set(session.id, nextOrder);
  clearSelection(session);
}

function buildSelectionText(session: ResultSessionViewModel): string | undefined {
  const selection = getSelection(session);
  if (!selection) {
    return undefined;
  }

  const orderedColumns = getOrderedColumns(session);

  if (selection.kind === 'row') {
    const minRow = Math.min(selection.anchorRowIndex, selection.focusRowIndex);
    const maxRow = Math.max(selection.anchorRowIndex, selection.focusRowIndex);
    return session.rows
      .slice(minRow, maxRow + 1)
      .map((row) => orderedColumns.map(({ originalIndex }) => formatValue(row[originalIndex])).join('\t'))
      .join('\n');
  }

  if (selection.kind === 'column') {
    const minColumn = Math.min(selection.anchorColumnPosition, selection.focusColumnPosition);
    const maxColumn = Math.max(selection.anchorColumnPosition, selection.focusColumnPosition);
    const selectedColumns = orderedColumns.filter(
      ({ visibleIndex }) => visibleIndex >= minColumn && visibleIndex <= maxColumn,
    );
    return session.rows
      .map((row) => selectedColumns.map(({ originalIndex }) => formatValue(row[originalIndex])).join('\t'))
      .join('\n');
  }

  const minRow = Math.min(selection.anchor.rowIndex, selection.focus.rowIndex);
  const maxRow = Math.max(selection.anchor.rowIndex, selection.focus.rowIndex);
  const minColumn = Math.min(selection.anchor.columnPosition, selection.focus.columnPosition);
  const maxColumn = Math.max(selection.anchor.columnPosition, selection.focus.columnPosition);
  const selectedColumns = orderedColumns.filter(
    ({ visibleIndex }) => visibleIndex >= minColumn && visibleIndex <= maxColumn,
  );

  return session.rows
    .slice(minRow, maxRow + 1)
    .map((row) => selectedColumns.map(({ originalIndex }) => formatValue(row[originalIndex])).join('\t'))
    .join('\n');
}

function syncSessionPresentationState(session: ResultSessionViewModel | undefined): void {
  if (!session) {
    return;
  }

  const previousColumnSignature = sessionColumnSignatures.get(session.id);
  const nextColumnSignature = getColumnSignature(session);
  if (previousColumnSignature !== nextColumnSignature) {
    sessionColumnOrders.set(session.id, session.columns.map((_, index) => index));
    sessionColumnSignatures.set(session.id, nextColumnSignature);
    clearSelection(session);
  } else {
    sessionColumnOrders.set(session.id, normalizeColumnOrder(sessionColumnOrders.get(session.id), session.columns.length));
  }

  const previousDataSignature = sessionDataSignatures.get(session.id);
  const nextDataSignature = getDataSignature(session);
  if (previousDataSignature && previousDataSignature !== nextDataSignature) {
    const selection = getSelection(session);
    if (selection?.kind !== 'column') {
      clearSelection(session);
    } else {
      setSelection(session, selection);
    }
  }

  sessionDataSignatures.set(session.id, nextDataSignature);
}

function captureFocusSnapshot(): FocusSnapshot | undefined {
  if (!root) {
    return undefined;
  }

  const activeElement = document.activeElement;
  if (!(activeElement instanceof HTMLElement) || !root.contains(activeElement)) {
    return undefined;
  }

  if (activeElement instanceof HTMLInputElement) {
    if (activeElement.id) {
      return {
        selector: `#${activeElement.id}`,
        selectionStart: activeElement.selectionStart,
        selectionEnd: activeElement.selectionEnd,
      };
    }

    if (activeElement.dataset.filterColumn !== undefined) {
      return {
        selector: `[data-filter-column="${activeElement.dataset.filterColumn}"]`,
        selectionStart: activeElement.selectionStart,
        selectionEnd: activeElement.selectionEnd,
      };
    }
  }

  if (activeElement instanceof HTMLSelectElement && activeElement.id) {
    return {
      selector: `#${activeElement.id}`,
    };
  }

  return undefined;
}

function restoreFocusSnapshot(snapshot: FocusSnapshot | undefined): void {
  if (!root || !snapshot) {
    return;
  }

  const nextElement = root.querySelector<HTMLElement>(snapshot.selector);
  if (!nextElement) {
    return;
  }

  nextElement.focus();

  if (
    nextElement instanceof HTMLInputElement &&
    snapshot.selectionStart !== undefined &&
    snapshot.selectionEnd !== undefined
  ) {
    nextElement.setSelectionRange(snapshot.selectionStart ?? null, snapshot.selectionEnd ?? null);
  }
}

function captureGridScrollSnapshot(): GridScrollSnapshot | undefined {
  if (!root) {
    return undefined;
  }

  const gridScroll = root.querySelector<HTMLElement>('#grid-scroll');
  if (!gridScroll) {
    return undefined;
  }

  return {
    left: gridScroll.scrollLeft,
    top: gridScroll.scrollTop,
  };
}

function restoreGridScrollSnapshot(snapshot: GridScrollSnapshot | undefined): void {
  if (!root || !snapshot) {
    return;
  }

  const gridScroll = root.querySelector<HTMLElement>('#grid-scroll');
  if (!gridScroll) {
    return;
  }

  gridScroll.scrollLeft = snapshot.left;
  gridScroll.scrollTop = snapshot.top;
}

function renderStyles(): string {
  return `
    <style>
      :root {
        color-scheme: light dark;
        --bg: var(--vscode-editor-background);
        --panel: var(--vscode-editorWidget-background, var(--vscode-editor-background));
        --muted: var(--vscode-descriptionForeground);
        --border: var(--vscode-panel-border, var(--vscode-editorWidget-border));
        --accent: var(--vscode-textLink-foreground);
        --good: var(--vscode-testing-iconPassed, var(--vscode-textLink-foreground));
        --warn: var(--vscode-testing-iconQueued, var(--vscode-charts-yellow));
        --danger: var(--vscode-errorForeground);
        --header-bg: var(--vscode-sideBarSectionHeader-background, var(--panel));
        --input-bg: var(--vscode-input-background);
        --button-bg: var(--vscode-button-secondaryBackground, transparent);
        --button-fg: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
        --button-hover: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground));
        --selected: var(--vscode-list-activeSelectionBackground, rgba(9, 71, 113, 0.35));
        --selected-border: var(--vscode-focusBorder);
        --row-alt: color-mix(in srgb, var(--vscode-list-hoverBackground, rgba(255, 255, 255, 0.03)) 42%, transparent);
        --row-header-width: 56px;
        --header-row-height: 48px;
      }

      * {
        box-sizing: border-box;
      }

      html, body {
        margin: 0;
        padding: 0;
        height: 100%;
        background: var(--bg);
        color: var(--vscode-foreground);
        font: 12px/1.45 var(--vscode-font-family, "Segoe UI"), sans-serif;
      }

      button, input, select {
        font: inherit;
      }

      button {
        border: 1px solid var(--border);
        border-radius: 2px;
        background: var(--button-bg);
        color: var(--button-fg);
        padding: 6px 10px;
        cursor: pointer;
      }

      button:hover:not(:disabled) {
        background: var(--button-hover);
      }

      button:disabled,
      input:disabled {
        opacity: 0.55;
        cursor: default;
      }

      input,
      select {
        width: 100%;
        border: 1px solid var(--border);
        border-radius: 2px;
        background: var(--input-bg);
        color: inherit;
        padding: 6px 8px;
      }

      .shell {
        display: grid;
        grid-template-rows: auto minmax(0, 1fr);
        gap: 0;
        height: 100%;
        padding: 0;
      }

      .results-bar,
      .toolbar,
      .empty,
      .grid-card,
      .chart-shell {
        background: var(--panel);
        border-bottom: 1px solid var(--border);
      }

      .results-bar {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        padding: 6px 10px;
        min-height: 44px;
      }

      .toolbar {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        padding: 6px 12px;
      }

      .segmented {
        display: inline-flex;
        align-items: center;
        border: 1px solid var(--border);
        border-radius: 2px;
        overflow: hidden;
        background: var(--panel);
      }

      .segmented button {
        border: 0;
        background: transparent;
        padding: 5px 10px;
        border-right: 1px solid var(--border);
      }

      .segmented button:last-child {
        border-right: 0;
      }

      .segmented button.active {
        background: var(--selected);
        color: var(--vscode-foreground);
      }

      .status-pill {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        color: var(--muted);
        white-space: nowrap;
      }

      .status-pill.icon-only {
        gap: 0;
      }

      .status-pill.streaming { color: var(--warn); }
      .status-pill.success { color: var(--good); }
      .status-pill.failed, .status-pill.cancelled { color: var(--danger); }

      .icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 14px;
        height: 14px;
        flex: 0 0 auto;
      }

      .icon svg {
        width: 14px;
        height: 14px;
        display: block;
      }

      .icon-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        min-width: 32px;
        height: 32px;
        padding: 0 8px;
      }

      .icon-button.with-text {
        justify-content: flex-start;
      }

      .button-text {
        max-width: 160px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .menu-wrap {
        position: relative;
      }

      .menu-toggle .chevron {
        width: 10px;
        height: 10px;
      }

      .menu-toggle .chevron svg {
        width: 10px;
        height: 10px;
      }

      .menu {
        position: absolute;
        top: calc(100% + 4px);
        right: 0;
        min-width: 140px;
        display: none;
        background: var(--panel);
        border: 1px solid var(--border);
        border-radius: 2px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.2);
        z-index: 10;
      }

      .menu.open {
        display: grid;
      }

      .menu-item {
        width: 100%;
        border: 0;
        border-bottom: 1px solid var(--border);
        border-radius: 0;
        background: transparent;
        justify-content: flex-start;
        padding: 7px 10px;
      }

      .menu-item:last-child {
        border-bottom: 0;
      }

      .dim {
        color: var(--muted);
      }

      .grid-card {
        min-height: 0;
        overflow: hidden;
        display: grid;
        grid-template-rows: minmax(0, 1fr);
      }

      .grid-scroll {
        overflow: auto;
        min-height: 0;
      }

      .chart-shell {
        display: grid;
        grid-template-rows: auto minmax(0, 1fr);
        min-height: 0;
      }

      .chart-controls {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
        gap: 10px;
        align-items: end;
      }

      .chart-field {
        display: grid;
        gap: 4px;
      }

      .chart-field label {
        color: var(--muted);
        font-size: 11px;
        letter-spacing: 0.02em;
        text-transform: uppercase;
      }

      .chart-stage {
        position: relative;
        min-height: 360px;
        padding: 12px;
      }

      .chart-canvas {
        width: 100%;
        height: 100%;
      }

      .chart-empty {
        display: grid;
        place-items: center;
        min-height: 280px;
        padding: 24px;
        text-align: center;
        color: var(--muted);
      }

      table {
        width: max-content;
        min-width: 100%;
        border-collapse: separate;
        border-spacing: 0;
        table-layout: fixed;
        background: var(--bg);
      }

      th,
      td {
        border-bottom: 1px solid var(--border);
        border-right: 1px solid var(--border);
        vertical-align: top;
        user-select: none;
        -webkit-user-select: none;
        overflow: hidden;
        background-clip: padding-box;
      }

      th {
        min-width: 120px;
        padding: 0;
        font-weight: 600;
        background: var(--header-bg);
      }

      .row-num {
        width: var(--row-header-width);
        min-width: var(--row-header-width);
        max-width: var(--row-header-width);
        text-align: right;
        padding: 8px 10px;
        color: var(--muted);
        cursor: pointer;
      }

      thead .row-num {
        background: var(--header-bg);
      }

      tbody .row-num {
        background: var(--row-background, var(--bg));
      }

      .pinned-column {
        position: static;
      }

      thead .pinned-column {
        background: var(--header-bg);
      }

      .filter-row .pinned-column {
        background: var(--header-bg);
      }

      tbody .pinned-column {
        background: var(--row-background, var(--bg));
      }

      .header-cell {
        position: relative;
        display: flex;
        align-items: center;
        gap: 8px;
        min-height: var(--header-row-height);
        padding: 8px 44px 8px 10px;
        cursor: grab;
      }

      .header-cell:active {
        cursor: grabbing;
      }

      .header-name {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        flex: 1 1 auto;
      }

      .header-sort {
        color: var(--muted);
        font-size: 11px;
      }

      .header-sort-button {
        width: 20px;
        min-width: 20px;
        height: 20px;
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--muted);
      }

      .header-sort-button:hover:not(:disabled) {
        background: var(--button-hover);
        color: var(--vscode-foreground);
      }

      .type-glyph {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 16px;
        height: 16px;
        color: var(--muted);
        opacity: 0.95;
        flex: 0 0 auto;
      }

      .type-glyph svg {
        width: 14px;
        height: 14px;
        display: block;
      }

      .type-glyph.type-text {
        font-size: 10px;
        font-weight: 600;
        letter-spacing: 0.02em;
      }

      .resize-handle {
        position: absolute;
        top: 0;
        right: 0;
        width: 8px;
        height: 100%;
        cursor: col-resize;
      }

      .filter-row td {
        padding: 4px;
        background: var(--header-bg);
      }

      .result-cell {
        padding: 8px 10px;
        color: inherit;
        white-space: nowrap;
        text-overflow: ellipsis;
        cursor: cell;
      }

      .result-row {
        --row-background: var(--bg);
      }

      .result-row td {
        background: var(--row-background);
      }

      .result-row:nth-child(even) {
        --row-background: var(--row-alt);
      }

      .result-cell.selected {
        background: var(--selected);
        outline: 1px solid var(--selected-border);
        outline-offset: -1px;
      }

      .selection-fill {
        background: var(--selected) !important;
      }

      .selection-focus {
        box-shadow: inset 0 0 0 1px var(--selected-border);
      }

      .cell-null {
        color: color-mix(in srgb, var(--muted) 78%, transparent);
        font-style: italic;
      }

      .empty,
      .grid-empty {
        display: grid;
        place-items: center;
        text-align: center;
      }

      .empty {
        height: 100%;
        padding: 28px;
        border: 0;
      }

      .grid-empty {
        padding: 26px;
        color: var(--muted);
      }

      .result-error-state {
        display: grid;
        gap: 14px;
        align-content: start;
        min-height: 100%;
        padding: 18px;
        background: var(--bg);
      }

      .result-error-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
      }

      .result-error-title {
        display: grid;
        gap: 6px;
        min-width: 0;
      }

      .result-error-summary {
        margin: 0;
        color: var(--muted);
      }

      .result-error-copy {
        margin: 0;
        padding: 12px;
        overflow: auto;
        border: 1px solid color-mix(in srgb, var(--danger) 44%, var(--border));
        border-radius: 4px;
        background: color-mix(in srgb, var(--danger) 8%, var(--panel));
        color: var(--vscode-foreground);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        line-height: 1.55;
      }

      .results-bar .page-input {
        width: 54px;
        text-align: right;
      }

      .results-bar .compact-select {
        width: 76px;
      }

      .mono {
        font-family: "SF Mono", "Cascadia Code", monospace;
      }

      mark {
        background: var(--vscode-editor-findMatchHighlightBackground, rgba(250, 204, 21, 0.35));
        color: inherit;
        border-radius: 2px;
        padding: 0 1px;
      }

      .results-primary,
      .results-actions,
      .pager-group {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        min-width: 0;
      }

      .results-primary {
        flex: 0 1 auto;
      }

      .result-title,
      .pager-summary {
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
      }

      .result-title {
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
        font-size: 12px;
        font-weight: 600;
      }

      .search-wrap {
        min-width: 180px;
        flex: 1 1 220px;
      }

      .search-wrap.compact input {
        height: 32px;
      }

      .pager-group {
        margin-left: auto;
        gap: 6px;
      }

      .pager-index {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }

      .details-menu {
        width: min(480px, calc(100vw - 24px));
        padding: 10px 12px;
        left: 0;
        right: auto;
        transform-origin: top left;
      }

      .details-grid {
        display: grid;
        gap: 10px;
      }

      .details-item {
        display: grid;
        gap: 3px;
      }

      .details-label {
        color: var(--muted);
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.02em;
      }

      .details-item-wide {
        min-width: 0;
      }

      .details-sql {
        white-space: normal;
        overflow-wrap: anywhere;
        color: var(--vscode-foreground);
      }

      .empty h1 {
        margin: 0;
        font-size: 12px;
        font-weight: 600;
      }

      .empty p {
        margin: 3px 0 0;
        color: var(--muted);
      }

      @media (max-width: 900px) {
        .results-bar {
          align-items: stretch;
        }

        .results-primary,
        .pager-group,
        .results-actions {
          width: 100%;
        }

        .pager-group {
          margin-left: 0;
          justify-content: flex-start;
        }

        .search-wrap {
          min-width: 100%;
        }
      }
    </style>
  `;
}

function renderEmpty(mainView: boolean): string {
  return `
    ${renderStyles()}
    <section class="empty">
      <div>
        <h1>${mainView ? 'No query results yet' : 'Detached results panel'}</h1>
        <p>${mainView ? 'Run a DBeagle query from the active SQL editor to display rows here.' : 'This panel stays pinned to the detached result session.'}</p>
      </div>
    </section>
  `;
}

function renderChartTypeToggle(session: ResultSessionViewModel): string {
  return `
    <div class="segmented" role="tablist" aria-label="Chart type">
      ${RESULT_CHART_TYPES
        .map(
          (chartType) => `
            <button
              class="${session.chart.selectedType === chartType ? 'active' : ''}"
              data-chart-type="${chartType}"
              ${session.chart.supportedTypes.includes(chartType) && session.chart.canInteract ? '' : 'disabled'}
            >
              ${chartType}
            </button>
          `,
        )
        .join('')}
    </div>
  `;
}

function renderChartOption(option: ChartColumnOption, selectedIndex: number | undefined): string {
  return `
    <option value="${option.index}" ${selectedIndex === option.index ? 'selected' : ''}>
      ${escapeHtml(option.name)}${option.type ? ` (${escapeHtml(option.type)})` : ''}
    </option>
  `;
}

function renderChartCard(session: ResultSessionViewModel): string {
  const chart = session.chart;
  const chartSummary =
    chart.source === 'aggregated'
      ? `${chart.categories.length} aggregated group${chart.categories.length === 1 ? '' : 's'}`
      : `${chart.points.length} sampled point${chart.points.length === 1 ? '' : 's'}`;

  return `
    <section class="chart-shell">
      <div class="toolbar">
        <div class="grow statusline">
          ${renderChartTypeToggle(session)}
          <span class="dim">${chart.truncated ? `${chartSummary} (bounded for readability)` : chartSummary}</span>
        </div>
      </div>
      <div class="chart-shell">
        <div class="toolbar chart-controls">
          <div class="chart-field">
            <label for="chart-x-column">X Axis</label>
            <select id="chart-x-column" ${chart.canInteract ? '' : 'disabled'}>
              ${chart.xOptions.map((option) => renderChartOption(option, chart.xColumnIndex)).join('')}
            </select>
          </div>
          <div class="chart-field">
            <label for="chart-y-column">Y Axis</label>
            <select id="chart-y-column" ${chart.canInteract ? '' : 'disabled'}>
              ${chart.yOptions.map((option) => renderChartOption(option, chart.yColumnIndex)).join('')}
            </select>
          </div>
          <div class="chart-field">
            <label>Source</label>
            <span class="dim">${chart.source ?? 'Waiting for final result set'}</span>
          </div>
        </div>
        ${
          chart.reason
            ? `
              <div class="chart-empty">
                <div>
                  <h1>Chart unavailable</h1>
                  <p>${escapeHtml(chart.reason)}</p>
                </div>
              </div>
            `
            : `
              <div class="chart-stage">
                <canvas id="result-chart" class="chart-canvas" aria-label="Result chart"></canvas>
              </div>
            `
        }
      </div>
    </section>
  `;
}

function renderGridCard(session: ResultSessionViewModel): string {
  if (!session.pageAvailable && (session.status === 'failed' || session.status === 'cancelled')) {
    const label = session.status === 'cancelled' ? 'Query cancelled' : 'Query failed';
    const errorText = session.errorMessage ?? session.statusMessage;
    const summary =
      errorText !== session.statusMessage
        ? `<p class="result-error-summary">${escapeHtml(session.statusMessage)}</p>`
        : '';

    return `
      <section class="grid-card">
        <div class="result-error-state">
          <div class="result-error-header">
            <div class="result-error-title">
              <span class="status-pill ${escapeHtml(session.status)}">
                <span class="icon icon-${escapeHtml(session.status === 'cancelled' ? 'cancelled' : 'failed')}">
                  ${renderIcon(session.status === 'cancelled' ? 'cancelled' : 'failed')}
                </span>
                <span>${escapeHtml(label)}</span>
              </span>
              ${summary}
            </div>
            ${renderActionButton('copy-error', 'copy', 'Copy full error', !errorText, false, 'Copy error')}
          </div>
          <pre class="result-error-copy mono">${escapeHtml(errorText)}</pre>
        </div>
      </section>
    `;
  }

  const orderedColumns = getOrderedColumns(session);
  const selection = getSelection(session);

  const columns = orderedColumns
    .map(
      ({ originalIndex }) => `
        <col data-col-index="${originalIndex}" style="width: ${getColumnWidth(originalIndex)}px" />
      `,
    )
    .join('');

  const headerCells = orderedColumns
    .map(({ column, originalIndex, visibleIndex }) => {
      const sortIcon =
        session.sort?.columnIndex === originalIndex
          ? session.sort.direction === 'asc'
            ? '↑'
            : '↓'
          : '↕';
      const selectedColumn = isSelectedColumn(selection, visibleIndex);
      const pinnedClass = visibleIndex === 0 ? 'pinned-column' : '';

      return `
        <th class="${pinnedClass}">
          <div
            class="header-cell ${selectedColumn ? 'selection-fill' : ''}"
            data-select-column="${visibleIndex}"
            data-drag-column="${visibleIndex}"
            draggable="true"
            title="Select or drag column"
          >
            <div class="header-name">
              <span>${escapeHtml(column.name)}</span>
            </div>
            ${renderTypeGlyph(column.type)}
            <button
              type="button"
              class="header-sort-button"
              data-action="sort"
              data-column="${originalIndex}"
              title="Sort ${escapeHtml(column.name)}"
              ${session.canInteract ? '' : 'disabled'}
            >
              <span class="header-sort">${sortIcon}</span>
            </button>
            <span class="resize-handle" data-resize-column="${originalIndex}"></span>
          </div>
        </th>
      `;
    })
    .join('');

  const filterCells = orderedColumns
    .map(
      ({ column, originalIndex, visibleIndex }) => `
        <td class="${visibleIndex === 0 ? 'pinned-column' : ''} ${isSelectedColumn(selection, visibleIndex) ? 'selection-fill' : ''}">
          <input
            type="text"
            data-filter-column="${originalIndex}"
            value="${escapeHtml(getFilterValue(session, originalIndex))}"
            placeholder="Filter ${escapeHtml(column.name)}"
            ${session.canInteract ? '' : 'disabled'}
          />
        </td>
      `,
    )
    .join('');

  const rowCells =
    session.rows.length === 0
      ? `
        <tr>
          <td class="grid-empty" colspan="${session.columns.length + 1}">
            ${session.pageAvailable ? 'No rows on this page.' : 'Waiting for the first page to materialize...'}
          </td>
        </tr>
      `
      : session.rows
          .map((row, rowIndex) => {
            const absoluteRowNumber = session.pageIndex * session.pageSize + rowIndex + 1;
            const rowSelected = isSelectedRow(selection, rowIndex);
            const cells = orderedColumns
              .map(({ originalIndex, visibleIndex }) => {
                const value = row[originalIndex];
                const renderedValue = formatValue(value);
                const selected = isSelectedCell(selection, rowIndex, visibleIndex);
                const focus = isSelectionFocusCell(selection, rowIndex, visibleIndex);
                const pinnedClass = visibleIndex === 0 ? 'pinned-column' : '';

                return `
                  <td
                    class="result-cell ${pinnedClass} ${selected ? 'selection-fill' : ''} ${focus ? 'selection-focus' : ''} ${value === null ? 'cell-null' : ''}"
                    data-row="${rowIndex}"
                    data-column-position="${visibleIndex}"
                    title="${escapeHtml(renderedValue)}"
                  >
                    ${highlightMatch(renderedValue, session.searchQuery)}
                  </td>
                `;
              })
              .join('');

            return `
              <tr class="result-row">
                <td class="row-num mono ${rowSelected ? 'selection-fill selection-focus' : ''}" data-select-row="${rowIndex}">
                  ${absoluteRowNumber}
                </td>
                ${cells}
              </tr>
            `;
          })
          .join('');

  return `
    <section class="grid-card">
      <div class="grid-scroll" id="grid-scroll" tabindex="0">
        <table>
          <colgroup>
            <col style="width: var(--row-header-width)" />
            ${columns}
          </colgroup>
          <thead>
            <tr>
              <th class="row-num mono" aria-label="Row numbers"></th>
              ${headerCells}
            </tr>
            <tr class="filter-row">
              <td class="row-num"></td>
              ${filterCells}
            </tr>
          </thead>
          <tbody>
            ${rowCells}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function renderPageSizeOptions(session: ResultSessionViewModel): string {
  return session.pageSizeOptions
    .map(
      (pageSize) => `
        <option value="${pageSize}" ${pageSize === session.pageSize ? 'selected' : ''}>
          ${formatCount(pageSize)}
        </option>
      `,
    )
    .join('');
}

function renderPageSummary(session: ResultSessionViewModel): string {
  if (session.rows.length === 0) {
    return `0 of ${formatCount(session.visibleRows)}`;
  }

  const start = session.pageIndex * session.pageSize + 1;
  const end = start + session.rows.length - 1;
  return `${formatCount(start)}-${formatCount(end)} of ${formatCount(session.visibleRows)}`;
}

function renderDetailsMenu(session: ResultSessionViewModel): string {
  const statementLabel =
    session.totalStatements > 1
      ? `${session.statementType} ${session.statementIndex + 1}/${session.totalStatements}`
      : session.statementType;
  const resultLabel = `${session.documentLabel} • ${session.connectionName}`;

  return `
    <div class="menu-wrap">
      <button
        id="toggle-details"
        class="icon-button"
        title="Query details"
        aria-label="Query details"
        aria-expanded="${detailsMenuOpen ? 'true' : 'false'}"
      >
        <span class="icon">${renderIcon('info')}</span>
      </button>
      <div class="menu details-menu ${detailsMenuOpen ? 'open' : ''}" id="details-menu" role="dialog" aria-label="Query details">
        <div class="details-grid">
          <div class="details-item">
            <span class="details-label">Result</span>
            <span>${escapeHtml(resultLabel)}</span>
          </div>
          <div class="details-item">
            <span class="details-label">Query</span>
            <span class="mono">${escapeHtml(session.queryId ?? 'Pending')}</span>
          </div>
          <div class="details-item">
            <span class="details-label">Statement</span>
            <span>${escapeHtml(statementLabel)}${session.selectionUsed ? ' from selection' : ''}</span>
          </div>
          <div class="details-item">
            <span class="details-label">Status</span>
            <span>${escapeHtml(session.errorMessage ?? session.statusMessage)}</span>
          </div>
          <div class="details-item details-item-wide">
            <span class="details-label">SQL</span>
            <code class="details-sql mono">${escapeHtml(session.sqlPreview)}</code>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderPager(session: ResultSessionViewModel): string {
  if (session.chart.viewMode !== 'grid') {
    return '';
  }

  return `
    <div class="pager-group" aria-label="Pagination controls">
      <span class="dim pager-summary">${renderPageSummary(session)}</span>
      <select id="page-size-select" class="compact-select" title="Page size" aria-label="Page size">
        ${renderPageSizeOptions(session)}
      </select>
      ${renderActionButton('prev-page', 'chevronLeft', 'Previous page', session.pageIndex === 0)}
      <span class="pager-index">
        <input id="page-input" class="page-input" type="number" min="1" max="${session.pageCount}" value="${pageDraft}" title="Page number" aria-label="Page number" />
        <span class="dim">/ ${formatCount(session.pageCount)}</span>
      </span>
      ${renderActionButton('next-page', 'chevronRight', 'Next page', session.pageIndex >= session.pageCount - 1)}
    </div>
  `;
}

function renderSession(session: ResultSessionViewModel, mainView: boolean): string {
  return `
    ${renderStyles()}
    <section class="shell">
      <section class="results-bar">
        <div class="results-primary">
          ${renderStatusSummary(session)}
          ${renderDetailsMenu(session)}
        </div>
        <div class="search-wrap compact">
          <input id="search-input" type="search" value="${escapeHtml(searchDraft || session.searchQuery)}" placeholder="Search rows" ${session.canInteract ? '' : 'disabled'} />
        </div>
        ${renderPager(session)}
        <div class="results-actions">
          ${renderActionButton('view-grid', 'grid', 'Grid view', false, session.chart.viewMode === 'grid')}
          ${renderActionButton('view-chart', 'chart', 'Chart view', !session.chart.available, session.chart.viewMode === 'chart')}
          ${renderActionButton('copy-selection', 'copy', 'Copy selection', !(session.chart.viewMode === 'grid' && hasCopyableSelection(session)))}
          ${renderExportMenu(session)}
          ${renderActionButton('cancel-query', 'cancel', 'Cancel query', !session.canCancel)}
          ${renderActionButton('detach-results', 'detach', mainView ? 'Detach results' : 'Pinned result view', !mainView)}
        </div>
      </section>

      ${session.chart.viewMode === 'chart' ? renderChartCard(session) : renderGridCard(session)}
    </section>
  `;
}

function render(): void {
  if (!root) {
    return;
  }

  const focusSnapshot = captureFocusSnapshot();
  const gridScrollSnapshot = captureGridScrollSnapshot();
  root.innerHTML = currentState.session ? renderSession(currentState.session, currentState.mainView) : renderEmpty(currentState.mainView);
  restoreFocusSnapshot(focusSnapshot);
  restoreGridScrollSnapshot(gridScrollSnapshot);
  bindEvents();
  void renderChartCanvas();
}

function destroyChart(): void {
  chartInstance?.destroy();
  chartInstance = undefined;
}

function loadChartJs(): Promise<{ default: ChartConstructor }> {
  chartJsModulePromise ??= import('chart.js/auto') as Promise<{ default: ChartConstructor }>;
  return chartJsModulePromise;
}

function resolveChartPalette(respectTheme: boolean): {
  readonly accent: string;
  readonly foreground: string;
  readonly grid: string;
  readonly fills: readonly string[];
} {
  const styles = getComputedStyle(document.body);
  const accent = respectTheme
    ? styles.getPropertyValue('--vscode-textLink-foreground').trim() || '#d97706'
    : '#c2410c';
  const foreground = respectTheme
    ? styles.getPropertyValue('--vscode-foreground').trim() || '#f8fafc'
    : '#f5f5f4';
  const grid = respectTheme
    ? styles.getPropertyValue('--vscode-panel-border').trim() || 'rgba(148, 163, 184, 0.25)'
    : 'rgba(250, 204, 21, 0.22)';

  return {
    accent,
    foreground,
    grid,
    fills: respectTheme
      ? [
          accent,
          '#0f766e',
          '#2563eb',
          '#dc2626',
          '#7c3aed',
          '#ea580c',
          '#0891b2',
          '#65a30d',
        ]
      : ['#c2410c', '#0f766e', '#0369a1', '#b91c1c', '#4338ca', '#9a3412', '#15803d', '#be123c'],
  };
}

async function renderChartCanvas(): Promise<void> {
  const session = currentState.session;
  if (!root || !session || session.chart.viewMode !== 'chart' || session.chart.reason) {
    destroyChart();
    return;
  }

  const canvas = root.querySelector<HTMLCanvasElement>('#result-chart');
  if (!canvas) {
    destroyChart();
    return;
  }

  destroyChart();
  const { default: ChartConstructor } = await loadChartJs();

  const palette = resolveChartPalette(session.chart.respectTheme);
  const xLabel =
    session.chart.xOptions.find((option) => option.index === session.chart.xColumnIndex)?.name ?? 'X Axis';
  const yLabel =
    session.chart.yOptions.find((option) => option.index === session.chart.yColumnIndex)?.name ?? 'Y Axis';

  if (session.chart.selectedType === 'scatter') {
    chartInstance = new ChartConstructor(canvas, {
      type: 'scatter',
      data: {
        datasets: [
          {
            label: `${xLabel} vs ${yLabel}`,
            data: session.chart.points.map((point) => ({ x: point.x, y: point.y })),
            pointRadius: 4,
            backgroundColor: palette.accent,
            borderColor: palette.accent,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            labels: { color: palette.foreground },
          },
        },
        scales: {
          x: {
            ticks: { color: palette.foreground },
            grid: { color: palette.grid },
            title: { display: true, text: xLabel, color: palette.foreground },
          },
          y: {
            ticks: { color: palette.foreground },
            grid: { color: palette.grid },
            title: { display: true, text: yLabel, color: palette.foreground },
          },
        },
      },
    });
    return;
  }

  const commonData = {
    labels: session.chart.categories.map((datum) => datum.label),
    datasets: [
      {
        label: yLabel,
        data: session.chart.categories.map((datum) => datum.value),
        borderColor: palette.accent,
        backgroundColor:
          session.chart.selectedType === 'pie'
            ? palette.fills
            : palette.accent,
        pointBackgroundColor: palette.accent,
        tension: 0.24,
      },
    ],
  };

  chartInstance = new ChartConstructor(canvas, {
    type: session.chart.selectedType,
    data: commonData,
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          labels: { color: palette.foreground },
        },
      },
      scales:
        session.chart.selectedType === 'pie'
          ? undefined
          : {
              x: {
                ticks: { color: palette.foreground },
                grid: { color: palette.grid },
                title: { display: true, text: xLabel, color: palette.foreground },
              },
              y: {
                ticks: { color: palette.foreground },
                grid: { color: palette.grid },
                title: { display: true, text: yLabel, color: palette.foreground },
              },
            },
    },
  });
}

function bindEvents(): void {
  if (!root || eventsBound) {
    return;
  }

  eventsBound = true;

  root.addEventListener('input', (event) => {
    const session = currentState.session;
    if (!session) {
      return;
    }

    const target = event.target as HTMLElement | null;
    if (!(target instanceof HTMLInputElement)) {
      return;
    }

    if (target.id === 'search-input') {
      searchDraft = target.value;
      window.clearTimeout(filterTimers.get(-1));
      filterTimers.set(
        -1,
        window.setTimeout(() => {
          postMessage({ type: 'setSearch', query: target.value });
        }, 180),
      );
      return;
    }

    if (target.dataset.filterColumn !== undefined) {
      const columnIndex = Number(target.dataset.filterColumn);
      window.clearTimeout(filterTimers.get(columnIndex));
      filterTimers.set(
        columnIndex,
        window.setTimeout(() => {
          postMessage({ type: 'setFilter', columnIndex, value: target.value });
        }, 180),
      );
    }
  });

  root.addEventListener('change', (event) => {
    const session = currentState.session;
    if (!session) {
      return;
    }

    const target = event.target as HTMLElement | null;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) {
      return;
    }

    if (target.id === 'page-input') {
      const nextPage = Math.min(Math.max(Number(target.value || '1'), 1), session.pageCount);
      pageDraft = String(nextPage);
      postMessage({ type: 'requestPage', pageIndex: nextPage - 1 });
      return;
    }

    if (target.id === 'page-size-select') {
      postMessage({ type: 'setPageSize', pageSize: Number(target.value) });
      return;
    }

    if (target.id === 'chart-x-column') {
      postMessage({
        type: 'setChartMapping',
        xColumnIndex: Number(target.value),
        yColumnIndex: session.chart.yColumnIndex,
      });
      return;
    }

    if (target.id === 'chart-y-column') {
      postMessage({
        type: 'setChartMapping',
        xColumnIndex: session.chart.xColumnIndex,
        yColumnIndex: Number(target.value),
      });
    }
  });

  root.addEventListener('click', (event) => {
    const session = currentState.session;
    if (!session) {
      return;
    }

    const target = event.target as HTMLElement | null;
    if (!target) {
      return;
    }

    const insideDetailsMenu = !!target.closest('#details-menu');
    let shouldRender = false;
    const button = target.closest('button');
    if (button) {
      if (button.id !== 'export-toggle' && button.dataset.exportFormat === undefined) {
        exportMenuOpen = false;
        shouldRender = true;
      }

      if (button.id !== 'toggle-details' && !insideDetailsMenu) {
        detailsMenuOpen = false;
        shouldRender = true;
      }

      if (button.id === 'copy-selection') {
        const text = buildSelectionText(session);
        if (shouldRender) {
          render();
        }
        if (text) {
          postMessage({ type: 'copyText', text, label: 'Copied the selected grid values.' });
        }
        return;
      }
      if (button.dataset.action === 'sort' && button.dataset.column !== undefined) {
        if (shouldRender) {
          render();
        }
        postMessage({ type: 'toggleSort', columnIndex: Number(button.dataset.column) });
        return;
      }
      if (button.id === 'copy-error') {
        if (shouldRender) {
          render();
        }
        postMessage({ type: 'copyError' });
        return;
      }
      if (button.id === 'rerun-query') {
        if (shouldRender) {
          render();
        }
        postMessage({ type: 'rerunQuery' });
        return;
      }
      if (button.id === 'switch-connection') {
        if (shouldRender) {
          render();
        }
        postMessage({ type: 'switchConnection' });
        return;
      }
      if (button.id === 'export-toggle') {
        exportMenuOpen = !exportMenuOpen;
        detailsMenuOpen = false;
        render();
        return;
      }
      if (button.id === 'toggle-details') {
        detailsMenuOpen = !detailsMenuOpen;
        exportMenuOpen = false;
        render();
        return;
      }
      if (button.dataset.exportFormat === 'csv' || button.dataset.exportFormat === 'json') {
        exportMenuOpen = false;
        detailsMenuOpen = false;
        postMessage({ type: 'export', format: button.dataset.exportFormat });
        return;
      }
      if (button.dataset.exportFormat === 'png') {
        exportMenuOpen = false;
        detailsMenuOpen = false;
        if (chartInstance) {
          postMessage({ type: 'exportChart', dataUrl: chartInstance.toBase64Image('image/png', 1) });
        }
        return;
      }
      if (button.id === 'cancel-query') {
        if (shouldRender) {
          render();
        }
        postMessage({ type: 'cancel' });
        return;
      }
      if (button.id === 'detach-results') {
        if (shouldRender) {
          render();
        }
        postMessage({ type: 'detach' });
        return;
      }
      if (button.id === 'view-grid') {
        if (shouldRender) {
          render();
        }
        postMessage({ type: 'setViewMode', viewMode: 'grid' });
        return;
      }
      if (button.id === 'view-chart') {
        if (shouldRender) {
          render();
        }
        postMessage({ type: 'setViewMode', viewMode: 'chart' });
        return;
      }
      if (button.id === 'prev-page') {
        if (shouldRender) {
          render();
        }
        postMessage({ type: 'requestPage', pageIndex: Math.max(session.pageIndex - 1, 0) });
        return;
      }
      if (button.id === 'next-page') {
        if (shouldRender) {
          render();
        }
        postMessage({ type: 'requestPage', pageIndex: Math.min(session.pageIndex + 1, session.pageCount - 1) });
        return;
      }
    }

    if (!insideDetailsMenu) {
      detailsMenuOpen = false;
    }
    exportMenuOpen = false;

    const pointerEvent = event as MouseEvent;

    const rowTarget = target.closest<HTMLElement>('[data-select-row]');
    if (rowTarget) {
      const rowIndex = Number(rowTarget.dataset.selectRow);
      const current = getSelection(session);
      const anchorRowIndex =
        pointerEvent.shiftKey && current?.kind === 'row' ? current.anchorRowIndex : rowIndex;
      setSelection(session, { kind: 'row', anchorRowIndex, focusRowIndex: rowIndex });
      render();
      return;
    }

    const columnTarget = target.closest<HTMLElement>('[data-select-column]');
    if (columnTarget) {
      const columnPosition = Number(columnTarget.dataset.selectColumn);
      const current = getSelection(session);
      const anchorColumnPosition =
        pointerEvent.shiftKey && current?.kind === 'column'
          ? current.anchorColumnPosition
          : columnPosition;
      setSelection(session, {
        kind: 'column',
        anchorColumnPosition,
        focusColumnPosition: columnPosition,
      });
      render();
      return;
    }

    const cellTarget = target.closest<HTMLElement>('[data-row][data-column-position]');
    if (cellTarget) {
      const rowIndex = Number(cellTarget.dataset.row);
      const columnPosition = Number(cellTarget.dataset.columnPosition);
      const current = getSelection(session);
      const anchor =
        pointerEvent.shiftKey && current?.kind === 'cell'
          ? current.anchor
          : { rowIndex, columnPosition };
      setSelection(session, {
        kind: 'cell',
        anchor,
        focus: { rowIndex, columnPosition },
      });
      render();
      return;
    }

    const chartTypeTarget = target.closest<HTMLButtonElement>('[data-chart-type]');
    if (chartTypeTarget) {
      const { chartType } = chartTypeTarget.dataset;
      if (chartType && isResultChartType(chartType)) {
        postMessage({ type: 'setChartType', chartType });
        return;
      }
    }

    if (shouldRender) {
      render();
    }
  });

  root.addEventListener('keydown', (event) => {
    const gridScroll = root.querySelector<HTMLElement>('#grid-scroll');
    if (!gridScroll || event.target !== gridScroll) {
      return;
    }

    if (!currentState.session || currentState.session.rows.length === 0) {
      return;
    }

    const selection = getSelection(currentState.session);
    const fallbackPosition =
      selection?.kind === 'cell'
        ? selection.focus
        : selection?.kind === 'row'
          ? { rowIndex: selection.focusRowIndex, columnPosition: 0 }
          : selection?.kind === 'column'
            ? { rowIndex: 0, columnPosition: selection.focusColumnPosition }
            : { rowIndex: 0, columnPosition: 0 };
    let rowIndex = fallbackPosition.rowIndex;
    let columnPosition = fallbackPosition.columnPosition;

    switch (event.key) {
      case 'ArrowUp':
        rowIndex = Math.max(rowIndex - 1, 0);
        break;
      case 'ArrowDown':
        rowIndex = Math.min(rowIndex + 1, currentState.session.rows.length - 1);
        break;
      case 'ArrowLeft':
        columnPosition = Math.max(columnPosition - 1, 0);
        break;
      case 'ArrowRight':
        columnPosition = Math.min(columnPosition + 1, currentState.session.columns.length - 1);
        break;
      case 'Escape':
        clearSelection(currentState.session);
        render();
        event.preventDefault();
        break;
      default:
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c') {
          const text = buildSelectionText(currentState.session);
          if (text) {
            postMessage({ type: 'copyText', text, label: 'Copied the selected grid values.' });
          }
          event.preventDefault();
        }
        return;
    }

    event.preventDefault();
    const anchor =
      event.shiftKey && selection?.kind === 'cell'
        ? selection.anchor
        : { rowIndex, columnPosition };
    setSelection(currentState.session, {
      kind: 'cell',
      anchor,
      focus: { rowIndex, columnPosition },
    });
    render();
  });

  root.addEventListener('mousedown', (event) => {
    const handle = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-resize-column]');
    if (!handle) {
      return;
    }

    const columnIndex = Number(handle.dataset.resizeColumn);
    const startX = event.clientX;
    const startWidth = getColumnWidth(columnIndex);
    let pendingWidth = startWidth;
    let frame = 0;

    const applyWidth = () => {
      frame = 0;
      root.querySelectorAll<HTMLElement>(`col[data-col-index="${columnIndex}"]`).forEach((col) => {
        col.style.width = `${pendingWidth}px`;
      });
    };

    const onMove = (moveEvent: MouseEvent) => {
      pendingWidth = Math.max(96, startWidth + moveEvent.clientX - startX);
      if (frame === 0) {
        frame = window.requestAnimationFrame(applyWidth);
      }
    };
    const onUp = () => {
      if (frame !== 0) {
        window.cancelAnimationFrame(frame);
        applyWidth();
      }
      columnWidths.set(columnIndex, pendingWidth);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    event.preventDefault();
    event.stopPropagation();
  });

  root.addEventListener('dragstart', (event) => {
    const header = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-drag-column]');
    if (!header) {
      return;
    }

    draggedColumnPosition = Number(header.dataset.dragColumn);
    event.dataTransfer?.setData('text/plain', String(draggedColumnPosition));
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
    }
  });

  root.addEventListener('dragover', (event) => {
    const header = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-drag-column]');
    if (!header || draggedColumnPosition === undefined) {
      return;
    }

    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
  });

  root.addEventListener('drop', (event) => {
    const session = currentState.session;
    const header = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-drag-column]');
    if (!session || !header || draggedColumnPosition === undefined) {
      return;
    }

    event.preventDefault();
    moveColumn(session, draggedColumnPosition, Number(header.dataset.dragColumn));
    draggedColumnPosition = undefined;
    render();
  });

  root.addEventListener('dragend', () => {
    draggedColumnPosition = undefined;
  });
}

window.addEventListener('message', (event: MessageEvent<ExtensionStateMessage>) => {
  if (event.data?.type !== 'state') {
    return;
  }

  syncSessionPresentationState(event.data.session);
  currentState = event.data;
  pageDraft = String((event.data.session?.pageIndex ?? 0) + 1);
  searchDraft = event.data.session?.searchQuery ?? '';
  render();
});

render();
postMessage({ type: 'ready' });

export {};
