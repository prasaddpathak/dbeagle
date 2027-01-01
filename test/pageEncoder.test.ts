import { decode, encode } from '@msgpack/msgpack';
import { describe, expect, it } from 'vitest';

import { encodePage, trimEncodeBuffer } from '../src/native/pageEncoder';
import { normalizeNativePayload } from '../src/native/serialization';

const columns = [{ name: 'a', type: 'text' }, { name: 'b' }];
/** What the runtime counted before, and what the store received before. */
const counted = (rows: readonly unknown[]) => Buffer.byteLength(JSON.stringify(rows, (_, value: unknown) => typeof value === 'bigint' ? value.toString() : value));
const stored = (value: unknown) => decode(encode(normalizeNativePayload(value)));

function check(rows: readonly (readonly unknown[])[]) {
  const { payload, jsonBytes } = encodePage({ columns, rows });
  expect(jsonBytes).toBe(counted(rows));
  expect(decode(payload)).toEqual(stored({ columns, rows }));
}

describe('encodePage', () => {
  it('matches the previous size and stored values for every kind of cell', () => {
    const texts = ['', 'plain', 'x'.repeat(31), 'x'.repeat(32), 'x'.repeat(63), 'x'.repeat(64), 'x'.repeat(300), 'x'.repeat(70_000),
      'quote " and \\ slash', 'line\nbreak\ttab\u0000\u001f\u007f', 'é'.repeat(20), '€'.repeat(100), '日本語テキスト', 'emoji 😀 pair', 'a\ud800b', `${'x'.repeat(300)}\udc00`, 'é'.repeat(40_000)];
    const numbers = [0, -0, 1, 127, 128, 255, 256, 65_535, 65_536, 4_294_967_295, 4_294_967_296, -1, -32, -33, -128, -129, -40_000,
      -2_147_483_648, -2_147_483_649, Number.MAX_SAFE_INTEGER, 2 ** 60, 1e21, 0.1, -3.5, 1e-7, Number.NaN, Number.POSITIVE_INFINITY];
    const rest = [null, undefined, true, false, 12n, -(2n ** 80n), new Date(0), new Date('2026-04-08T12:34:56.789Z'), new Date(Number.NaN),
      new Date(8.64e15), new Date(-8.64e15), Buffer.from([0, 9, 10, 99, 100, 255]), new Uint8Array([1, 2]), [1, [2n, 'é']],
      { nested: { at: new Date(0), id: 5n, skip: undefined, list: [null] } }, new Set([1]), new Map([['k', 1]]), () => 1, { toJSON: () => 'custom' }];
    const values: unknown[] = [...texts, ...numbers, ...rest];
    check(values.map((value) => [value, value]));
    check([values]);
    check([]);
    check([[], [1]]);
    // A short row array and a long one use different headers.
    check(Array.from({ length: 70_000 }, (_, index) => [index]));
  });

  it('writes dates exactly as toISOString does', () => {
    const edges = [-62_167_219_200_000, -62_167_219_200_001, 253_402_300_799_999, 253_402_300_800_000, -1, 0, 951_782_400_000,
      4_107_542_399_999, -2_203_891_200_000];
    // A fixed spread over several thousand years, plus every day boundary around leap years.
    for (let i = 0; i < 20_000; i += 1) edges.push(-62_000_000_000_000 + i * 15_700_000_123);
    for (let day = -800; day < 800; day += 1) edges.push(951_782_400_000 + day * 86_400_000, 951_782_400_000 + day * 86_400_000 - 1);
    check(edges.map((epochMs) => [new Date(epochMs)]));
  });

  it('keeps working after a page too large for the reused buffer', () => {
    check(Array.from({ length: 60 }, (_, index) => [index, 'w'.repeat(100_000)]));
    check([[1, 'after']]);
  });

  it('reuses a grown buffer until it is trimmed', () => {
    const wide = Array.from({ length: 60 }, () => ['w'.repeat(100_000)]);
    const first = encodePage({ columns, rows: wide }).payload.buffer;
    expect(encodePage({ columns, rows: wide }).payload.buffer).toBe(first);
    trimEncodeBuffer();
    expect(encodePage({ columns, rows: [[1]] }).payload.buffer.byteLength).toBe(1024 * 1024);
  });
});
