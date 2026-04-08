import type { TextEditor } from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({}));

const sqlParserMocks = vi.hoisted(() => ({
  extractNamedParameters: vi.fn(),
}));

vi.mock('../src/sql/sqlParser', () => ({
  getSqlParserBinding: () => sqlParserMocks,
}));

import { QueryParameterScopeResolver } from '../src/query/queryParameterScope';

function createEditor(): TextEditor {
  return {
    document: {
      uri: {
        toString: () => 'file:///workspace/query.sql',
      },
      version: 1,
    },
  } as unknown as TextEditor;
}

describe('QueryParameterScopeResolver', () => {
  beforeEach(() => {
    sqlParserMocks.extractNamedParameters.mockReset();
  });

  it('keeps selection and document cache entries separate', () => {
    sqlParserMocks.extractNamedParameters
      .mockReturnValueOnce([
        {
          name: 'customer_id',
          placeholder: '$customer_id',
          occurrences: [{ start: 7, end: 19 }],
        },
      ])
      .mockReturnValueOnce([
        {
          name: 'customer_id',
          placeholder: '$customer_id',
          occurrences: [{ start: 7, end: 19 }],
        },
      ]);

    const resolver = new QueryParameterScopeResolver();
    const editor = createEditor();
    const input = {
      sql: 'SELECT $customer_id',
      selectionUsed: false,
      baseOffset: 0,
    };

    resolver.getScopeForEditor(editor, false, input);
    resolver.getScopeForEditor(editor, false, input);
    resolver.getScopeForEditor(editor, true, input);

    expect(sqlParserMocks.extractNamedParameters).toHaveBeenCalledTimes(2);
  });
});
