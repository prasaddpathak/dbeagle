import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  Disposable,
  ExtensionContext,
  TextEditor,
  Uri,
  ViewColumn,
  Webview,
  WebviewPanel,
  WebviewView,
  WebviewViewProvider,
  commands,
  env,
  window,
  workspace,
} from 'vscode';

import type { DBeagleConfiguration } from '../config';
import type { ColumnMetadata, QueryResultPage } from '../drivers/interfaces';
import { DriverResultIngestor } from '../drivers/resultIngestor';
import type {
  NativeChartResponse,
  NativeChartType,
  NativeFilterCriterion,
  NativeResultStore,
  NativeSortCriterion,
  NativeViewOptions,
  NativeBinding,
} from '../native/nativeBinding';
import type { ChartCapability, ChartColumnOption, ResultChartType, ResultViewMode } from './charting';
import { detectChartCapability, isResultChartType, isResultViewMode } from './charting';
import { getResultPageSizeOptions, normalizeResultPageSize } from './pageSizing';

export interface ResultSessionDescriptor {
  readonly editor: TextEditor;
  readonly connectionName: string;
  readonly sql: string;
  readonly pageSize: number;
  readonly statementIndex: number;
  readonly totalStatements: number;
  readonly statementType: string;
  readonly selectionUsed: boolean;
  readonly cancel: () => void;
}

export interface ResultSessionCompletion {
  readonly executionTimeMs?: number;
  readonly queryId?: string;
}

export interface ResultSessionHandle {
  appendPage(page: QueryResultPage): void;
  complete(result?: ResultSessionCompletion): void;
  fail(message: string): void;
  cancel(message: string): void;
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
  readonly categories: NativeChartResponse['categories'];
  readonly points: NativeChartResponse['points'];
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

type WebviewInboundMessage =
  | { readonly type: 'ready' }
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

interface WebviewTarget {
  readonly kind: 'main' | 'panel';
  readonly webview: Webview;
  readonly panel?: WebviewPanel;
  readonly sessionId?: string;
}

function truncatePreview(value: string, maxLength: number): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > maxLength ? `${compact.slice(0, maxLength - 3)}...` : compact;
}

function formatDuration(milliseconds: number | undefined): string {
  if (milliseconds === undefined) {
    return 'unknown time';
  }

  if (milliseconds < 1000) {
    return `${milliseconds}ms`;
  }

  return `${(milliseconds / 1000).toFixed(2)}s`;
}

function getDocumentLabel(editor: TextEditor): string {
  return path.basename(editor.document.uri.fsPath || editor.document.fileName || editor.document.uri.path || 'Query');
}

function createEditorKey(editor: TextEditor): string {
  return `${editor.document.uri.toString()}::${editor.viewColumn ?? 'active'}::${randomUUID()}`;
}

function buildDefaultExportUri(session: QueryResultSession, format: 'csv' | 'json' | 'png'): Uri | undefined {
  const baseName = session.getDocumentLabel().replace(/\.[^.]+$/, '') || 'query-results';
  const suffix = format;
  const documentUri = session.getDocumentUri();
  const parentDirectory =
    documentUri.scheme === 'file'
      ? path.dirname(documentUri.fsPath)
      : workspace.workspaceFolders?.[0]?.uri.fsPath;

  if (!parentDirectory) {
    return undefined;
  }

  return Uri.file(path.join(parentDirectory, `${baseName}-${session.id.slice(0, 8)}.${suffix}`));
}

function createNonce(): string {
  return randomUUID().replace(/-/g, '');
}

function isWebviewInboundMessage(value: unknown): value is WebviewInboundMessage {
  return !!value && typeof value === 'object' && 'type' in value;
}

