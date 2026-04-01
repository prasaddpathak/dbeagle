import type { ChartColumnOption, ResultChartType, ResultViewMode } from '../../src/results/charting';

declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void };
  }
}

export interface ColumnMetadata {
  readonly name: string;
  readonly type?: string;
}

export interface ResultSortState {
  readonly columnIndex: number;
  readonly direction: 'asc' | 'desc';
}

export interface ResultFilterState {
  readonly columnIndex: number;
  readonly value: string;
}

export interface ResultCellSelection {
  readonly rowIndex: number;
  readonly columnIndex: number;
}

export interface OrderedColumn {
  readonly originalIndex: number;
  readonly visibleIndex: number;
  readonly column: ColumnMetadata;
}

export interface GridCellPosition {
  readonly rowIndex: number;
  readonly columnPosition: number;
}

export type GridSelection =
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

export interface ResultChartCategoryDatum {
  readonly label: string;
  readonly value: number;
}

export interface ResultChartScatterDatum {
  readonly x: number;
  readonly y: number;
  readonly label: string;
}

export interface ResultChartViewModel {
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

export interface ResultSessionViewModel {
  readonly id: string;
  readonly documentLabel: string;
  readonly connectionName: string;
  readonly sql: string;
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
  readonly truncated: boolean;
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

export interface ExtensionStateMessage {
  readonly type: 'state';
  readonly session?: ResultSessionViewModel;
  readonly mainView: boolean;
}

export type ChartInstance = {
  destroy(): void;
  toBase64Image(type?: string, quality?: number): string;
};

export type ChartConstructor = new (canvas: HTMLCanvasElement, config: unknown) => ChartInstance;

export interface FocusSnapshot {
  readonly selector: string;
  readonly selectionStart?: number | null;
  readonly selectionEnd?: number | null;
}

export interface GridScrollSnapshot {
  readonly left: number;
  readonly top: number;
}
