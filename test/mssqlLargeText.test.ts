/** Wire bytes of `varchar(max)` through tedious's real token parser, before and after the replacement. */
import { describe, expect, it } from 'vitest';

import { installLargeTextParsing } from '../src/drivers/mssql/largeText';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the real parser, as the driver loads it
import StreamParser = require('tedious/lib/token/stream-parser');

const join = (...parts: Buffer[]) => Buffer.concat(parts);
const le = (value: bigint | number, bytes: number) => {
  let rest = BigInt(value);
  const out = Buffer.alloc(bytes);
  for (let index = 0; index < bytes; index += 1, rest >>= 8n) {
    out[index] = Number(rest & 0xffn);
  }
  return out;
};

// varchar(max), whose collation picks the code page: SQL_Latin1_General_CP1 and a UTF8 collation.
const CP1252 = Buffer.from([0xa7, 0xff, 0xff, 0x09, 0x04, 0xd0, 0x00, 0x34]);
const UTF8 = Buffer.from([0xa7, 0xff, 0xff, 0x09, 0x04, 0x00, 0x04, 0x00]);
const NVARCHAR = Buffer.from([0xe7, 0xff, 0xff, 0x09, 0x04, 0xd0, 0x00, 0x34]);

const value = (bytes: Buffer, pieces = 1) => {
  const size = Math.max(1, Math.ceil(bytes.length / pieces));
  const chunks: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += size) {
    const piece = bytes.subarray(at, at + size);
    chunks.push(le(piece.length, 4), piece);
  }
  return join(le(bytes.length, 8), ...chunks, le(0, 4));
};
const NULL = le(0xffffffffffffffffn, 8);

const long = 'row 1234567890 '.repeat(2000);
const CELLS: readonly (readonly [type: Buffer, wire: Buffer, expected: string | null])[] = [
  [CP1252, value(Buffer.from(long), 3), long],
  [CP1252, value(Buffer.alloc(0)), ''],
  [CP1252, NULL, null],
  [CP1252, value(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x80])), 'café €'],
  [UTF8, value(Buffer.from('naïve 日本語 🙂'), 5), 'naïve 日本語 🙂'],
  [UTF8, value(Buffer.from('plain')), 'plain'],
  [NVARCHAR, value(Buffer.from('two-byte é 日', 'ucs2')), 'two-byte é 日'],
];

async function parseRows(stream: Buffer, chunkSize: number): Promise<unknown[][]> {
  const chunks: Buffer[] = [];
  for (let at = 0; at < stream.length; at += chunkSize) {
    chunks.push(stream.subarray(at, at + chunkSize));
  }
  const options = { tdsVersion: '7_4', useUTC: true, lowerCaseGuids: false, useColumnNames: false, camelCaseColumns: false };
  const rows: unknown[][] = [];
  for await (const token of StreamParser.parseTokens(chunks, {} as never, options as never)) {
    const { name, columns } = token as unknown as { name: string; columns: { value: unknown }[] };
    if (name === 'ROW') {
      rows.push(columns.map((column) => column.value));
    }
  }
  return rows;
}

const stream = join(
  Buffer.from([0x81]),
  le(CELLS.length, 2),
  ...CELLS.map((cell) => join(le(0, 4), le(1, 2), cell[0], Buffer.from([1]), Buffer.from('c', 'ucs2'))),
  ...[0, 1].map(() => join(Buffer.from([0xd1]), ...CELLS.map((cell) => cell[1]))),
);
const expected = CELLS.map((cell) => cell[2]);

describe('large SQL Server text', () => {
  // First, because installing is for the whole process.
  it('leaves tedious as it is if its reader looks different', async () => {
    for (const changed of [{}, { PLPReader: {} }, { PLPReader: { prototype: {} } }]) {
      expect(installLargeTextParsing(changed)).toBe(false);
    }
    expect(await parseRows(stream, 4096)).toEqual([expected, expected]);
  });

  it('reads as tedious itself does, and the same after the replacement, however the bytes arrive', async () => {
    expect(await parseRows(stream, 4096)).toEqual([expected, expected]);
    expect(installLargeTextParsing()).toBe(true);
    expect(installLargeTextParsing()).toBe(true);
    for (const chunkSize of [1, 7, 4096, stream.length]) {
      expect(await parseRows(stream, chunkSize)).toEqual([expected, expected]);
    }
  });
});