class QueryResultSession {
  private readonly ingestor: DriverResultIngestor;
  private readonly filters = new Map<number, string>();
  private readonly startedAt = new Date().toISOString();
  private readonly chartRespectTheme: boolean;
  private readonly preferredViewMode: ResultViewMode;
  private readonly preferredChartType: ResultChartType;
  private pageSize: number;
  private activePageIndex = 0;
  private status: ResultSessionViewModel['status'] = 'streaming';
  private statusMessage = 'Waiting for rows...';
  private errorMessage: string | undefined;
  private executionTimeMs: number | undefined;
  private queryId: string | undefined;
  private completedAt: string | undefined;
  private sort: ResultSortState | undefined;
  private searchQuery = '';
  private selectedCell: ResultCellSelection | undefined;
  private pageAvailable = false;
  private materializedRows = 0;
  private pageCountMaterialized = 0;
  private finalized = false;
  private detached = false;
  private viewMode: ResultViewMode;
  private chartType: ResultChartType;
  private hasExplicitViewMode = false;
  private chartCapability: ChartCapability = {
    available: false,
    supportedTypes: [],
    xOptions: [],
    yOptions: [],
    reason: 'Waiting for result columns before charting can be configured.',
  };
  private chartXColumnIndex: number | undefined;
  private chartYColumnIndex: number | undefined;
  private chartCacheKey: string | undefined;
  private chartCache: NativeChartResponse | undefined;
  private publishTimer: ReturnType<typeof setTimeout> | undefined;
  private lastPublishedAt = 0;

  constructor(
    readonly id: string,
    private readonly descriptor: ResultSessionDescriptor,
    private readonly onChange: (session: QueryResultSession) => void,
    nativeBinding: NativeBinding,
    configuration: DBeagleConfiguration,
  ) {
    this.ingestor = new DriverResultIngestor(nativeBinding);
    this.chartRespectTheme = configuration.chartRespectTheme;
    this.preferredViewMode = configuration.resultGridDefaultView;
    this.preferredChartType = configuration.chartDefaultType;
    this.pageSize = normalizeResultPageSize(descriptor.pageSize);
    this.viewMode = configuration.resultGridDefaultView;
    this.chartType = configuration.chartDefaultType;
  }

  appendPage(page: QueryResultPage): void {
    const wasPageAvailable = this.pageAvailable;
    this.ingestor.appendPage(page);
    this.materializedRows += page.rows.length;
    this.pageCountMaterialized = this.ingestor.getPageCount();
    this.queryId = page.queryId ?? this.queryId;
    this.executionTimeMs = page.stats?.executionTimeMs ?? this.executionTimeMs;
    this.syncChartState();
    this.statusMessage =
      this.materializedRows > 0
        ? `Streaming ${this.materializedRows} row${this.materializedRows === 1 ? '' : 's'} across ${this.pageCountMaterialized} page${this.pageCountMaterialized === 1 ? '' : 's'}`
        : 'Streaming results...';

    if (!this.pageAvailable && (this.materializedRows >= this.pageSize || page.isLast)) {
      this.pageAvailable = true;
    }

    this.publish(!wasPageAvailable && this.pageAvailable);
  }

  complete(result: ResultSessionCompletion = {}): void {
    this.ingestor.finalize();
    this.finalized = true;
    this.status = 'success';
    this.executionTimeMs = result.executionTimeMs ?? this.executionTimeMs;
    this.queryId = result.queryId ?? this.queryId;
    this.completedAt = new Date().toISOString();
    this.pageAvailable = true;
    this.clearChartCache();
    this.syncChartState();
    this.statusMessage =
      this.materializedRows === 0
        ? `Query complete in ${formatDuration(this.executionTimeMs)}.`
        : `Query complete. ${this.materializedRows} row${this.materializedRows === 1 ? '' : 's'} in ${formatDuration(this.executionTimeMs)}.`;
    this.publish(true);
  }

  fail(message: string): void {
    this.status = 'failed';
    this.errorMessage = message;
    this.completedAt = new Date().toISOString();
    this.statusMessage = this.materializedRows > 0 ? 'Query failed after partial results.' : 'Query failed.';
    if (this.materializedRows > 0) {
      this.pageAvailable = true;
    }
    this.syncChartState();
    this.publish(true);
  }

  cancel(message: string): void {
    this.status = 'cancelled';
    this.errorMessage = message;
    this.completedAt = new Date().toISOString();
    this.statusMessage =
      this.materializedRows > 0 ? 'Query cancelled after partial results.' : 'Query cancelled.';
    if (this.materializedRows > 0) {
      this.pageAvailable = true;
    }
    this.syncChartState();
    this.publish(true);
  }

