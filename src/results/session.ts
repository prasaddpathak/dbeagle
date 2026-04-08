import path from 'node:path';
import { TextEditor, Uri } from 'vscode';

import type { DBeagleConfiguration } from '../config';
import type { QueryResultPage } from '../drivers/interfaces';
import { DriverResultIngestor } from '../drivers/resultIngestor';
import type {
  NativeBinding,
  NativeChartResponse,
  NativeResultStoreApi,
  NativeViewOptions,
} from '../native/nativeBinding';
import type { ChartCapability, ResultChartType, ResultViewMode } from './charting';
import { normalizeResultPageSize } from './pageSizing';
import {
  buildChartViewModel,
  createChartCacheKey,
  resolveChartState,
  toNativeChartType,
} from './sessionChart';
import {
  buildNativeViewOptions,
  buildResultSessionViewModel,
  getPageCount,
  getVisiblePage,
} from './sessionView';
import { createSessionPublisher, type SessionPublisher } from './sessionPublish';
import { buildCompletionStatusMessage } from './status';
import type {
  ResultCellSelection,
  ResultChartViewModel,
  ResultSessionCompletion,
  ResultSessionDescriptor,
  ResultSessionViewModel,
  ResultSortState,
} from './types';
export type {
  ResultSessionCompletion,
  ResultSessionDescriptor,
  ResultSessionHandle,
  ResultSessionViewModel,
} from './types';

export function getDocumentLabel(editor: TextEditor): string {
  return path.basename(editor.document.uri.fsPath || editor.document.fileName || editor.document.uri.path || 'Query');
}

export class QueryResultSession {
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
  private truncated = false;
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
  private readonly publisher: SessionPublisher;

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
    this.publisher = createSessionPublisher(() => {
      this.onChange(this);
    });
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

