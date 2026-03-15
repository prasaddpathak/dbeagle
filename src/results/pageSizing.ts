export const DEFAULT_RESULT_PAGE_SIZE = 100;

export const RESULT_PAGE_SIZE_OPTIONS = [50, 100, 250, 500, 1000] as const;

export function normalizeResultPageSize(value: number | undefined, fallback = DEFAULT_RESULT_PAGE_SIZE): number {
  const candidate = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.max(1, candidate);
}

export function getResultPageSizeOptions(currentPageSize: number): readonly number[] {
  const normalizedCurrent = normalizeResultPageSize(currentPageSize);
  return [...new Set<number>([...RESULT_PAGE_SIZE_OPTIONS, normalizedCurrent])].sort((left, right) => left - right);
}