  dispose(): void {
    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
      this.publishTimer = undefined;
    }
  }

  markDetached(value: boolean): void {
    this.detached = value;
  }

  isDetached(): boolean {
    return this.detached;
  }

  getStore(): NativeResultStore {
    return this.ingestor.getStore();
  }

  getDocumentLabel(): string {
    return getDocumentLabel(this.descriptor.editor);
  }

  getDocumentUri(): Uri {
    return this.descriptor.editor.document.uri;
  }

  getEditor(): TextEditor {
    return this.descriptor.editor;
  }

  canBeDiscarded(): boolean {
    return !this.detached;
  }

  cancelQuery(): void {
    if (this.status === 'streaming') {
      this.descriptor.cancel();
    }
  }

  requestPage(pageIndex: number): void {
    this.activePageIndex = Math.max(pageIndex, 0);
    this.publish(true);
  }

  setPageSize(pageSize: number): void {
    const nextPageSize = normalizeResultPageSize(pageSize, this.pageSize);
    if (nextPageSize === this.pageSize) {
      return;
    }

    const absoluteRowIndex = this.activePageIndex * this.pageSize;
    const absoluteSelectionRow =
      this.selectedCell ? absoluteRowIndex + this.selectedCell.rowIndex : undefined;
    const selectedColumnIndex = this.selectedCell?.columnIndex ?? 0;

    this.pageSize = nextPageSize;
    this.activePageIndex = Math.floor(absoluteRowIndex / this.pageSize);

    if (absoluteSelectionRow !== undefined) {
      this.selectedCell = {
        rowIndex: absoluteSelectionRow % this.pageSize,
        columnIndex: selectedColumnIndex,
      };
    }

    if (!this.pageAvailable && (this.materializedRows >= this.pageSize || this.status !== 'streaming')) {
      this.pageAvailable = true;
    }

    this.publish(true);
  }

  setViewMode(viewMode: ResultViewMode): void {
    if (viewMode === 'chart' && !this.chartCapability.available) {
      return;
    }

    this.hasExplicitViewMode = true;
    this.viewMode = viewMode;
    this.publish(true);
  }

  toggleSort(columnIndex: number): void {
    if (!this.finalized) {
      return;
    }

    if (this.sort?.columnIndex !== columnIndex) {
      this.sort = { columnIndex, direction: 'asc' };
    } else if (this.sort.direction === 'asc') {
      this.sort = { columnIndex, direction: 'desc' };
    } else {
      this.sort = undefined;
    }

    this.activePageIndex = 0;
    this.clearChartCache();
    this.publish(true);
  }

  setFilter(columnIndex: number, value: string): void {
    if (!this.finalized) {
      return;
    }

    const trimmed = value.trim();
    if (trimmed.length === 0) {
      this.filters.delete(columnIndex);
    } else {
      this.filters.set(columnIndex, trimmed);
    }

    this.activePageIndex = 0;
    this.clearChartCache();
    this.publish(true);
  }

  setSearchQuery(query: string): void {
    if (!this.finalized) {
      return;
    }

    this.searchQuery = query.trim();
    this.activePageIndex = 0;
    this.clearChartCache();
    this.publish(true);
  }

  setChartType(chartType: ResultChartType): void {
    if (!this.finalized || !this.chartCapability.supportedTypes.includes(chartType)) {
      return;
    }

    const previousChartType = this.chartType;
    this.chartType = chartType;
    this.syncChartState();
    if (chartType === 'scatter' && previousChartType !== 'scatter') {
      this.ensureScatterAxesDiffer();
    }
    this.clearChartCache();
    this.publish(true);
  }

  setChartMapping(xColumnIndex: number | undefined, yColumnIndex: number | undefined): void {
    if (!this.finalized || !this.chartCapability.available) {
      return;
    }

    this.chartXColumnIndex = xColumnIndex;
    this.chartYColumnIndex = yColumnIndex;
    this.clearChartCache();
    this.publish(true);
  }

  selectCell(rowIndex: number, columnIndex: number): void {
    this.selectedCell = { rowIndex, columnIndex };
    this.publish(true);
  }

  getSelectedText(): string | undefined {
    if (!this.selectedCell) {
      return undefined;
    }

    const page = this.getCurrentPage(this.activePageIndex);
    const row = page.rows[this.selectedCell.rowIndex];
    const value = row?.[this.selectedCell.columnIndex];
    if (value === undefined) {
      return undefined;
    }

    return value === null ? 'NULL' : String(value);
  }

  getErrorText(): string | undefined {
    return this.errorMessage ?? this.statusMessage;
  }

  export(format: 'csv' | 'json', filePath: string): number {
    const options = this.getViewOptions();
    return format === 'csv'
      ? this.getStore().exportCsv(filePath, options)
      : this.getStore().exportJson(filePath, options);
  }

  toViewModel(): ResultSessionViewModel {
    const options = this.getViewOptions();
    const visibleRows = this.finalized ? this.getStore().countRows(options) : this.materializedRows;
    const clampedPageCount = Math.max(Math.ceil(Math.max(visibleRows, 1) / this.pageSize), 1);
    const pageIndex = Math.min(this.activePageIndex, clampedPageCount - 1);

    if (pageIndex !== this.activePageIndex) {
      this.activePageIndex = pageIndex;
      return this.toViewModel();
    }

    const page = this.getCurrentPage(pageIndex, options);

    return {
      id: this.id,
      documentLabel: this.getDocumentLabel(),
      connectionName: this.descriptor.connectionName,
      sqlPreview: truncatePreview(this.descriptor.sql, 160),
      statementType: this.descriptor.statementType,
      statementIndex: this.descriptor.statementIndex,
      totalStatements: this.descriptor.totalStatements,
      selectionUsed: this.descriptor.selectionUsed,
      status: this.status,
      statusMessage: this.statusMessage,
      errorMessage: this.errorMessage,
      queryId: this.queryId,
      executionTimeMs: this.executionTimeMs,
      startedAt: this.startedAt,
      completedAt: this.completedAt,
      finalized: this.finalized,
      canCancel: this.status === 'streaming',
      canInteract: this.finalized,
      pageIndex,
      pageSize: this.pageSize,
      pageSizeOptions: getResultPageSizeOptions(this.pageSize),
      pageCount: clampedPageCount,
      materializedRows: this.materializedRows,
      visibleRows,
      pageCountMaterialized: this.pageCountMaterialized,
      pageAvailable: this.pageAvailable,
      searchQuery: this.searchQuery,
      sort: this.sort,
      filters: [...this.filters.entries()].map(([columnIndex, value]) => ({ columnIndex, value })),
      selectedCell: this.selectedCell,
      columns: page.columns,
      rows: page.rows,
      chart: this.buildChartViewModel(options),
    };
  }

  private buildChartViewModel(options: NativeViewOptions | undefined): ResultChartViewModel {
    const xOptions = this.getChartXOptions();
    const yOptions = this.getChartYOptions();

    if (!this.chartCapability.available) {
      return {
        available: false,
        viewMode: 'grid',
        canInteract: false,
        selectedType: this.chartType,
        supportedTypes: [],
        xOptions,
        yOptions,
        xColumnIndex: this.chartXColumnIndex,
        yColumnIndex: this.chartYColumnIndex,
        truncated: false,
        categories: [],
        points: [],
        reason: this.chartCapability.reason,
        respectTheme: this.chartRespectTheme,
      };
    }

    if (!this.finalized) {
      return {
        available: true,
        viewMode: this.viewMode,
        canInteract: false,
        selectedType: this.chartType,
        supportedTypes: this.chartCapability.supportedTypes,
        xOptions,
        yOptions,
        xColumnIndex: this.chartXColumnIndex,
        yColumnIndex: this.chartYColumnIndex,
        truncated: false,
        categories: [],
        points: [],
        reason: 'Charts unlock after the result stream has finalized.',
        respectTheme: this.chartRespectTheme,
      };
    }

    if (this.chartXColumnIndex === undefined || this.chartYColumnIndex === undefined) {
      return {
        available: true,
        viewMode: this.viewMode,
        canInteract: true,
        selectedType: this.chartType,
        supportedTypes: this.chartCapability.supportedTypes,
        xOptions,
        yOptions,
        xColumnIndex: this.chartXColumnIndex,
        yColumnIndex: this.chartYColumnIndex,
        truncated: false,
        categories: [],
        points: [],
        reason: 'Choose both X and Y columns to render a chart.',
        respectTheme: this.chartRespectTheme,
      };
    }

    try {
      const chart = this.getChartData(options);
      return {
        available: true,
        viewMode: this.viewMode,
        canInteract: true,
        selectedType: this.chartType,
        supportedTypes: this.chartCapability.supportedTypes,
        xOptions,
        yOptions,
        xColumnIndex: this.chartXColumnIndex,
        yColumnIndex: this.chartYColumnIndex,
        source: chart.source,
        truncated: chart.truncated,
        categories: chart.categories,
        points: chart.points,
        respectTheme: this.chartRespectTheme,
      };
    } catch (error) {
      return {
        available: true,
        viewMode: this.viewMode,
        canInteract: true,
        selectedType: this.chartType,
        supportedTypes: this.chartCapability.supportedTypes,
        xOptions,
        yOptions,
        xColumnIndex: this.chartXColumnIndex,
        yColumnIndex: this.chartYColumnIndex,
        truncated: false,
        categories: [],
        points: [],
        reason: error instanceof Error ? error.message : 'Failed to prepare chart data.',
        respectTheme: this.chartRespectTheme,
      };
    }
  }

  private getViewOptions(): NativeViewOptions | undefined {
    if (!this.finalized) {
      return undefined;
    }

    const sort = this.sort
      ? [
          {
            column: this.sort.columnIndex,
            direction: this.sort.direction,
            nulls: this.sort.direction === 'asc' ? 'last' : 'first',
          } satisfies NativeSortCriterion,
        ]
      : [];

    const filters = [...this.filters.entries()].map(
      ([columnIndex, value]) =>
        ({
          column: columnIndex,
          operator: 'contains',
          value,
          caseSensitive: false,
        }) satisfies NativeFilterCriterion,
    );

    const search =
      this.searchQuery.length > 0
        ? {
            query: this.searchQuery,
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

  private getChartData(options: NativeViewOptions | undefined): NativeChartResponse {
    const chartKey = JSON.stringify({
      chartType: this.chartType,
      xColumnIndex: this.chartXColumnIndex,
      yColumnIndex: this.chartYColumnIndex,
      options,
    });

    if (chartKey === this.chartCacheKey && this.chartCache) {
      return this.chartCache;
    }

    if (this.chartXColumnIndex === undefined || this.chartYColumnIndex === undefined) {
      throw new Error('Choose both X and Y columns to render a chart.');
    }

    const response = this.getStore().chart({
      chartType: this.chartType as NativeChartType,
      xColumn: this.chartXColumnIndex,
      yColumn: this.chartYColumnIndex,
      options,
      limit: 48,
    });

    this.chartCacheKey = chartKey;
    this.chartCache = response;
    return response;
  }

  private clearChartCache(): void {
    this.chartCacheKey = undefined;
    this.chartCache = undefined;
  }

  private syncChartState(): void {
    this.chartCapability = detectChartCapability(this.ingestor.getColumns() ?? [], this.preferredChartType);

    if (!this.chartCapability.available) {
      this.viewMode = 'grid';
      this.chartXColumnIndex = undefined;
      this.chartYColumnIndex = undefined;
      this.clearChartCache();
      return;
    }

    if (!this.chartCapability.supportedTypes.includes(this.chartType)) {
      this.chartType = this.chartCapability.recommendedType ?? this.chartCapability.supportedTypes[0];
    }

    if (this.chartXColumnIndex === undefined) {
      this.chartXColumnIndex = this.chartCapability.recommendedXColumnIndex;
    }
    if (this.chartYColumnIndex === undefined) {
      this.chartYColumnIndex = this.chartCapability.recommendedYColumnIndex;
    }

    const xStillValid = this.getChartXOptions().some((option) => option.index === this.chartXColumnIndex);
    if (!xStillValid) {
      this.chartXColumnIndex = this.getChartXOptions()[0]?.index ?? this.chartCapability.recommendedXColumnIndex;
    }

    const yStillValid = this.getChartYOptions().some((option) => option.index === this.chartYColumnIndex);
    if (!yStillValid) {
      this.chartYColumnIndex = this.getChartYOptions()[0]?.index ?? this.chartCapability.recommendedYColumnIndex;
    }

    if (!this.hasExplicitViewMode && this.preferredViewMode === 'chart' && this.chartCapability.available) {
      this.viewMode = 'chart';
    }
  }

  private ensureScatterAxesDiffer(): void {
    if (this.chartType !== 'scatter' || this.chartXColumnIndex === undefined) {
      return;
    }

    if (this.chartXColumnIndex !== this.chartYColumnIndex) {
      return;
    }

    this.chartYColumnIndex = this
      .getChartYOptions()
      .find((option) => option.index !== this.chartXColumnIndex)?.index;
  }

  private getChartXOptions(): readonly ChartColumnOption[] {
    if (this.chartType === 'scatter') {
      return this.chartCapability.xOptions.filter((option) => option.role === 'numeric');
    }

    return this.chartCapability.xOptions;
  }

  private getChartYOptions(): readonly ChartColumnOption[] {
    return this.chartCapability.yOptions;
  }

  private getCurrentPage(pageIndex: number, options = this.getViewOptions()) {
    if (!this.pageAvailable) {
      return {
        columns: [] as readonly ColumnMetadata[],
        rows: [] as readonly unknown[][],
      };
    }

    const offset = pageIndex * this.pageSize;
    const page = this.getStore().getPage(offset, this.pageSize, options);

    return {
      columns: page.columns,
      rows: page.rows,
    };
  }

  private publish(immediate = false): void {
    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
      this.publishTimer = undefined;
    }

    if (immediate) {
      this.lastPublishedAt = Date.now();
      this.onChange(this);
      return;
    }

    const now = Date.now();
    const delay = Math.max(150 - (now - this.lastPublishedAt), 0);
    if (delay === 0) {
      this.lastPublishedAt = now;
      this.onChange(this);
      return;
    }

    this.publishTimer = setTimeout(() => {
      this.publishTimer = undefined;
      this.lastPublishedAt = Date.now();
      this.onChange(this);
    }, delay);
  }
}

