import { describe, expect, it } from 'vitest';
import { toColumns as mysqlColumns } from '../src/drivers/mysql/shared';
import { POSTGRES_TYPES } from '../src/drivers/postgres/shared';
import { parseTrinoResponse } from '../src/drivers/trino/runtime';
import { parseVerticaInteger, toColumns as verticaColumns } from '../src/drivers/vertica/shared';
import { dispatchRpc } from '../src/runtime/protocol';

describe('behaviour only a real server showed', () => {
  it('keeps PostgreSQL dates and timestamps as the server wrote them', () => {
    const parse = (oid: number, text: string) => (POSTGRES_TYPES.getTypeParser(oid, 'text') as (value: string) => unknown)(text);
    expect(parse(1082, '2024-02-29')).toBe('2024-02-29');
    expect(parse(1114, '2024-02-29 23:59:59.123456')).toBe('2024-02-29 23:59:59.123456');
  });
  it('names decimal columns so that they sort as numbers', () => {
    expect(mysqlColumns([{ name: 'a', columnType: 246 } as never])).toEqual([{ name: 'a', type: 'decimal' }]);
    expect(verticaColumns([{ name: 'a', dataTypeID: 16 }])).toEqual([{ name: 'a', type: 'numeric' }]);
  });
  it('keeps every digit of 64-bit integers', () => {
    expect(parseVerticaInteger('9223372036854775807')).toBe('9223372036854775807');
    expect(parseVerticaInteger('42')).toBe(42);
    expect(parseTrinoResponse('{"data":[[9223372036854775807,-9007199254740993,7,1.0E300,"9223372036854775807"]]}'))
      .toEqual({ data: [['9223372036854775807', '-9007199254740993', 7, 1e300, '9223372036854775807']] });
  });
  it('passes on parser errors, which are thrown as strings', async () => {
    const reply = await dispatchRpc({ invoke: () => Promise.reject('Expected: an SQL statement'), dispose: () => Promise.resolve() }, { jsonrpc: '2.0', id: 1, method: 'x' });
    expect(reply.error?.message).toBe('Expected: an SQL statement');
  });
});
