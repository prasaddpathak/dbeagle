/**
 * Wire bytes through tedious's real token parser, so a tedious change that stops using the replaced
 * `readValue`, or changes what it passes to it, fails here.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { exactnessCheck, installExactValueParsing } from '../src/drivers/mssql/exactValues';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the real parser, as the driver loads it
import StreamParser = require('tedious/lib/token/stream-parser');

installExactValueParsing();

const u8 = (value: number) => Buffer.from([value]);
const le = (value: bigint | number, bytes: number) => {
  let rest = BigInt.asUintN(bytes * 8, BigInt(value));
  const out = Buffer.alloc(bytes);
  for (let index = 0; index < bytes; index += 1, rest >>= 8n) {
    out[index] = Number(rest & 0xffn);
  }
  return out;
};
const join = (...parts: Buffer[]) => Buffer.concat(parts);
const sized = (body: Buffer) => join(u8(body.length), body);
const NULL = u8(0);

/** Days since 0001-01-01, computed independently of the code under test. */
function dayNumber(year: number, month: number, day: number): number {
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, day);
  const origin = new Date(0);
  origin.setUTCFullYear(1, 0, 1);
  return Math.round((at.getTime() - origin.getTime()) / 86_400_000);
}
const day = (year: number, month: number, dayOfMonth: number) => le(dayNumber(year, month, dayOfMonth), 3);
const since1900 = (year: number, month: number, dayOfMonth: number) =>
  dayNumber(year, month, dayOfMonth) - dayNumber(1900, 1, 1);
const seconds = (hours: number, minutes: number, secs: number) => BigInt(hours * 3600 + minutes * 60 + secs);
const ticks = (scale: number, hours: number, minutes: number, secs: number, fraction = 0) =>
  le(seconds(hours, minutes, secs) * 10n ** BigInt(scale) + BigInt(fraction), scale <= 2 ? 3 : scale <= 4 ? 4 : 5);

const decimalCell = (unscaled: bigint, bytes: 4 | 8 | 12 | 16) =>
  sized(join(u8(unscaled < 0n ? 0 : 1), le(unscaled < 0n ? -unscaled : unscaled, bytes)));
const moneyBytes = (units: bigint) => join(le(units >> 32n, 4), le(units & 0xffffffffn, 4));
const realBytes = (value: number) => {
  const out = Buffer.alloc(4);
  out.writeFloatLE(value);
  return out;
};
const variantCell = (baseType: number, properties: Buffer, value: Buffer) =>
  join(le(2 + properties.length + value.length, 4), u8(baseType), u8(properties.length), properties, value);

const TYPE = {
  decimal: (precision: number, scale: number) => Buffer.from([0x6a, 17, precision, scale]),
  numeric: (precision: number, scale: number) => Buffer.from([0x6c, 17, precision, scale]),
  moneyN: Buffer.from([0x6e, 8]),
  money: Buffer.from([0x3c]),
  smallmoney: Buffer.from([0x7a]),
  datetimeN: Buffer.from([0x6f, 8]),
  datetime: Buffer.from([0x3d]),
  smalldatetime: Buffer.from([0x3a]),
  date: Buffer.from([0x28]),
  time: (scale: number) => Buffer.from([0x29, scale]),
  datetime2: (scale: number) => Buffer.from([0x2a, scale]),
  datetimeoffset: (scale: number) => Buffer.from([0x2b, scale]),
  real: Buffer.from([0x3b]),
  floatN: Buffer.from([0x6d, 8]),
  int: Buffer.from([0x38]),
  variant: join(u8(0x62), le(8009, 4)),
};

type Cell = readonly [type: Buffer, wire: Buffer, expected: string | number | null];

