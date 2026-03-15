import { decode, encode } from '@msgpack/msgpack';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { window } from 'vscode';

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
  readonly caseSensitive?: boolean;
}

export interface NativeSearchQuery {
  readonly query: string;
  readonly columns?: readonly (number | string)[];
  readonly caseSensitive?: boolean;
  readonly limit?: number;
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

export interface NativeSearchMatchCell {
  readonly columnIndex: number;
  readonly columnName: string;
  readonly value: unknown;
}

export interface NativeSearchMatch {
  readonly rowIndex: number;
  readonly cells: readonly NativeSearchMatchCell[];
}

export interface NativeSearchResponse {
  readonly query: string;
  readonly totalMatches: number;
  readonly matches: readonly NativeSearchMatch[];
}

export interface NativeAggregateDefinition {
  readonly kind: 'count' | 'sum' | 'avg' | 'min' | 'max';
  readonly column?: number | string;
  readonly alias?: string;
}

export interface NativeAggregateRequest {
  readonly aggregates: readonly NativeAggregateDefinition[];
  readonly options?: NativeViewOptions;
}

export interface NativeAggregateValue {
  readonly alias: string;
  readonly kind: NativeAggregateDefinition['kind'];
  readonly columnIndex?: number;
  readonly value: unknown;
}

export interface NativeAggregateResponse {
  readonly totalRows: number;
  readonly visibleRows: number;
  readonly values: readonly NativeAggregateValue[];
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

interface NativeResultStoreBinding {
  appendPage?(payload: Buffer): number;
  append_page?(payload: Buffer): number;
  finalizeStore?(): void;
  finalize_store?(): void;
  isFinalized?(): boolean;
  is_finalized?(): boolean;
  rowCount?(): number;
  row_count?(): number;
  countRows?(options?: Buffer): number;
  count_rows?(options?: Buffer): number;
  getPage?(offset: number, limit: number, options?: Buffer): Buffer;
  get_page?(offset: number, limit: number, options?: Buffer): Buffer;
  search?(payload: Buffer): Buffer;
  aggregate?(payload: Buffer): Buffer;
  chart?(payload: Buffer): Buffer;
  exportCsv?(path: string, options?: Buffer): number;
  export_csv?(path: string, options?: Buffer): number;
  exportJson?(path: string, options?: Buffer): number;
  export_json?(path: string, options?: Buffer): number;
}

interface NativeModule {
  configureNativeThreads?(threadCount?: number): void;
  configure_native_threads?(threadCount?: number): void;
  ResultStore: new () => NativeResultStoreBinding;
}

const nativeSearchRoots = [
  path.resolve(__dirname, '..', 'native'),
  path.resolve(__dirname, '..', '..', 'native'),
  path.resolve(process.cwd(), 'native'),
];

let cachedNativeModule: NativeModule | undefined;
let cachedBinding: NativeBinding | undefined;
const nativeRequire = createRequire(__filename);

function encodeMessagePack(value: unknown): Buffer {
  return Buffer.from(encode(value));
}

function decodeMessagePack<T>(value: Buffer): T {
  return decode(value) as T;
}

function invokeNativeFunction<TResult>(
  container: Record<string, unknown>,
  methodNames: readonly string[],
  args: readonly unknown[],
): TResult {
  for (const methodName of methodNames) {
    const candidate = container[methodName];
    if (typeof candidate === 'function') {
      return (candidate as (...callArgs: unknown[]) => TResult).apply(container, args as unknown[]);
    }
  }

  throw new Error(`DBeagle: Native binding is missing method ${methodNames.join(' / ')}`);
}

function describeDirectoryContents(directory: string): string {
  if (!existsSync(directory)) {
    return '(missing)';
  }

  const entries = readdirSync(directory).sort();
  return entries.length > 0 ? entries.join(', ') : '(empty)';
}

function resolveNativeBinaryPath(): string {
  const platformToken = `${process.platform}-${process.arch}`;

  for (const directory of nativeSearchRoots) {
    if (!existsSync(directory)) {
      continue;
    }

    const entries = readdirSync(directory)
      .filter((entry) => entry.endsWith('.node'))
      .sort((left, right) => Number(right.includes(platformToken)) - Number(left.includes(platformToken)));

    if (entries.length > 0) {
      return path.join(directory, entries[0]);
    }
  }

  const scannedDirectories = nativeSearchRoots
    .map((directory) => `${directory}: ${describeDirectoryContents(directory)}`)
    .join('; ');
  throw new Error(
    `No native module was found for ${platformToken}. Scanned ${scannedDirectories}`,
  );
}

function loadNativeModule(): NativeModule {
  if (cachedNativeModule) {
    return cachedNativeModule;
  }

  try {
    const nativeBinaryPath = resolveNativeBinaryPath();
    cachedNativeModule = nativeRequire(nativeBinaryPath) as NativeModule;
    return cachedNativeModule;
  } catch (error) {
    const message =
      `DBeagle: Failed to load native module for ${process.platform}-${process.arch}. ` +
      `Build the native addon before activating the extension. ${error instanceof Error ? error.message : String(error)}`;
    void window.showErrorMessage(message);
    throw new Error(message);
  }
}

export class NativeResultStore {
  private readonly binding: NativeResultStoreBinding;

