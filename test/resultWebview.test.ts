import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  Uri: {
    file: (fsPath: string) => ({
      scheme: 'file',
      fsPath,
      path: fsPath,
    }),
    joinPath: (...parts: Array<{ readonly path?: string } | string>) => ({
      path: parts.map((part) => (typeof part === 'string' ? part : (part.path ?? ''))).join('/'),
    }),
  },
  workspace: {
    workspaceFolders: [
      {
        uri: {
          scheme: 'file',
          fsPath: '/workspace',
          path: '/workspace',
        },
      },
    ],
  },
}));

import { buildDefaultExportUri, sanitizeExportBaseName } from '../src/results/webview';

describe('result webview helpers', () => {
  it('sanitizes export base names to a safe file name', () => {
    expect(sanitizeExportBaseName('../../danger?.sql')).toBe('danger-.sql');
    expect(sanitizeExportBaseName('   ...   ')).toBe('query-results');
  });

  it('builds export targets under the source document directory', () => {
    const exportUri = buildDefaultExportUri(
      {
        id: 'abcd1234efgh5678',
        getDocumentUri: () => ({
          scheme: 'file',
          fsPath: '/tmp/reports/query.sql',
          path: '/tmp/reports/query.sql',
        }),
        getDocumentLabel: () => '../../danger?.sql',
      } as never,
      'csv',
    );

    expect(exportUri?.fsPath).toBe(path.join('/tmp/reports', 'danger-abcd1234.csv'));
  });

  it('falls back to the workspace folder when the source document is not file-backed', () => {
    const exportUri = buildDefaultExportUri(
      {
        id: 'abcdef1234567890',
        getDocumentUri: () => ({
          scheme: 'untitled',
          fsPath: '',
          path: 'untitled:Query',
        }),
        getDocumentLabel: () => '...',
      } as never,
      'json',
    );

    expect(exportUri?.fsPath).toBe(path.join('/workspace', 'query-results-abcdef12.json'));
  });
});