const CELLS: readonly Cell[] = [
  [TYPE.decimal(38, 10), decimalCell(123456789012345678901234567891n, 16), '12345678901234567890.1234567891'],
  [TYPE.decimal(38, 10), decimalCell(-1n, 4), '-0.0000000001'],
  [TYPE.decimal(38, 10), decimalCell(1_000_000_000n, 4), '0.1000000000'],
  [TYPE.decimal(38, 0), decimalCell(-(10n ** 38n - 1n), 16), `-${'9'.repeat(38)}`],
  [TYPE.decimal(19, 2), decimalCell(9007199254740993n, 8), '90071992547409.93'],
  [TYPE.decimal(19, 0), decimalCell(18446744073709551615n, 8), '18446744073709551615'],
  [TYPE.decimal(28, 4), decimalCell(1n << 64n, 12), '1844674407370955.1616'],
  [TYPE.numeric(5, 0), decimalCell(-12345n, 4), '-12345'],
  [TYPE.numeric(5, 2), decimalCell(0n, 4), '0.00'],
  [TYPE.decimal(10, 2), NULL, null],
  [TYPE.moneyN, sized(moneyBytes(-9223372036854775808n)), '-922337203685477.5808'],
  [TYPE.moneyN, sized(moneyBytes(9223372036854775807n)), '922337203685477.5807'],
  [TYPE.moneyN, sized(moneyBytes(-1n)), '-0.0001'],
  [TYPE.moneyN, sized(le(-2147483648, 4)), '-214748.3648'],
  [TYPE.moneyN, NULL, null],
  [TYPE.money, moneyBytes(12_345_600n), '1234.5600'],
  [TYPE.smallmoney, le(2147483647, 4), '214748.3647'],
  [TYPE.datetimeN, sized(join(le(since1900(1753, 1, 1), 4), le(0, 4))), '1753-01-01 00:00:00.000'],
  [TYPE.datetimeN, sized(join(le(since1900(9999, 12, 31), 4), le(25_919_999, 4))), '9999-12-31 23:59:59.997'],
  [TYPE.datetime, join(le(since1900(2024, 2, 29), 4), le(1, 4)), '2024-02-29 00:00:00.003'],
  [TYPE.datetime, join(le(since1900(2024, 2, 29), 4), le(2, 4)), '2024-02-29 00:00:00.007'],
  [TYPE.datetimeN, sized(join(le(since1900(2079, 6, 6), 2), le(1439, 2))), '2079-06-06 23:59:00'],
  [TYPE.smalldatetime, join(le(0, 2), le(0, 2)), '1900-01-01 00:00:00'],
  [TYPE.datetimeN, NULL, null],
  [TYPE.date, sized(day(1, 1, 1)), '0001-01-01'],
  [TYPE.date, sized(day(9999, 12, 31)), '9999-12-31'],
  [TYPE.date, sized(day(2024, 2, 29)), '2024-02-29'],
  [TYPE.date, sized(day(1900, 3, 1)), '1900-03-01'],
  [TYPE.date, NULL, null],
  ...[0, 1, 2, 3, 4, 5, 6, 7].flatMap((scale): Cell[] => {
    const fraction = Number('1234567'.slice(0, scale));
    const written = scale === 0 ? '23:59:59' : `23:59:59.${'1234567'.slice(0, scale)}`;
    const time = ticks(scale, 23, 59, 59, fraction);
    return [
      [TYPE.time(scale), sized(time), written],
      [TYPE.datetime2(scale), sized(join(time, day(2024, 2, 29))), `2024-02-29 ${written}`],
    ];
  }),
  [TYPE.time(7), sized(ticks(7, 0, 0, 0, 1)), '00:00:00.0000001'],
  [TYPE.datetime2(7), sized(join(ticks(7, 0, 0, 0), day(1, 1, 1))), '0001-01-01 00:00:00.0000000'],
  [TYPE.datetime2(7), sized(join(ticks(7, 23, 59, 59, 9999999), day(9999, 12, 31))), '9999-12-31 23:59:59.9999999'],
  [TYPE.datetime2(7), NULL, null],
  // The wire holds UTC; the text is local time and offset, which can fall on another day.
  [TYPE.datetimeoffset(6), sized(join(ticks(6, 21, 59, 59, 123456), day(2024, 2, 29), le(120, 2))), '2024-02-29 23:59:59.123456 +02:00'],
  [TYPE.datetimeoffset(7), sized(join(ticks(7, 23, 0, 0), day(2023, 12, 31), le(330, 2))), '2024-01-01 04:30:00.0000000 +05:30'],
  [TYPE.datetimeoffset(0), sized(join(ticks(0, 1, 0, 0), day(2024, 3, 1), le(-720, 2))), '2024-02-29 13:00:00 -12:00'],
  [TYPE.datetimeoffset(3), sized(join(ticks(3, 12, 0, 0, 5), day(2024, 3, 1), le(-30, 2))), '2024-03-01 11:30:00.005 -00:30'],
  [TYPE.datetimeoffset(7), sized(join(ticks(7, 0, 0, 0), day(1, 1, 1), le(0, 2))), '0001-01-01 00:00:00.0000000 +00:00'],
  [TYPE.datetimeoffset(7), NULL, null],
  [TYPE.real, realBytes(0.1), 0.1],
  [TYPE.real, realBytes(-3.4028234663852886e38), -3.4028235e38],
  [TYPE.floatN, sized(realBytes(16777217)), 16777216],
  [TYPE.floatN, sized(Buffer.from(new Float64Array([1.0000000000000001e300]).buffer)), 1e300],
  [TYPE.variant, variantCell(0x6a, Buffer.from([38, 10]), join(u8(1), le(123456789012345678901234567891n, 16))), '12345678901234567890.1234567891'],
  [TYPE.variant, variantCell(0x3c, Buffer.alloc(0), moneyBytes(15n)), '0.0015'],
  [TYPE.variant, variantCell(0x3d, Buffer.alloc(0), join(le(0, 4), le(300, 4))), '1900-01-01 00:00:01.000'],
  [TYPE.variant, variantCell(0x28, Buffer.alloc(0), day(2024, 2, 29)), '2024-02-29'],
  [TYPE.variant, variantCell(0x29, u8(7), ticks(7, 1, 2, 3, 4)), '01:02:03.0000004'],
  [TYPE.variant, variantCell(0x2a, u8(3), join(ticks(3, 1, 2, 3, 4), day(2024, 2, 29))), '2024-02-29 01:02:03.004'],
  [TYPE.variant, variantCell(0x2b, u8(0), join(ticks(0, 1, 2, 3), day(2024, 2, 29), le(60, 2))), '2024-02-29 02:02:03 +01:00'],
  [TYPE.variant, variantCell(0x3b, Buffer.alloc(0), realBytes(0.1)), 0.1],
  // Left to tedious: a variant and a fixed type this module does not decode.
  [TYPE.variant, variantCell(0x38, Buffer.alloc(0), le(-7, 4)), -7],
  [TYPE.variant, le(0, 4), null],
  [TYPE.int, le(42, 4), 42],
];

