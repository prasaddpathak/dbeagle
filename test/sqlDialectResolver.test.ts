import { describe, expect, it } from 'vitest';

import { resolveSqlDialectForEditorContext } from '../src/sql/dialectResolver';

describe('resolveSqlDialectForEditorContext', () => {
  it('prefers the active connection dialect when one exists', () => {
    expect(
      resolveSqlDialectForEditorContext({
        languageId: 'sql',
        activeConnectionDriverId: 'postgres',
      }),
    ).toBe('postgres');

    expect(
      resolveSqlDialectForEditorContext({
        languageId: 'sql',
        activeConnectionDriverId: 'mysql',
      }),
    ).toBe('mysql');

    expect(
      resolveSqlDialectForEditorContext({
        languageId: 'sql',
        activeConnectionDriverId: 'mssql',
      }),
    ).toBe('mssql');

    expect(
      resolveSqlDialectForEditorContext({
        languageId: 'sql',
        activeConnectionDriverId: 'vertica',
      }),
    ).toBe('vertica');
  });

  it('falls back to the document language when there is no active connection', () => {
    expect(
      resolveSqlDialectForEditorContext({
        languageId: 'postgres',
      }),
    ).toBe('postgres');

    expect(
      resolveSqlDialectForEditorContext({
        languageId: 'sql',
      }),
    ).toBe('ansi');

    expect(
      resolveSqlDialectForEditorContext({
        languageId: 'mysql',
      }),
    ).toBe('mysql');

    expect(
      resolveSqlDialectForEditorContext({
        languageId: 'mssql',
      }),
    ).toBe('mssql');

    expect(
      resolveSqlDialectForEditorContext({
        languageId: 'tsql',
      }),
    ).toBe('mssql');
  });
});
