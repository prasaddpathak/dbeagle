import { isResultChartType } from '../../src/results/charting';
import type { ResultViewWebviewInboundMessage } from '../../src/results/types';
import { buildSelectionText } from './state';
import type { GridSelection, ResultSessionViewModel } from './types';

export type ResultWebviewMessage = Exclude<ResultViewWebviewInboundMessage, { readonly type: 'ready' }>;

export function resolveInputMessage(target: {
  readonly id: string;
  readonly value: string;
  readonly filterColumn?: string;
}): ResultWebviewMessage | undefined {
  if (target.id === 'search-input') {
    return { type: 'setSearch', query: target.value };
  }

  if (target.filterColumn !== undefined) {
    return {
      type: 'setFilter',
      columnIndex: Number(target.filterColumn),
      value: target.value,
    };
  }

  return undefined;
}

export function resolveChangeMessage(
  session: ResultSessionViewModel,
  target: { readonly id: string; readonly value: string },
): { readonly message: ResultWebviewMessage; readonly pageDraft?: string } | undefined {
  if (target.id === 'page-input') {
    const nextPage = Math.min(Math.max(Number(target.value || '1'), 1), session.pageCount);
    return {
      pageDraft: String(nextPage),
      message: { type: 'requestPage', pageIndex: nextPage - 1 },
    };
  }

  if (target.id === 'page-size-select') {
    return {
      message: { type: 'setPageSize', pageSize: Number(target.value) },
    };
  }

  if (target.id === 'chart-x-column') {
    return {
      message: {
        type: 'setChartMapping',
        xColumnIndex: Number(target.value),
        yColumnIndex: session.chart.yColumnIndex,
      },
    };
  }

  if (target.id === 'chart-y-column') {
    return {
      message: {
        type: 'setChartMapping',
        xColumnIndex: session.chart.xColumnIndex,
        yColumnIndex: Number(target.value),
      },
    };
  }

  return undefined;
}

export function resolveButtonMessage(
  session: ResultSessionViewModel,
  button: {
    readonly id: string;
    readonly action?: string;
    readonly column?: string;
    readonly exportFormat?: string;
    readonly chartType?: string;
  },
  chartDataUrl: string | undefined,
): ResultWebviewMessage | undefined {
  if (button.id === 'copy-selection') {
    const text = buildSelectionText(session);
    return text
      ? { type: 'copyText', text, label: 'Copied the selected grid values.' }
      : undefined;
  }

  if (button.action === 'sort' && button.column !== undefined) {
    return { type: 'toggleSort', columnIndex: Number(button.column) };
  }

  if (button.id === 'copy-error') {
    return { type: 'copyError' };
  }

  if (button.id === 'copy-sql') {
    return session.sql
      ? { type: 'copyText', text: session.sql, label: 'Copied the rendered SQL.' }
      : undefined;
  }

  if (button.id === 'rerun-query') {
    return { type: 'rerunQuery' };
  }

  if (button.id === 'switch-connection') {
    return { type: 'switchConnection' };
  }

  if (button.exportFormat === 'csv' || button.exportFormat === 'json') {
    return { type: 'export', format: button.exportFormat };
  }

  if (button.exportFormat === 'png') {
    return chartDataUrl ? { type: 'exportChart', dataUrl: chartDataUrl } : undefined;
  }

  if (button.id === 'cancel-query') {
    return { type: 'cancel' };
  }

  if (button.id === 'detach-results') {
    return { type: 'detach' };
  }

  if (button.id === 'view-grid') {
    return { type: 'setViewMode', viewMode: 'grid' };
  }

  if (button.id === 'view-chart') {
    return { type: 'setViewMode', viewMode: 'chart' };
  }

  if (button.id === 'prev-page') {
    return { type: 'requestPage', pageIndex: Math.max(session.pageIndex - 1, 0) };
  }

  if (button.id === 'next-page') {
    return { type: 'requestPage', pageIndex: Math.min(session.pageIndex + 1, session.pageCount - 1) };
  }

  if (button.chartType && isResultChartType(button.chartType)) {
    return { type: 'setChartType', chartType: button.chartType };
  }

  return undefined;
}

export function resolveGridKeyboardAction(options: {
  readonly session: ResultSessionViewModel;
  readonly selection: GridSelection | undefined;
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
}): {
  readonly handled: boolean;
  readonly clearSelection?: boolean;
  readonly nextSelection?: GridSelection;
  readonly copyText?: string;
} {
  const { session, selection, key, shiftKey, ctrlKey, metaKey } = options;

  if ((metaKey || ctrlKey) && key.toLowerCase() === 'c') {
    return {
      handled: true,
      copyText: buildSelectionText(session),
    };
  }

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

  switch (key) {
    case 'ArrowUp':
      rowIndex = Math.max(rowIndex - 1, 0);
      break;
    case 'ArrowDown':
      rowIndex = Math.min(rowIndex + 1, session.rows.length - 1);
      break;
    case 'ArrowLeft':
      columnPosition = Math.max(columnPosition - 1, 0);
      break;
    case 'ArrowRight':
      columnPosition = Math.min(columnPosition + 1, session.columns.length - 1);
      break;
    case 'Escape':
      return {
        handled: true,
        clearSelection: true,
      };
    default:
      return { handled: false };
  }

  const anchor =
    shiftKey && selection?.kind === 'cell'
      ? selection.anchor
      : { rowIndex, columnPosition };

  return {
    handled: true,
    nextSelection: {
      kind: 'cell',
      anchor,
      focus: { rowIndex, columnPosition },
    },
  };
}