function columnMetadata(types: readonly Buffer[]): Buffer {
  return join(
    u8(0x81),
    le(types.length, 2),
    ...types.map((type) => join(le(0, 4), le(1, 2), type, u8(1), Buffer.from('c', 'ucs2'))),
  );
}

async function parseRows(stream: Buffer, chunkSize: number): Promise<unknown[][]> {
  const chunks: Buffer[] = [];
  for (let at = 0; at < stream.length; at += chunkSize) {
    chunks.push(stream.subarray(at, at + chunkSize));
  }
  const options = { tdsVersion: '7_4', useUTC: true, lowerCaseGuids: false, useColumnNames: false, camelCaseColumns: false };
  const rows: unknown[][] = [];
  for await (const token of StreamParser.parseTokens(chunks, {} as never, options as never)) {
    const { name, columns } = token as unknown as { name: string; columns: { value: unknown }[] };
    if (name === 'ROW' || name === 'NBCROW') {
      rows.push(columns.map((column) => column.value));
    }
  }
  return rows;
}

const metadata = columnMetadata(CELLS.map((cell) => cell[0]));
const expected = CELLS.map((cell) => cell[2]);

describe('exact SQL Server values', () => {
  it('matches the tedious version whose internals were verified', () => {
    const { version } = JSON.parse(readFileSync('node_modules/tedious/package.json', 'utf8')) as { version: string };
    // On a tedious upgrade: check value-parser/readValue and the row parsers, rerun this file and the live
    // comparison with sqlcmd, then update the version here.
    expect(version).toBe('20.6.0');
  });

  it.each([1, 7, 4096])('decodes rows arriving in %i-byte chunks', async (chunkSize) => {
    const row = join(u8(0xd1), ...CELLS.map((cell) => cell[1]));
    expect(await parseRows(join(metadata, row, row), chunkSize)).toEqual([expected, expected]);
  });

  it('decodes null-bitmap rows', async () => {
    const bitmap = Buffer.alloc(Math.ceil(CELLS.length / 8));
    CELLS.forEach((cell, index) => {
      if (cell[2] === null) {
        bitmap[index >> 3]! |= 1 << (index & 7);
      }
    });
    const row = join(u8(0xd2), bitmap, ...CELLS.filter((cell) => cell[2] !== null).map((cell) => cell[1]));
    expect(await parseRows(join(metadata, row), 5)).toEqual([expected]);
  });

  it('writes every calendar day it samples as the proleptic Gregorian date', async () => {
    const days: number[] = [];
    for (let number = 0; number <= dayNumber(9999, 12, 31); number += 97) {
      days.push(number);
    }
    // Both sides of every February and year end over two 400-year cycles.
    for (let year = 1598; year <= 2401; year += 1) {
      days.push(dayNumber(year, 2, 28), dayNumber(year, 2, 28) + 1, dayNumber(year, 12, 31), dayNumber(year, 12, 31) + 1);
    }
    const rows = days.map((number) => join(u8(0xd1), sized(le(number, 3))));
    const parsed = await parseRows(join(columnMetadata([TYPE.date]), ...rows), 4096);
    const origin = new Date(0);
    origin.setUTCFullYear(1, 0, 1);
    expect(parsed.map((row) => row[0])).toEqual(
      days.map((number) => new Date(origin.getTime() + number * 86_400_000).toISOString().slice(0, 10)),
    );
  });

  it('fails the query if the replacement were ever bypassed, whichever row shows it first', () => {
    const columns = [{ name: 'id', type: 'int' }, { name: 'price', type: 'decimal' }, { name: 'at', type: 'datetime2' }];
    const exact = exactnessCheck(columns);
    exact([1, null, '2024-01-01 00:00:00']);
    exact([2, '12345678901234567890.1', null]);
    exact([3, 1.5, null]); // Checked once per column: the parser does not change within a result.

    const rounded = exactnessCheck(columns);
    rounded([1, null, null]);
    expect(() => rounded([2, 12345678901234567000, null])).toThrow('"price" could not be read exactly');
    expect(() => exactnessCheck(columns)([1, '1', new Date()])).toThrow('"at"');
  });
});
