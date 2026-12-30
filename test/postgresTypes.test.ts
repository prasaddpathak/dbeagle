import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

import { POSTGRES_TYPES, buildPoolConfig } from '../src/drivers/postgres/shared';

// Real libraries, no fakes: the fault is one library rewriting a registry another one reads.
const load = createRequire(import.meta.url);
load('vertica-nodejs');
const PgResult = load('pg/lib/result.js') as new (rowMode: string, types: unknown) => Row;
const VerticaResult = load('vertica-nodejs/lib/result.js') as new (rowMode: string) => Row;
const { Client } = load('pg') as { Client: new (config: unknown) => { _types: unknown } };
const config = {
  id: 'pg', name: 'pg', driver: 'postgres' as const,
  settings: { host: 'h', port: 5432, database: 'd', user: 'u', ssl: false },
};

interface Row {
  addFields(fields: { name: string; dataTypeID: number }[]): void;
  parseRow(values: (string | null)[]): unknown[];
}

function parse(result: Row, typed: [number, string | null][]): unknown[] {
  result.addFields(typed.map(([dataTypeID], index) => ({ name: `c${index}`, dataTypeID })));
  return result.parseRow(typed.map(([, value]) => value));
}

const sample: [number, string | null][] = [
  [16, 't'], [16, 'f'], [16, null], [17, '\\x00ff'], [20, '-9007199254740993'], [21, '2'], [23, '3'],
  [700, '1.5'], [1700, '1.50'], [1000, '{t,f}'], [114, '{"a":true}'], [25, 'text'],
];

describe('PostgreSQL type parsing beside Vertica', () => {
  it('returns real booleans and keeps bytea as hex text', () => {
    const client = new Client(buildPoolConfig(config));
    expect(parse(new PgResult('array', client._types), sample)).toEqual([
      true, false, null, '\\x00ff', '-9007199254740993', 2, 3, 1.5, '1.50', [true, false], { a: true }, 'text',
    ]);
  });

  it('is needed because Vertica rewrites the shared parsers', () => {
    const client = new Client({});
    expect(parse(new PgResult('array', client._types), [[16, 't'], [17, '\\x00ff']])).toEqual(['t', '\\x00ff']);
  });

  it('leaves Vertica parsing as it was', () => {
    // Vertica type ids: 5 boolean, 6 integer, 7 float, 16 numeric, 17 varbinary, 20 uuid.
    const verticaSample: [number, string][] = [[5, 't'], [6, '42'], [7, '1.5'], [16, '1.50'], [17, 'ab'], [20, 'u-u']];
    expect(parse(new VerticaResult('array'), verticaSample)).toEqual([true, 42, 1.5, '1.50', 'ab', 'u-u']);
    expect(POSTGRES_TYPES.getTypeParser(23, 'text')('7')).toBe(7);
  });
});
