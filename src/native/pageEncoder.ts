import { encode } from '@msgpack/msgpack';

import { normalizeNativePayload } from './serialization';
import type { NativeResultPageInput } from './types';

/**
 * Writes a result page as MessagePack and measures its rows as JSON, in one pass over the values.
 * Stored values are those of `normalizeNativePayload`; `jsonBytes` is exactly the UTF-8 length of
 * `JSON.stringify(rows)` (bigints as strings). Common values are written here; anything else goes
 * through the general normalizer and encoder.
 */
const POOL_BYTES = 1024 * 1024;
const MAX_KEPT_BYTES = 4 * POOL_BYTES;
/** Characters that JSON escapes, plus surrogates, which it may escape. */
// eslint-disable-next-line no-control-regex
const NEEDS_ESCAPE = /[\u0000-\u001f"\\\ud800-\udfff]/;
const UNPAIRED_SURROGATE = /\p{Surrogate}/u;
/** Years 0000 to 9999, whose ISO form is always 24 characters. */
const FIRST_PLAIN_DATE = -62_167_219_200_000;
const LAST_PLAIN_DATE = 253_402_300_799_999;

let buffer = Buffer.allocUnsafe(POOL_BYTES);
let at = 0;
let jsonBytes = 0;

function reserve(bytes: number): void {
  if (at + bytes <= buffer.length) return;
  const next = Buffer.allocUnsafe(Math.max(buffer.length * 2, at + bytes));
  buffer.copy(next, 0, 0, at);
  buffer = next;
}

function copy(bytes: Uint8Array): void {
  reserve(bytes.length);
  buffer.set(bytes, at);
  at += bytes.length;
}

function byte(value: number): void {
  reserve(1);
  buffer[at++] = value;
}

function arrayHeader(length: number): void {
  reserve(5);
  if (length < 16) buffer[at++] = 0x90 | length;
  else if (length < 0x10000) { buffer[at++] = 0xdc; at = buffer.writeUInt16BE(length, at); }
  else { buffer[at++] = 0xdd; at = buffer.writeUInt32BE(length, at); }
}

function string(text: string): void {
  const length = text.length;
  // Short plain ASCII is quicker to copy here than to hand to Buffer.
  if (length < 64) {
    reserve(length + 2);
    const start = length < 32 ? at + 1 : at + 2;
    let index = 0;
    for (; index < length; index += 1) {
      const code = text.charCodeAt(index);
      if (code < 0x20 || code > 0x7f || code === 0x22 || code === 0x5c) break;
      buffer[start + index] = code;
    }
    if (index === length) {
      if (length < 32) buffer[at] = 0xa0 | length;
      else { buffer[at] = 0xd9; buffer[at + 1] = length; }
      at = start + length;
      jsonBytes += length + 2;
      return;
    }
  }
  const escaped = NEEDS_ESCAPE.test(text);
  // The general encoder decides what becomes of an unpaired surrogate, so this path need not.
  if (escaped && UNPAIRED_SURROGATE.test(text)) return other(text);
  const size = Buffer.byteLength(text);
  reserve(size + 5);
  if (size < 32) buffer[at++] = 0xa0 | size;
  else if (size < 0x100) { buffer[at++] = 0xd9; buffer[at++] = size; }
  else if (size < 0x10000) { buffer[at++] = 0xda; at = buffer.writeUInt16BE(size, at); }
  else { buffer[at++] = 0xdb; at = buffer.writeUInt32BE(size, at); }
  at += buffer.write(text, at, size, 'utf8');
  jsonBytes += escaped ? Buffer.byteLength(JSON.stringify(text)) : size + 2;
}

function integer(value: number): void {
  reserve(5);
  if (value >= 0) {
    if (value < 0x80) buffer[at++] = value;
    else if (value < 0x100) { buffer[at++] = 0xcc; buffer[at++] = value; }
    else if (value < 0x10000) { buffer[at++] = 0xcd; at = buffer.writeUInt16BE(value, at); }
    else { buffer[at++] = 0xce; at = buffer.writeUInt32BE(value, at); }
  } else if (value >= -32) buffer[at++] = value & 0xff;
  else { buffer[at++] = 0xd2; at = buffer.writeInt32BE(value, at); }
  jsonBytes += String(value).length;
}

function digits(value: number, count: number): void {
  for (let index = at + count - 1; index >= at; index -= 1) {
    buffer[index] = 0x30 + (value % 10);
    value = Math.floor(value / 10);
  }
  at += count;
}

/** `Date.toISOString` written from the epoch value; it is by far the slowest part of a date column. */
function isoDate(epochMs: number): void {
  const days = Math.floor(epochMs / 86_400_000);
  const time = epochMs - days * 86_400_000;
  // Howard Hinnant's civil_from_days.
  const shifted = days + 719_468;
  const era = Math.floor(shifted / 146_097);
  const dayOfEra = shifted - era * 146_097;
  const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36_524) - Math.floor(dayOfEra / 146_096)) / 365);
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shiftedMonth = Math.floor((5 * dayOfYear + 2) / 153);
  const month = shiftedMonth < 10 ? shiftedMonth + 3 : shiftedMonth - 9;
  reserve(25);
  buffer[at++] = 0xb8; // fixstr of 24 bytes
  digits(yearOfEra + era * 400 + (month <= 2 ? 1 : 0), 4); buffer[at++] = 0x2d;
  digits(month, 2); buffer[at++] = 0x2d;
  digits(dayOfYear - Math.floor((153 * shiftedMonth + 2) / 5) + 1, 2); buffer[at++] = 0x54;
  digits(Math.floor(time / 3_600_000), 2); buffer[at++] = 0x3a;
  digits(Math.floor(time / 60_000) % 60, 2); buffer[at++] = 0x3a;
  digits(Math.floor(time / 1000) % 60, 2); buffer[at++] = 0x2e;
  digits(time % 1000, 3); buffer[at++] = 0x5a;
  jsonBytes += 26;
}

