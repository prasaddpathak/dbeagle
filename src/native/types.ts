export interface NativeColumnDefinition {
  readonly name: string;
  readonly type?: string;
}

export interface NativeResultPageInput {
  readonly columns: readonly NativeColumnDefinition[];
  readonly rows: readonly (readonly unknown[])[];
}

export interface NativeSortCriterion {
  readonly column: number | string;
  readonly direction?: 'asc' | 'desc';
  readonly nulls?: 'first' | 'last';
}

export interface NativeFilterCriterion {
  readonly column: number | string;
  readonly operator:
    | 'eq'
    | 'in'
    | 'neq'
    | 'gt'
    | 'gte'
    | 'lt'
    | 'lte'
    | 'contains'
    | 'startsWith'
    | 'endsWith'
    | 'regex'
    | 'isNull'
    | 'isNotNull';
  readonly value?: unknown;
  /** For `in`: rows, in arrival order, whose cell counts as a listed value. Names values too long to send. */
  readonly sameAs?: readonly number[];
  readonly caseSensitive?: boolean;
}

export interface NativeSearchQuery {
  readonly query: string;
  readonly columns?: readonly (number | string)[];
  readonly caseSensitive?: boolean;
}

export interface NativeViewOptions {
  readonly sort?: readonly NativeSortCriterion[];
  readonly filters?: readonly NativeFilterCriterion[];
  readonly search?: NativeSearchQuery;
}

export interface NativePageResponse {
  readonly columns: readonly NativeColumnDefinition[];
  readonly rows: readonly unknown[][];
  readonly offset: number;
  readonly limit: number;
  readonly totalRows: number;
  readonly visibleRows: number;
  readonly finalized: boolean;
}

/** A page that fits in `maxBytes` of JSON whatever its rows hold. */
export interface NativeBoundedPageResponse extends NativePageResponse {
  /** Cells that hold only the start of their value. `source` is the row to ask `cellText` for. */
  readonly clipped: readonly { readonly row: number; readonly column: number; readonly bytes: number; readonly source: number }[];
  /** Rows that were asked for and exist did not fit; they start after the last one here. */
  readonly more: boolean;
}

export interface NativeCellText {
  readonly text: string;
  /** UTF-8 length of the whole value. */
  readonly bytes: number;
  /** Where the next part starts; missing after the last one. */
  readonly next?: number;
}

export interface NativeStorageUsage {
  readonly memoryBytes: number;
  readonly diskBytes: number;
}

/** Shared by all results of the process. */
export interface NativeStorageLimits {
  readonly memoryBytes?: number;
  readonly memoryWithoutDiskBytes?: number;
  readonly diskBytes?: number;
  readonly diskReserveBytes?: number;
  readonly directory?: string;
}

export interface NativeColumnProfileRequest {
  readonly column: number | string;
  readonly options?: NativeViewOptions;
  readonly limit?: number;
  /** Return only the start of long values. */
  readonly clip?: boolean;
}

export interface NativeColumnValueCount {
  readonly value: unknown;
  readonly label: string;
  readonly count: number;
  /** Set when `value` is only the start: the whole size, and a row for `sameAs` and `cellText`. */
  readonly bytes?: number;
  readonly source?: number;
}

export interface NativeColumnProfileResponse {
  readonly totalRows: number;
  readonly visibleRows: number;
  readonly columnIndex: number;
  readonly distinctValues: number;
  readonly truncated: boolean;
  readonly values: readonly NativeColumnValueCount[];
  readonly minimum?: unknown;
  readonly maximum?: unknown;
}

export type NativeChartType = 'bar' | 'line' | 'pie' | 'scatter';

export interface NativeChartRequest {
  readonly chartType: NativeChartType;
  readonly xColumn: number | string;
  readonly yColumn?: number | string;
  readonly options?: NativeViewOptions;
  readonly limit?: number;
}

export interface NativeChartCategoryDatum {
  readonly label: string;
  readonly value: number;
}

export interface NativeChartScatterDatum {
  readonly x: number;
  readonly y: number;
  readonly label: string;
}

export interface NativeChartResponse {
  readonly chartType: NativeChartType;
  readonly totalRows: number;
  readonly visibleRows: number;
  readonly xColumnIndex: number;
  readonly yColumnIndex?: number;
  readonly source: 'aggregated' | 'sampled';
  readonly truncated: boolean;
  readonly categories: readonly NativeChartCategoryDatum[];
  readonly points: readonly NativeChartScatterDatum[];
}

export interface NativeBinding {
  trimMemory?(): void;
  configureResultStorage?(limits: NativeStorageLimits): void;
  readonly createResultStore: () => NativeResultStoreApi;
}

export interface NativeResultStoreBinding {
  appendPage(payload: Buffer): number;
  finalizeStore(): void;
  isFinalized(): boolean;
  rowCount(): number;
  countRows(options?: Buffer): number;
  getPage(offset: number, limit: number, options?: Buffer): Buffer;
  chart(payload: Buffer): Buffer;
  columnProfile(payload: Buffer): Buffer;
  exportCsv(path: string, options?: Buffer): number;
  exportJson(path: string, options?: Buffer): number;
  boundedPage(offset: number, limit: number, maxBytes: number, options?: Buffer): Promise<Buffer>;
  cellText(column: number, row: number, start: number, maxBytes: number): Buffer;
  usage(): Buffer;
  columnProfileAsync(payload: Buffer): Promise<Buffer>;
  exportAsync(path: string, json: boolean, options?: Buffer): Promise<number>;
  /** Frees the rows at once; later calls throw. Older native modules lack it. */
  dispose?(): void;
}

export interface NativeModule {
  configureNativeThreads(threadCount?: number): void;
  /** Missing from older native modules. */
  trimMemory?(): void;
  configureResultStorage(limits: NativeStorageLimits): void;
  ResultStore: new () => NativeResultStoreBinding;
}

export interface NativeResultStoreApi {
  appendPage(page: NativeResultPageInput): number;
  /**
   * Encodes a page once and reports its rows' size as JSON, so a quota can refuse it before it is stored.
   * Call `append` at once: the encoded page is only good until the next one is prepared.
   */
  preparePage?(page: NativeResultPageInput): { readonly jsonBytes: number; append(): number };
  finalize(): void;
  isFinalized(): boolean;
  rowCount(): number;
  countRows(options?: NativeViewOptions): number;
  getPage(offset: number, limit: number, options?: NativeViewOptions): NativePageResponse;
  chart(request: NativeChartRequest): NativeChartResponse;
  columnProfile(request: NativeColumnProfileRequest): NativeColumnProfileResponse;
  exportCsv(filePath: string, options?: NativeViewOptions): number;
  exportJson(filePath: string, options?: NativeViewOptions): number;
  /**
   * These run on a worker thread, as a first look at a large result can take a second. The runtime's
   * own binding has them all.
   */
  boundedPage?(offset: number, limit: number, maxBytes: number, options?: NativeViewOptions): Promise<NativeBoundedPageResponse>;
  columnProfileAsync?(request: NativeColumnProfileRequest): Promise<NativeColumnProfileResponse>;
  exportAsync?(filePath: string, format: 'csv' | 'json', options?: NativeViewOptions): Promise<number>;
  cellText?(column: number, row: number, start: number, maxBytes: number): NativeCellText;
  usage?(): NativeStorageUsage;
  /** Frees the rows at once where the native module supports it. */
  dispose?(): void;
}
