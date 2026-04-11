import { describe, expect, it } from 'vitest';
import { vi } from 'vitest';

vi.mock('vscode', () => ({
  Uri: {
    joinPath: (base: { fsPath: string }, ...segments: string[]) => ({
      fsPath: [base.fsPath, ...segments].join('/'),
      path: [base.fsPath, ...segments].join('/'),
      toString: () => [base.fsPath, ...segments].join('/'),
    }),
  },
}));

import { getConnectionDriverIcon } from '../src/providers/connectionTreeIcons';

describe('getConnectionDriverIcon', () => {
  it('returns the registered PostgreSQL asset path', () => {
    const extensionUri = {
      fsPath: '/extension-root',
    } as import('vscode').Uri;

    expect(getConnectionDriverIcon(extensionUri, 'postgres')).toEqual(
      expect.objectContaining({
        fsPath: '/extension-root/resources/icons/drivers/postgresql.png',
      }),
    );
  });

  it('returns the registered MySQL asset path', () => {
    const extensionUri = {
      fsPath: '/extension-root',
    } as import('vscode').Uri;

    expect(getConnectionDriverIcon(extensionUri, 'mysql')).toEqual(
      expect.objectContaining({
        fsPath: '/extension-root/resources/icons/drivers/mysql.png',
      }),
    );
  });

  it('returns the registered SQL Server asset path', () => {
    const extensionUri = {
      fsPath: '/extension-root',
    } as import('vscode').Uri;

    expect(getConnectionDriverIcon(extensionUri, 'mssql')).toEqual(
      expect.objectContaining({
        fsPath: '/extension-root/resources/icons/drivers/mssql.png',
      }),
    );
  });

  it('returns the registered Vertica asset path', () => {
    const extensionUri = {
      fsPath: '/extension-root',
    } as import('vscode').Uri;

    expect(getConnectionDriverIcon(extensionUri, 'vertica')).toEqual(
      expect.objectContaining({
        fsPath: '/extension-root/resources/icons/drivers/vertica.png',
      }),
    );
  });

  it('throws when a driver icon is not registered', () => {
    const extensionUri = {
      fsPath: '/extension-root',
    } as import('vscode').Uri;

    expect(() => getConnectionDriverIcon(extensionUri, 'unknown-driver' as never)).toThrow(
      "No connection tree icon is registered for driver 'unknown-driver'.",
    );
  });
});