export class ResultViewManager implements WebviewViewProvider {
  private readonly disposables: Disposable[] = [];
  private readonly editorKeys = new WeakMap<TextEditor, string>();
  private readonly editorSessions = new Map<string, string>();
  private readonly sessions = new Map<string, QueryResultSession>();
  private readonly detachedPanels = new Map<string, WebviewPanel>();
  private mainView: WebviewView | undefined;

  constructor(
    private readonly context: ExtensionContext,
    private readonly nativeBinding: NativeBinding,
    private readonly getConfiguration: () => DBeagleConfiguration,
  ) {
    this.disposables.push(
      window.onDidChangeActiveTextEditor(() => {
        this.publishMainView();
      }),
    );
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }

    for (const session of this.sessions.values()) {
      session.dispose();
    }

    for (const panel of this.detachedPanels.values()) {
      panel.dispose();
    }
  }

  resolveWebviewView(webviewView: WebviewView): void {
    this.mainView = webviewView;
    this.configureWebview(webviewView.webview);
    webviewView.webview.html = this.getWebviewHtml(webviewView.webview, true);

    const messageDisposable = webviewView.webview.onDidReceiveMessage((message: unknown) => {
      void this.handleMessage({ kind: 'main', webview: webviewView.webview }, message);
    });
    const disposeDisposable = webviewView.onDidDispose(() => {
      messageDisposable.dispose();
      if (this.mainView === webviewView) {
        this.mainView = undefined;
      }
    });

    this.disposables.push(messageDisposable, disposeDisposable);
    this.publishMainView();
  }

  createSession(descriptor: ResultSessionDescriptor): ResultSessionHandle {
    const editorKey = this.getOrCreateEditorKey(descriptor.editor);
    const existingSessionId = this.editorSessions.get(editorKey);
    if (existingSessionId) {
      const existingSession = this.sessions.get(existingSessionId);
      if (existingSession?.canBeDiscarded()) {
        existingSession.dispose();
        this.sessions.delete(existingSessionId);
      }
    }

    const session = new QueryResultSession(randomUUID(), descriptor, () => {
      this.publishSession(session.id);
    }, this.nativeBinding, this.getConfiguration());

    this.sessions.set(session.id, session);
    this.editorSessions.set(editorKey, session.id);
    void commands.executeCommand('dbeagle.focusResults').then(undefined, () => undefined);
    this.publishMainView();

    return {
      appendPage: (page) => {
        session.appendPage(page);
      },
      complete: (result) => {
        session.complete(result);
      },
      fail: (message) => {
        session.fail(message);
      },
      cancel: (message) => {
        session.cancel(message);
      },
    };
  }

  async detachActiveSession(configuration: DBeagleConfiguration): Promise<void> {
    const session = this.getActiveSession();
    if (!session) {
      await window.showInformationMessage('Run a query first to detach a DBeagle result view.');
      return;
    }

    this.openDetachedPanel(session, configuration);
  }

  private getActiveSession(): QueryResultSession | undefined {
    const editor = window.activeTextEditor;
    if (!editor) {
      return undefined;
    }

    const editorKey = this.editorKeys.get(editor);
    if (!editorKey) {
      return undefined;
    }

    const sessionId = this.editorSessions.get(editorKey);
    return sessionId ? this.sessions.get(sessionId) : undefined;
  }

  private getOrCreateEditorKey(editor: TextEditor): string {
    const existing = this.editorKeys.get(editor);
    if (existing) {
      return existing;
    }

    const key = createEditorKey(editor);
    this.editorKeys.set(editor, key);
    return key;
  }

  private configureWebview(webview: Webview): void {
    webview.options = {
      enableScripts: true,
      localResourceRoots: [Uri.joinPath(this.context.extensionUri, 'dist', 'webview')],
    };
  }

  private getWebviewHtml(webview: Webview, mainView: boolean): string {
    const nonce = createNonce();
    const scriptUri = webview.asWebviewUri(Uri.joinPath(this.context.extensionUri, 'dist', 'webview', 'results.js'));

    return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DBeagle Results</title>
  </head>
  <body data-main-view="${mainView ? 'true' : 'false'}">
    <div id="app"></div>
    <script nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
  }

  private async handleMessage(target: WebviewTarget, rawMessage: unknown): Promise<void> {
    if (!isWebviewInboundMessage(rawMessage)) {
      return;
    }

    const session = target.kind === 'panel' && target.sessionId
      ? this.sessions.get(target.sessionId)
      : this.getActiveSession();

    if (rawMessage.type === 'ready') {
      this.publishTarget(target);
      return;
    }

    if (!session) {
      return;
    }

    switch (rawMessage.type) {
      case 'requestPage':
        session.requestPage(rawMessage.pageIndex);
        break;
      case 'setPageSize':
        session.setPageSize(rawMessage.pageSize);
        break;
      case 'rerunQuery':
        await window.showTextDocument(session.getEditor().document, session.getEditor().viewColumn);
        await commands.executeCommand('dbeagle.runQuery');
        break;
      case 'switchConnection':
        await commands.executeCommand('dbeagle.connect');
        break;
      case 'setViewMode':
        if (isResultViewMode(rawMessage.viewMode)) {
          session.setViewMode(rawMessage.viewMode);
        }
        break;
      case 'toggleSort':
        session.toggleSort(rawMessage.columnIndex);
        break;
      case 'setFilter':
        session.setFilter(rawMessage.columnIndex, rawMessage.value);
        break;
      case 'setSearch':
        session.setSearchQuery(rawMessage.query);
        break;
      case 'setChartType':
        if (isResultChartType(rawMessage.chartType)) {
          session.setChartType(rawMessage.chartType);
        }
        break;
      case 'setChartMapping':
        session.setChartMapping(rawMessage.xColumnIndex, rawMessage.yColumnIndex);
        break;
      case 'selectCell':
        session.selectCell(rawMessage.rowIndex, rawMessage.columnIndex);
        break;
      case 'copySelection': {
        const text = session.getSelectedText();
        if (text) {
          await env.clipboard.writeText(text);
          await window.showInformationMessage('Copied the selected result cell.');
        }
        break;
      }
      case 'copyText': {
        if (rawMessage.text.trim().length > 0) {
          await env.clipboard.writeText(rawMessage.text);
          await window.showInformationMessage(rawMessage.label ?? 'Copied the selected results.');
        }
        break;
      }
      case 'copyError': {
        const text = session.getErrorText();
        if (text) {
          await env.clipboard.writeText(text);
          await window.showInformationMessage('Copied the query error.');
        }
        break;
      }
      case 'export':
        await this.exportSession(session, rawMessage.format);
        break;
      case 'exportChart':
        await this.exportChart(session, rawMessage.dataUrl);
        break;
      case 'cancel':
        session.cancelQuery();
        break;
      case 'detach':
        await this.detachActiveSession(this.getConfiguration());
        break;
      default:
        break;
    }
  }

  private async exportSession(session: QueryResultSession, format: 'csv' | 'json'): Promise<void> {
    if (!session.toViewModel().canInteract) {
      await window.showInformationMessage('Wait for the query to finish before exporting results.');
      return;
    }

    const target = await window.showSaveDialog({
      defaultUri: buildDefaultExportUri(session, format),
      filters:
        format === 'csv'
          ? { CSV: ['csv'] }
          : { JSON: ['json'] },
      saveLabel: format === 'csv' ? 'Export CSV' : 'Export JSON',
    });
    if (!target) {
      return;
    }

    const rowsExported = session.export(format, target.fsPath);
    await window.showInformationMessage(`Exported ${rowsExported} row${rowsExported === 1 ? '' : 's'} to ${target.fsPath}.`);
  }

  private async exportChart(session: QueryResultSession, dataUrl: string): Promise<void> {
    const [, base64Payload] = dataUrl.match(/^data:image\/png;base64,(.+)$/) ?? [];
    if (!base64Payload) {
      await window.showErrorMessage('Could not export the chart because the PNG payload was invalid.');
      return;
    }

    const target = await window.showSaveDialog({
      defaultUri: buildDefaultExportUri(session, 'png'),
      filters: { PNG: ['png'] },
      saveLabel: 'Export PNG',
    });
    if (!target) {
      return;
    }

    await workspace.fs.writeFile(target, Uint8Array.from(Buffer.from(base64Payload, 'base64')));
    await window.showInformationMessage(`Exported chart PNG to ${target.fsPath}.`);
  }

  private publishSession(sessionId: string): void {
    const panel = this.detachedPanels.get(sessionId);
    if (panel) {
      this.publishTarget({
        kind: 'panel',
        webview: panel.webview,
        panel,
        sessionId,
      });
    }

    const activeSession = this.getActiveSession();
    if (activeSession?.id === sessionId) {
      this.publishMainView();
    }
  }

  private publishMainView(): void {
    if (!this.mainView) {
      return;
    }

    this.publishTarget({ kind: 'main', webview: this.mainView.webview });
  }

  private publishTarget(target: WebviewTarget): void {
    const session = target.kind === 'panel' && target.sessionId
      ? this.sessions.get(target.sessionId)
      : this.getActiveSession();

    void target.webview.postMessage({
      type: 'state',
      session: session?.toViewModel(),
      mainView: target.kind === 'main',
    });
  }

  private openDetachedPanel(session: QueryResultSession, configuration: DBeagleConfiguration): void {
    const existingPanel = this.detachedPanels.get(session.id);
    if (existingPanel) {
      existingPanel.reveal(configuration.resultGridDetachPosition === 'beside' ? ViewColumn.Beside : undefined);
      return;
    }

    const panel = window.createWebviewPanel(
      'dbeagle.results.panel',
      `DBeagle Results: ${session.getDocumentLabel()}`,
      configuration.resultGridDetachPosition === 'beside' ? ViewColumn.Beside : ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [Uri.joinPath(this.context.extensionUri, 'dist', 'webview')],
      },
    );

    session.markDetached(true);
    panel.webview.html = this.getWebviewHtml(panel.webview, false);

    const disposeDisposable = panel.onDidDispose(() => {
      this.detachedPanels.delete(session.id);
      session.markDetached(false);
      if (session.canBeDiscarded()) {
        const activeSession = this.getActiveSession();
        if (activeSession?.id !== session.id) {
          session.dispose();
          this.sessions.delete(session.id);
        }
      }
      messageDisposable.dispose();
    });
    const messageDisposable = panel.webview.onDidReceiveMessage((message: unknown) => {
      void this.handleMessage({ kind: 'panel', webview: panel.webview, panel, sessionId: session.id }, message);
    });

    this.detachedPanels.set(session.id, panel);
    this.publishTarget({ kind: 'panel', webview: panel.webview, panel, sessionId: session.id });
    this.disposables.push(disposeDisposable, messageDisposable);
  }
}
