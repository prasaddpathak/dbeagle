/**
 * How many rows each cursor read asks for. Every read costs a network round trip, so reads grow towards
 * about 4 MiB of rows instead of one result page.
 */
export const MAX_FETCH_ROWS = 10_000;
export const TARGET_BATCH_BYTES = 4 * 1024 * 1024;
/**
 * A page also ends at about this much row data, in every driver. Wide rows in 100-row pages live long
 * enough to swell the heap and every buffer downstream: 10 MB pages cost some 200 MB more than these.
 */
export const PAGE_BYTES = 256 * 1024;
/** Rows may turn wide without warning, so a read is at most this many times larger than the one before. */
const GROWTH_FACTOR = 4;
/** The largest row counts as if a batch were made of rows at least this fraction of its size. */
const LARGEST_ROW_DIVISOR = 8;

export interface BatchSize {
  readonly rows: number;
  readonly bytes: number;
  readonly largestRowBytes: number;
}

/** A lower bound on the value's size as JSON, so it never exceeds what the runtime counts against its quota. */
function valueBytes(value: unknown, depth = 0): number {
  // This estimate runs inside the cursor's row event. Leave pathological nesting
  // to the runtime serializer, whose errors are caught at the query boundary.
  if (depth >= 64) return 1;

  if (typeof value === 'string') {
    return value.length + 2;
  }

  if (value === null || value === undefined || typeof value === 'boolean' || value instanceof Date) {
    return 4;
  }

  if (typeof value !== 'object') {
    return 1;
  }

  if (ArrayBuffer.isView(value)) {
    return value.byteLength * 2;
  }

  let bytes = 2;
  if (Array.isArray(value)) {
    for (const item of value) {
      bytes += valueBytes(item, depth + 1);
    }
    return bytes;
  }

  for (const key in value) {
    bytes += key.length + 3 + valueBytes((value as Record<string, unknown>)[key], depth + 1);
  }
  return bytes;
}

export function rowBytes(row: readonly unknown[]): number {
  return valueBytes(row);
}

export function clampFetchSize(rows: number): number {
  return Math.max(1, Math.min(MAX_FETCH_ROWS, rows));
}

/** The next read after one of `requested` rows: grows by a bounded factor, shrinks at once. */
export function nextFetchSize(requested: number, batch: BatchSize): number {
  if (batch.rows === 0) {
    return requested;
  }

  const perRow = Math.max(batch.bytes / batch.rows, batch.largestRowBytes / LARGEST_ROW_DIVISOR, 1);
  return clampFetchSize(Math.min(requested * GROWTH_FACTOR, Math.floor(TARGET_BATCH_BYTES / perRow)));
}