function other(value: unknown): void {
  copy(encode(normalizeNativePayload(value)));
  // Inside an array so that undefined and functions count as "null"; the brackets come off again.
  jsonBytes += Buffer.byteLength(JSON.stringify([value], (_, item: unknown) => typeof item === 'bigint' ? item.toString() : item)) - 2;
}

function cell(value: unknown): void {
  if (typeof value === 'string') return string(value);
  if (value === null || value === undefined) { byte(0xc0); jsonBytes += 4; return; }
  if (typeof value === 'boolean') { byte(value ? 0xc3 : 0xc2); jsonBytes += value ? 4 : 5; return; }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (!Number.isInteger(value)) {
      reserve(9);
      buffer[at++] = 0xcb;
      at = buffer.writeDoubleBE(value, at);
      jsonBytes += String(value).length;
      return;
    }
    if (value >= -0x80000000 && value <= 0xffffffff) return integer(value);
  } else if (value instanceof Date) {
    const epochMs = value.getTime();
    if (epochMs >= FIRST_PLAIN_DATE && epochMs <= LAST_PLAIN_DATE) return isoDate(epochMs);
  }
  other(value);
}

/**
 * A buffer grown for very wide rows is kept for the next page, as growing one anew for every page leaves
 * several times the page behind as garbage. Call this after a load so it does not stay for good.
 */
export function trimEncodeBuffer(): void {
  if (buffer.length > MAX_KEPT_BYTES) buffer = Buffer.allocUnsafe(POOL_BYTES);
}

/** The payload shares a reused buffer: hand it to the native store before encoding another page. */
export function encodePage(page: NativeResultPageInput): { readonly payload: Buffer; readonly jsonBytes: number } {
  at = 0;
  byte(0x82); // map of "columns" and "rows"
  string('columns');
  other(page.columns);
  string('rows');
  const { rows } = page;
  // The outer brackets and the commas between rows; the header above is not counted.
  jsonBytes = 2 + Math.max(0, rows.length - 1);
  arrayHeader(rows.length);
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    arrayHeader(row.length);
    jsonBytes += 2 + Math.max(0, row.length - 1);
    for (let column = 0; column < row.length; column += 1) cell(row[column]);
  }
  return { payload: buffer.subarray(0, at), jsonBytes };
}
