import { decode, encode } from '@msgpack/msgpack';
import { loadNativeModule } from './module';
import { encodePage, trimEncodeBuffer } from './pageEncoder';
import { normalizeNativePayload } from './serialization';
import type {
  NativeBinding,
  NativeChartRequest,
  NativeChartResponse,
  NativeColumnProfileRequest,
  NativeColumnProfileResponse,
  NativeModule,
  NativePageResponse,
  NativeResultPageInput,
  NativeResultStoreApi as NativeResultStoreContract,
  NativeResultStoreBinding,
  NativeViewOptions,
} from './types';

export type {
  NativeBinding,
  NativeChartRequest,
  NativeChartResponse,
  NativeChartType,
  NativeColumnProfileRequest,
  NativeColumnProfileResponse,
  NativeColumnValueCount,
  NativeFilterCriterion,
  NativePageResponse,
  NativeResultPageInput,
  NativeResultStoreApi,
  NativeSortCriterion,
  NativeViewOptions,
} from './types';

let cachedBinding: NativeBinding | undefined;

function encodeMessagePack(value: unknown): Buffer {
  return Buffer.from(encode(normalizeNativePayload(value)));
}

function decodeMessagePack<T>(value: Buffer): T {
  return decode(value) as T;
}

export class NativeResultStore implements NativeResultStoreContract {
  private readonly binding: NativeResultStoreBinding;

  public constructor(module: NativeModule = loadNativeModule()) {
    this.binding = new module.ResultStore();
  }

  public appendPage(page: NativeResultPageInput): number {
    const count = this.binding.appendPage(encodePage(page).payload);
    trimEncodeBuffer();
    return count;
  }

  public finalize(): void {
    this.binding.finalizeStore();
  }

  public isFinalized(): boolean {
    return this.binding.isFinalized();
  }

  public rowCount(): number {
    return this.binding.rowCount();
  }

  public countRows(options?: NativeViewOptions): number {
    return this.binding.countRows(options ? encodeMessagePack(options) : undefined);
  }

  public getPage(offset: number, limit: number, options?: NativeViewOptions): NativePageResponse {
    return decodeMessagePack<NativePageResponse>(
      this.binding.getPage(offset, limit, options ? encodeMessagePack(options) : undefined),
    );
  }

  public chart(request: NativeChartRequest): NativeChartResponse {
    return decodeMessagePack<NativeChartResponse>(this.binding.chart(encodeMessagePack(request)));
  }

  public columnProfile(request: NativeColumnProfileRequest): NativeColumnProfileResponse {
    return decodeMessagePack<NativeColumnProfileResponse>(this.binding.columnProfile(encodeMessagePack(request)));
  }

  public exportCsv(filePath: string, options?: NativeViewOptions): number {
    return this.binding.exportCsv(filePath, options ? encodeMessagePack(options) : undefined);
  }

  public exportJson(filePath: string, options?: NativeViewOptions): number {
    return this.binding.exportJson(filePath, options ? encodeMessagePack(options) : undefined);
  }

  public dispose(): void {
    this.binding.dispose?.();
  }
}

export function initializeNativeBinding(threadCount: number): NativeBinding {
  if (cachedBinding) {
    return cachedBinding;
  }

  const nativeModule = loadNativeModule();
  nativeModule.configureNativeThreads(threadCount > 0 ? threadCount : undefined);

  cachedBinding = {
    createResultStore: () => new NativeResultStore(nativeModule),
  };

  return cachedBinding;
}

export function getNativeBinding(threadCount = 0): NativeBinding {
  if (!cachedBinding) {
    return initializeNativeBinding(threadCount);
  }

  return cachedBinding;
}
