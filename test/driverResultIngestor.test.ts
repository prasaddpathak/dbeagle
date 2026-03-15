import { describe, expect, it, vi } from 'vitest';

import { DriverResultIngestor } from '../src/drivers/resultIngestor';
import type { NativeBinding, NativeResultStore, NativeResultPageInput } from '../src/native/nativeBinding';
import type { QueryResultPage } from '../src/drivers/interfaces';

function createStore() {
  const appendPage = vi.fn((_page: NativeResultPageInput) => 2);
  const finalize = vi.fn();

  const store = {
    appendPage,
    finalize,
  } as unknown as NativeResultStore;

  return {
    store,
    appendPage,
    finalize,
  };
}

function createPage(overrides: Partial<QueryResultPage> = {}): QueryResultPage {
  return {
    columns: [
      { name: 'id', type: 'bigint' },
      { name: 'name', type: 'varchar' },
    ],
    rows: [
      [1, 'alpha'],
      [2, 'beta'],
    ],
    pageNumber: 0,
    isLast: false,
    ...overrides,
  };
}

describe('DriverResultIngestor', () => {
  it('passes driver pages directly into the native store', () => {
    const { store, appendPage } = createStore();
    const nativeBinding: NativeBinding = {
      createResultStore: () => store,
    };
    const ingestor = new DriverResultIngestor(nativeBinding);
    const page = createPage();

    ingestor.appendPage(page);

    expect(appendPage).toHaveBeenCalledWith({
      columns: page.columns,
      rows: page.rows,
    });
    expect(ingestor.getPageCount()).toBe(1);
  });

  it('rejects schema drift across streamed pages', () => {
    const { store } = createStore();
    const nativeBinding: NativeBinding = {
      createResultStore: () => store,
    };
    const ingestor = new DriverResultIngestor(nativeBinding);

    ingestor.appendPage(createPage());

    expect(() =>
      ingestor.appendPage(
        createPage({
          pageNumber: 1,
          columns: [{ name: 'renamed', type: 'varchar' }],
        }),
      ),
    ).toThrow('Driver result pages changed columns mid-stream.');
  });

  it('finalizes the native store when requested', () => {
    const { store, finalize } = createStore();
    const nativeBinding: NativeBinding = {
      createResultStore: () => store,
    };
    const ingestor = new DriverResultIngestor(nativeBinding);

    ingestor.finalize();

    expect(finalize).toHaveBeenCalledTimes(1);
  });
});