  public constructor(module: NativeModule = loadNativeModule()) {
    this.binding = new module.ResultStore();
  }

  private invoke<TResult>(methodNames: readonly string[], ...args: readonly unknown[]): TResult {
    // napi-rs currently exposes camelCase methods, but older builds used snake_case.
    return invokeNativeFunction<TResult>(this.binding as Record<string, unknown>, methodNames, args);
  }

  public appendPage(page: NativeResultPageInput): number {
    return this.invoke<number>(['appendPage', 'append_page'], encodeMessagePack(page));
  }

  public finalize(): void {
    this.invoke<void>(['finalizeStore', 'finalize_store']);
  }

  public isFinalized(): boolean {
    return this.invoke<boolean>(['isFinalized', 'is_finalized']);
  }

  public rowCount(): number {
    return this.invoke<number>(['rowCount', 'row_count']);
  }

  public countRows(options?: NativeViewOptions): number {
    return this.invoke<number>(['countRows', 'count_rows'], options ? encodeMessagePack(options) : undefined);
  }

  public getPage(offset: number, limit: number, options?: NativeViewOptions): NativePageResponse {
    return decodeMessagePack<NativePageResponse>(
      this.invoke<Buffer>(['getPage', 'get_page'], offset, limit, options ? encodeMessagePack(options) : undefined),
    );
  }

  public search(query: NativeSearchQuery): NativeSearchResponse {
    return decodeMessagePack<NativeSearchResponse>(this.invoke<Buffer>(['search'], encodeMessagePack(query)));
  }

  public aggregate(request: NativeAggregateRequest): NativeAggregateResponse {
    return decodeMessagePack<NativeAggregateResponse>(this.invoke<Buffer>(['aggregate'], encodeMessagePack(request)));
  }

  public chart(request: NativeChartRequest): NativeChartResponse {
    return decodeMessagePack<NativeChartResponse>(this.invoke<Buffer>(['chart'], encodeMessagePack(request)));
  }

  public exportCsv(filePath: string, options?: NativeViewOptions): number {
    return this.invoke<number>(['exportCsv', 'export_csv'], filePath, options ? encodeMessagePack(options) : undefined);
  }

  public exportJson(filePath: string, options?: NativeViewOptions): number {
    return this.invoke<number>(
      ['exportJson', 'export_json'],
      filePath,
      options ? encodeMessagePack(options) : undefined,
    );
  }
}

export interface NativeBinding {
  readonly createResultStore: () => NativeResultStore;
}

export function initializeNativeBinding(threadCount: number): NativeBinding {
  if (cachedBinding) {
    return cachedBinding;
  }

  const nativeModule = loadNativeModule();
  invokeNativeFunction<void>(
    nativeModule as unknown as Record<string, unknown>,
    ['configureNativeThreads', 'configure_native_threads'],
    [threadCount > 0 ? threadCount : undefined],
  );

  cachedBinding = {
    createResultStore: () => new NativeResultStore(nativeModule),
  };

  return cachedBinding;
}

export function getNativeBinding(): NativeBinding {
  if (!cachedBinding) {
    throw new Error('DBeagle: Native binding has not been initialized yet.');
  }

  return cachedBinding;
}
