import type { TextEditor, Range, Uri } from 'vscode';

import type { ColumnMetadata, QueryResultPage } from '../drivers/interfaces';
import type { NativeChartResponse } from '../native/nativeBinding';
import type { ChartColumnOption, ResultChartType, ResultViewMode } from './charting';

export interface ResultSessionDescriptor {
  readonly editor?: TextEditor;
  readonly documentLabel?: string;
  readonly documentUri?: Uri;
  readonly connectionName: string;
  readonly sql: string;
  readonly templateSql?: string;
  readonly pageSize: number;
  readonly statementIndex: number;
  readonly totalStatements: number;
  readonly statementType: string;
  readonly selectionUsed: boolean;
  readonly cancel: () => void;
}

export interface ResultSessionCreateOptions {
  readonly revealInMainView?: boolean;
}

export interface ResultSessionCompletion {
  readonly executionTimeMs?: number;
  readonly queryId?: string;
  readonly truncated?: boolean;
  readonly statusMessage?: string;
}

export interface ResultSessionHandle {
  appendPage(page: QueryResultPage): void;
  complete(result?: ResultSessionCompletion): void;
  fail(message: string): void;
  cancel(message: string): void;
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
  readonly categories: NativeChartResponse['categories'];
  readonly points: NativeChartResponse['points'];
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

export interface ResultViewWebviewInboundMessageReady {
  readonly type: 'ready';
}

export type ResultViewWebviewInboundMessage =
  | ResultViewWebviewInboundMessageReady
  | { readonly type: 'requestPage'; readonly pageIndex: number }
  | { readonly type: 'setPageSize'; readonly pageSize: number }
  | { readonly type: 'rerunQuery' }
  | { readonly type: 'switchConnection' }
  | { readonly type: 'setViewMode'; readonly viewMode: ResultViewMode }
  | { readonly type: 'toggleSort'; readonly columnIndex: number }
  | { readonly type: 'setFilter'; readonly columnIndex: number; readonly value: string }
  | { readonly type: 'setSearch'; readonly query: string }
  | { readonly type: 'setChartType'; readonly chartType: ResultChartType }
  | {
      readonly type: 'setChartMapping';
      readonly xColumnIndex?: number;
      readonly yColumnIndex?: number;
    }
  | { readonly type: 'selectCell'; readonly rowIndex: number; readonly columnIndex: number }
  | { readonly type: 'copySelection' }
  | { readonly type: 'copyText'; readonly text: string; readonly label?: string }
  | { readonly type: 'copyError' }
  | { readonly type: 'export'; readonly format: 'csv' | 'json' }
  | { readonly type: 'exportChart'; readonly dataUrl: string }
  | { readonly type: 'cancel' }
  | { readonly type: 'detach' };

export interface MainResultWebviewTarget {
  readonly kind: 'main';
  readonly webview: import('vscode').Webview;
}

export interface PanelResultWebviewTarget {
  readonly kind: 'panel';
  readonly webview: import('vscode').Webview;
  readonly panel: import('vscode').WebviewPanel;
  readonly sessionId: string;
}

export type ResultWebviewTarget =
  | MainResultWebviewTarget
  | PanelResultWebviewTarget;

export interface QueryExecutionAnnotation {
  readonly kind: 'success' | 'failed' | 'cancelled';
  readonly range: Range;
  readonly title: string;
  readonly tooltip: string;
}
