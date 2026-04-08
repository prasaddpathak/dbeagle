import path from 'node:path';
import type { ColumnMetadata } from '../drivers/interfaces';
import type {
  NativeFilterCriterion,
  NativeResultStoreApi,
  NativeSortCriterion,
  NativeViewOptions,
} from '../native/nativeBinding';
import { getResultPageSizeOptions } from './pageSizing';
import { truncateResultPreview } from './status';
import type {
  ResultCellSelection,
  ResultChartViewModel,
  ResultSessionDescriptor,
  ResultSessionViewModel,
  ResultSortState,
} from './types';

function resolveDocumentLabel(descriptor: ResultSessionDescriptor): string {
  if (descriptor.documentLabel?.trim()) {
    return descriptor.documentLabel;
  }

  const documentUri = descriptor.documentUri ?? descriptor.editor?.document.uri;
  return path.basename(
    documentUri?.fsPath ||
      descriptor.editor?.document.fileName ||
      documentUri?.path ||
      'Query',
  );
}

export interface ResultSessionViewState {
  readonly id: string;
  readonly status: ResultSessionViewModel['status'];
  readonly statusMessage: string;
  readonly errorMessage?: string;
  readonly queryId?: string;
  readonly executionTimeMs?: number;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly finalized: boolean;
  readonly truncated: boolean;
  readonly pageSize: number;
  readonly pageIndex: number;
  readonly materializedRows: number;
  readonly pageCountMaterialized: number;
  readonly pageAvailable: boolean;
  readonly searchQuery: string;
  readonly sort?: ResultSortState;
  readonly filters: ReadonlyMap<number, string>;
  readonly selectedCell?: ResultCellSelection;
}

export function buildNativeViewOptions(options: {
  readonly finalized: boolean;
  readonly sort?: ResultSortState;
  readonly filters: ReadonlyMap<number, string>;
  readonly searchQuery: string;
}): NativeViewOptions | undefined {
  if (!options.finalized) {
    return undefined;
  }

  const sort = options.sort
    ? [
        {
          column: options.sort.columnIndex,
          direction: options.sort.direction,
          nulls: options.sort.direction === 'asc' ? 'last' : 'first',
        } satisfies NativeSortCriterion,
      ]
    : [];

  const filters = [...options.filters.entries()].map(
    ([columnIndex, value]) =>
      ({
        column: columnIndex,
        operator: 'contains',
        value,
        caseSensitive: false,
      }) satisfies NativeFilterCriterion,
  );

  const search =
    options.searchQuery.length > 0
      ? {
          query: options.searchQuery,
          caseSensitive: false,
        }
      : undefined;

  if (sort.length === 0 && filters.length === 0 && !search) {
    return undefined;
  }

  return {
    sort,
    filters,
    search,
  };
}

export function getVisiblePage(
  store: NativeResultStoreApi,
  pageAvailable: boolean,
  pageIndex: number,
  pageSize: number,
  options: NativeViewOptions | undefined,
): {
  readonly columns: readonly ColumnMetadata[];
  readonly rows: readonly unknown[][];
} {
  if (!pageAvailable) {
    return {
      columns: [],
      rows: [],
    };
  }

  const page = store.getPage(pageIndex * pageSize, pageSize, options);
  return {
    columns: page.columns,
    rows: page.rows,
  };
}

export function getPageCount(visibleRows: number, pageSize: number): number {
  return Math.max(Math.ceil(Math.max(visibleRows, 1) / pageSize), 1);
}

export function buildResultSessionViewModel(options: {
  readonly descriptor: ResultSessionDescriptor;
  readonly state: ResultSessionViewState;
  readonly visibleRows: number;
  readonly pageCount: number;
  readonly page: {
    readonly columns: readonly ColumnMetadata[];
    readonly rows: readonly unknown[][];
  };
  readonly chart: ResultChartViewModel;
}): ResultSessionViewModel {
  const { descriptor, state } = options;

  return {
    id: state.id,
    documentLabel: resolveDocumentLabel(descriptor),
    connectionName: descriptor.connectionName,
    sql: descriptor.sql,
    sqlPreview: truncateResultPreview(descriptor.sql, 160),
    statementType: descriptor.statementType,
    statementIndex: descriptor.statementIndex,
    totalStatements: descriptor.totalStatements,
    selectionUsed: descriptor.selectionUsed,
    status: state.status,
    statusMessage: state.statusMessage,
    errorMessage: state.errorMessage,
    queryId: state.queryId,
    executionTimeMs: state.executionTimeMs,
    startedAt: state.startedAt,
    completedAt: state.completedAt,
    finalized: state.finalized,
    truncated: state.truncated,
    canCancel: state.status === 'streaming',
    canInteract: state.finalized,
    pageIndex: state.pageIndex,
    pageSize: state.pageSize,
    pageSizeOptions: getResultPageSizeOptions(state.pageSize),
    pageCount: options.pageCount,
    materializedRows: state.materializedRows,
    visibleRows: options.visibleRows,
    pageCountMaterialized: state.pageCountMaterialized,
    pageAvailable: state.pageAvailable,
    searchQuery: state.searchQuery,
    sort: state.sort,
    filters: [...state.filters.entries()].map(([columnIndex, value]) => ({ columnIndex, value })),
    selectedCell: state.selectedCell,
    columns: options.page.columns,
    rows: options.page.rows,
    chart: options.chart,
  };
}