    this.publisher.publish(!wasPageAvailable && this.pageAvailable);
  }

  complete(result: ResultSessionCompletion = {}): void {
    this.ingestor.finalize();
    this.finalized = true;
    this.truncated = result.truncated ?? false;
    this.status = 'success';
    this.executionTimeMs = result.executionTimeMs ?? this.executionTimeMs;
    this.queryId = result.queryId ?? this.queryId;
    this.completedAt = new Date().toISOString();
    this.pageAvailable = true;
    this.clearChartCache();
    this.syncChartState();
    this.statusMessage =
      result.statusMessage ??
      buildCompletionStatusMessage({
        executionTimeMs: this.executionTimeMs,
        materializedRows: this.materializedRows,
        truncated: this.truncated,
      });
    this.publisher.publish(true);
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
    this.publisher.publish(true);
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
    this.publisher.publish(true);
  }

  dispose(): void {
    this.publisher.dispose();
  }

  markDetached(value: boolean): void {
    this.detached = value;
  }

  isDetached(): boolean {
    return this.detached;
  }

  getStore(): NativeResultStoreApi {
    return this.ingestor.getStore();
  }

  getDocumentLabel(): string {
    if (this.descriptor.documentLabel?.trim()) {
      return this.descriptor.documentLabel;
    }

    if (this.descriptor.editor) {
      return getDocumentLabel(this.descriptor.editor);
    }

    const documentUri = this.descriptor.documentUri;
    return path.basename(documentUri?.fsPath || documentUri?.path || 'Query');
  }

  getDocumentUri(): Uri | undefined {
    return this.descriptor.documentUri ?? this.descriptor.editor?.document.uri;
  }

  getEditor(): TextEditor | undefined {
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
    this.publisher.publish(true);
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

    this.publisher.publish(true);
  }

  setViewMode(viewMode: ResultViewMode): void {
    if (viewMode === 'chart' && !this.chartCapability.available) {
      return;
    }

    this.hasExplicitViewMode = true;
    this.viewMode = viewMode;
    this.publisher.publish(true);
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
    this.publisher.publish(true);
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
    this.publisher.publish(true);
  }

  setSearchQuery(query: string): void {
    if (!this.finalized) {
      return;
    }

    this.searchQuery = query.trim();
    this.activePageIndex = 0;
    this.clearChartCache();
    this.publisher.publish(true);
  }

  setChartType(chartType: ResultChartType): void {
    if (!this.finalized || !this.chartCapability.supportedTypes.includes(chartType)) {
      return;
    }

    this.chartType = chartType;
    this.syncChartState();
    this.clearChartCache();
    this.publisher.publish(true);
  }

  setChartMapping(xColumnIndex: number | undefined, yColumnIndex: number | undefined): void {
    if (!this.finalized || !this.chartCapability.available) {
      return;
    }

    this.chartXColumnIndex = xColumnIndex;
    this.chartYColumnIndex = yColumnIndex;
    this.clearChartCache();
    this.publisher.publish(true);
  }

  selectCell(rowIndex: number, columnIndex: number): void {
    this.selectedCell = { rowIndex, columnIndex };
    this.publisher.publish(true);
  }

  getSelectedText(): string | undefined {
    if (!this.selectedCell) {
      return undefined;
    }

    const page = getVisiblePage(
      this.getStore(),
      this.pageAvailable,
      this.activePageIndex,
      this.pageSize,
      this.getViewOptions(),
    );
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
    const clampedPageCount = getPageCount(visibleRows, this.pageSize);
    const pageIndex = Math.min(this.activePageIndex, clampedPageCount - 1);

    if (pageIndex !== this.activePageIndex) {
      this.activePageIndex = pageIndex;
      return this.toViewModel();
    }

    const page = getVisiblePage(this.getStore(), this.pageAvailable, pageIndex, this.pageSize, options);

    return buildResultSessionViewModel({
      descriptor: this.descriptor,
      state: {
        id: this.id,
        status: this.status,
        statusMessage: this.statusMessage,
        errorMessage: this.errorMessage,
        queryId: this.queryId,
        executionTimeMs: this.executionTimeMs,
        startedAt: this.startedAt,
        completedAt: this.completedAt,
        finalized: this.finalized,
        truncated: this.truncated,
        pageSize: this.pageSize,
        pageIndex,
        materializedRows: this.materializedRows,
        pageCountMaterialized: this.pageCountMaterialized,
        pageAvailable: this.pageAvailable,
        searchQuery: this.searchQuery,
        sort: this.sort,
        filters: this.filters,
        selectedCell: this.selectedCell,
      },
      visibleRows,
      pageCount: clampedPageCount,
      page,
      chart: this.buildChartViewModel(options),
    });
  }

  private buildChartViewModel(options: NativeViewOptions | undefined): ResultChartViewModel {
    return buildChartViewModel({
      chartCapability: this.chartCapability,
      chartType: this.chartType,
      chartXColumnIndex: this.chartXColumnIndex,
      chartYColumnIndex: this.chartYColumnIndex,
      viewMode: this.viewMode,
      chartRespectTheme: this.chartRespectTheme,
      finalized: this.finalized,
      getChartData: () => this.getChartData(options),
    });
  }

  private getViewOptions(): NativeViewOptions | undefined {
    return buildNativeViewOptions({
      finalized: this.finalized,
      sort: this.sort,
      filters: this.filters,
      searchQuery: this.searchQuery,
    });
  }

  private getChartData(options: NativeViewOptions | undefined): NativeChartResponse {
    const chartKey = createChartCacheKey({
      chartType: this.chartType,
      chartXColumnIndex: this.chartXColumnIndex,
      chartYColumnIndex: this.chartYColumnIndex,
      viewOptions: options,
    });

    if (chartKey === this.chartCacheKey && this.chartCache) {
      return this.chartCache;
    }

    if (this.chartXColumnIndex === undefined || this.chartYColumnIndex === undefined) {
      throw new Error('Choose both X and Y columns to render a chart.');
    }

    const response = this.getStore().chart({
      chartType: toNativeChartType(this.chartType),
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
    const resolved = resolveChartState({
      columns: this.ingestor.getColumns() ?? [],
      chartType: this.chartType,
      chartXColumnIndex: this.chartXColumnIndex,
      chartYColumnIndex: this.chartYColumnIndex,
      viewMode: this.viewMode,
      hasExplicitViewMode: this.hasExplicitViewMode,
      preferredViewMode: this.preferredViewMode,
      preferredChartType: this.preferredChartType,
    });

    this.chartCapability = resolved.chartCapability;
    this.chartType = resolved.chartType;
    this.chartXColumnIndex = resolved.chartXColumnIndex;
    this.chartYColumnIndex = resolved.chartYColumnIndex;
    this.viewMode = resolved.viewMode;

    if (resolved.cacheInvalidated) {
      this.clearChartCache();
    }
  }

}
