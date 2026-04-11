import { describe, expect, it } from 'vitest';

import {
  getSupportedConnectionFormDriverIds,
  getSupportedSqlLanguageIds,
  resolveSqlDialectForLanguageId,
  supportsConnectionForm,
} from '../src/drivers/descriptors';

describe('driver descriptors', () => {
  it('exposes the shipped connection-form drivers and leaves placeholders unsupported', () => {
    expect(getSupportedConnectionFormDriverIds()).toEqual(['trino', 'postgres', 'mysql', 'mssql']);
    expect(supportsConnectionForm('vertica')).toBe(false);
  });

  it('boots the supported SQL language ids for all shipped runtimes', () => {
    expect(getSupportedSqlLanguageIds()).toEqual(['sql', 'trino', 'postgres', 'mysql', 'mssql', 'tsql']);
  });

  it('resolves driver-specific dialects without changing generic sql files', () => {
    expect(resolveSqlDialectForLanguageId('trino')).toBe('trino');
    expect(resolveSqlDialectForLanguageId('postgres')).toBe('postgres');
    expect(resolveSqlDialectForLanguageId('mysql')).toBe('mysql');
    expect(resolveSqlDialectForLanguageId('mssql')).toBe('mssql');
    expect(resolveSqlDialectForLanguageId('tsql')).toBe('mssql');
    expect(resolveSqlDialectForLanguageId('sql')).toBe('ansi');
  });
});
