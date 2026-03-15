import { describe, expect, it } from 'vitest';

import {
  DEFAULT_RESULT_PAGE_SIZE,
  RESULT_PAGE_SIZE_OPTIONS,
  getResultPageSizeOptions,
  normalizeResultPageSize,
} from '../src/results/pageSizing';

describe('result page sizing', () => {
  it('uses a smaller default page size for the grid', () => {
    expect(DEFAULT_RESULT_PAGE_SIZE).toBe(100);
    expect(RESULT_PAGE_SIZE_OPTIONS).toEqual([50, 100, 250, 500, 1000]);
  });

  it('normalizes invalid values to a safe page size', () => {
    expect(normalizeResultPageSize(undefined)).toBe(100);
    expect(normalizeResultPageSize(0)).toBe(1);
    expect(normalizeResultPageSize(-25)).toBe(1);
    expect(normalizeResultPageSize(125.9)).toBe(125);
  });

  it('includes the active page size in the footer options', () => {
    expect(getResultPageSizeOptions(250)).toEqual([50, 100, 250, 500, 1000]);
    expect(getResultPageSizeOptions(750)).toEqual([50, 100, 250, 500, 750, 1000]);
  });
});
