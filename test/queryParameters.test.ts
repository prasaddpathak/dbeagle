import { describe, expect, it } from 'vitest';

import type { SqlNamedParameter } from '../src/sql/types';
import {
  buildParameterFieldState,
  resolveSqlInput,
  validateParameterValue,
  type QueryParameterValueState,
} from '../src/query/parameters';

describe('query parameters', () => {
  it('formats supported parameter types when resolving SQL', () => {
    const sql = 'WHERE x = $name AND y = $limit AND z = $enabled AND q = $fallback';
    const fields = buildParameterFieldState(
      [
        {
          name: 'name',
          placeholder: '$name',
          occurrences: [{ start: sql.indexOf('$name'), end: sql.indexOf('$name') + '$name'.length }],
        },
        {
          name: 'limit',
          placeholder: '$limit',
          occurrences: [{ start: sql.indexOf('$limit'), end: sql.indexOf('$limit') + '$limit'.length }],
        },
        {
          name: 'enabled',
          placeholder: '$enabled',
          occurrences: [{ start: sql.indexOf('$enabled'), end: sql.indexOf('$enabled') + '$enabled'.length }],
        },
        {
          name: 'fallback',
          placeholder: '$fallback',
          occurrences: [{ start: sql.indexOf('$fallback'), end: sql.indexOf('$fallback') + '$fallback'.length }],
        },
      ],
      {
        name: { type: 'string', rawValue: "O'Hara" },
        limit: { type: 'number', rawValue: '1000' },
        enabled: { type: 'boolean', rawValue: 'TRUE' },
        fallback: { type: 'null', rawValue: '' },
      },
    );

    const resolution = resolveSqlInput(
      {
        sql,
        selectionUsed: false,
        baseOffset: 0,
      },
      fields,
    );

    expect(resolution.validationIssues).toEqual([]);
    expect(resolution.input?.sql).toBe("WHERE x = 'O''Hara' AND y = 1000 AND z = TRUE AND q = NULL");
    expect(resolution.input?.hasParameters).toBe(true);
  });

  it('dedupes repeated placeholders through one field state', () => {
    const sql = '$customer_id OR id = $customer_id';
    const firstOccurrence = sql.indexOf('$customer_id');
    const secondOccurrence = sql.lastIndexOf('$customer_id');
    const fields = buildParameterFieldState(
      [
        {
          name: 'customer_id',
          placeholder: '$customer_id',
          occurrences: [
            { start: firstOccurrence, end: firstOccurrence + '$customer_id'.length },
            { start: secondOccurrence, end: secondOccurrence + '$customer_id'.length },
          ],
        },
      ],
      {
        customer_id: { type: 'number', rawValue: '42' },
      },
    );

    const resolution = resolveSqlInput(
      {
        sql,
        selectionUsed: false,
        baseOffset: 0,
      },
      fields,
    );

    expect(fields).toHaveLength(1);
    expect(resolution.input?.sql).toBe('42 OR id = 42');
  });

  it('resolves parameters from explicit parser occurrence boundaries', () => {
    const sql = 'SELECT $multiplier';
    const fields = buildParameterFieldState(
      [
        {
          name: 'multiplier',
          placeholder: '$multiplier',
          occurrences: [
            {
              start: sql.indexOf('$multiplier'),
              end: sql.indexOf('$multiplier') + '$multiplier'.length,
            },
          ],
        } as unknown as SqlNamedParameter,
      ],
      {
        multiplier: { type: 'number', rawValue: '1.5' },
      },
    );

    const resolution = resolveSqlInput(
      {
        sql,
        selectionUsed: false,
        baseOffset: 0,
      },
      fields,
    );

    expect(resolution.input?.sql).toBe('SELECT 1.5');
  });

  it('blocks resolution when a visible parameter is missing or invalid', () => {
    const missingString: QueryParameterValueState = { type: 'string', rawValue: '' };
    const invalidNumber: QueryParameterValueState = { type: 'number', rawValue: '10px' };

    expect(validateParameterValue(missingString)).toBe('Enter a value.');
    expect(validateParameterValue(invalidNumber)).toBe('Enter a valid numeric literal.');

    const resolution = resolveSqlInput(
      {
        sql: 'SELECT * FROM demo WHERE id = $id',
        selectionUsed: false,
        baseOffset: 0,
      },
      buildParameterFieldState(
        [
          {
            name: 'id',
            placeholder: '$id',
            occurrences: [{ start: 30, end: 33 }],
          },
        ],
        {
          id: invalidNumber,
        },
      ),
    );

    expect(resolution.input).toBeUndefined();
    expect(resolution.validationIssues).toEqual([
      {
        name: 'id',
        message: 'Enter a valid numeric literal.',
      },
    ]);
  });
});
