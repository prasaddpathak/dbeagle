import type { NativeBinding, NativeResultPageInput, NativeResultStoreApi } from '../native/nativeBinding';

import type { ColumnMetadata, QueryResultPage } from './interfaces';

function columnsMatch(left: readonly ColumnMetadata[], right: readonly ColumnMetadata[]): boolean {
  if (left.length !== right.length) {
    return false;
  }

  return left.every((column, index) => {
    const rightColumn = right[index];
    return rightColumn != null && column.name === rightColumn.name && column.type === rightColumn.type;
  });
}

function toNativePage(page: QueryResultPage): NativeResultPageInput {
  return {
    columns: page.columns,
    rows: page.rows,
  };
}

export class DriverResultIngestor {
  private readonly store: NativeResultStoreApi;
  private columns: readonly ColumnMetadata[] | undefined;
  private pageCount = 0;

  constructor(nativeBinding: NativeBinding) {
    this.store = nativeBinding.createResultStore();
  }

  appendPage(page: QueryResultPage): number {
    if (!this.columns) {
      this.columns = page.columns;
    } else if (!columnsMatch(this.columns, page.columns)) {
      throw new Error('Driver result pages changed columns mid-stream.');
    }

    this.pageCount += 1;
    return this.store.appendPage(toNativePage(page));
  }

  finalize(): void {
    this.store.finalize();
  }

  getPageCount(): number {
    return this.pageCount;
  }

  getColumns(): readonly ColumnMetadata[] | undefined {
    return this.columns;
  }

  getStore(): NativeResultStoreApi {
    return this.store;
  }
}
