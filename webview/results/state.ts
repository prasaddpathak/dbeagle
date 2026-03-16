import { formatValue } from './formatting';
import type {
  FocusSnapshot,
  GridScrollSnapshot,
  GridSelection,
  OrderedColumn,
  ResultSessionViewModel,
} from './types';

const sessionColumnWidths = new Map<string, Map<number, number>>();
const sessionSelections = new Map<string, GridSelection>();
const sessionColumnOrders = new Map<string, number[]>();
const sessionColumnSignatures = new Map<string, string>();
const sessionDataSignatures = new Map<string, string>();

export function getFilterValue(session: ResultSessionViewModel, columnIndex: number): string {
  return session.filters.find((filter) => filter.columnIndex === columnIndex)?.value ?? '';
}

function getSessionColumnWidths(session: ResultSessionViewModel): Map<number, number> {
  let widths = sessionColumnWidths.get(session.id);
  if (!widths) {
    widths = new Map<number, number>();
    sessionColumnWidths.set(session.id, widths);
  }

  return widths;
}

export function getColumnWidth(session: ResultSessionViewModel, columnIndex: number): number {
  return getSessionColumnWidths(session).get(columnIndex) ?? 180;
}

export function setColumnWidth(session: ResultSessionViewModel, columnIndex: number, width: number): void {
  getSessionColumnWidths(session).set(columnIndex, width);
}

export function getColumnSignature(session: ResultSessionViewModel): string {
  return session.columns.map((column) => `${column.name}::${column.type ?? ''}`).join('\u0001');
}

export function getDataSignature(session: ResultSessionViewModel): string {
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

export function getOrderedColumns(session: ResultSessionViewModel): OrderedColumn[] {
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

export function getSelection(session: ResultSessionViewModel): GridSelection | undefined {
  const normalized = normalizeSelection(session, sessionSelections.get(session.id));
  if (normalized) {
    sessionSelections.set(session.id, normalized);
    return normalized;
  }

  sessionSelections.delete(session.id);
  return undefined;
}

export function setSelection(session: ResultSessionViewModel, selection: GridSelection | undefined): void {
  const normalized = normalizeSelection(session, selection);
  if (normalized) {
    sessionSelections.set(session.id, normalized);
    return;
  }

  sessionSelections.delete(session.id);
}

export function clearSelection(session: ResultSessionViewModel): void {
  sessionSelections.delete(session.id);
}

export function hasCopyableSelection(session: ResultSessionViewModel): boolean {
  return !!getSelection(session);
}

export function isSelectedRow(selection: GridSelection | undefined, rowIndex: number): boolean {
  return (
    selection?.kind === 'row' &&
    rowIndex >= Math.min(selection.anchorRowIndex, selection.focusRowIndex) &&
    rowIndex <= Math.max(selection.anchorRowIndex, selection.focusRowIndex)
  );
}

export function isSelectedColumn(selection: GridSelection | undefined, columnPosition: number): boolean {
  return (
    selection?.kind === 'column' &&
    columnPosition >= Math.min(selection.anchorColumnPosition, selection.focusColumnPosition) &&
    columnPosition <= Math.max(selection.anchorColumnPosition, selection.focusColumnPosition)
  );
}

export function isSelectedCell(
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

export function isSelectionFocusCell(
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

export function moveColumn(session: ResultSessionViewModel, fromPosition: number, toPosition: number): void {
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

export function buildSelectionText(session: ResultSessionViewModel): string | undefined {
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

export function syncSessionPresentationState(session: ResultSessionViewModel | undefined): void {
  if (!session) {
    return;
  }

  const previousColumnSignature = sessionColumnSignatures.get(session.id);
  const nextColumnSignature = getColumnSignature(session);
  if (previousColumnSignature !== nextColumnSignature) {
    sessionColumnWidths.set(session.id, new Map<number, number>());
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

export function captureFocusSnapshot(root: HTMLElement | null): FocusSnapshot | undefined {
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

export function restoreFocusSnapshot(root: HTMLElement | null, snapshot: FocusSnapshot | undefined): void {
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

export function captureGridScrollSnapshot(root: HTMLElement | null): GridScrollSnapshot | undefined {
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

export function restoreGridScrollSnapshot(
  root: HTMLElement | null,
  snapshot: GridScrollSnapshot | undefined,
): void {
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
