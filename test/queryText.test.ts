import type { TextEditor } from 'vscode';
import { describe, expect, it } from 'vitest';

import { getErrorMessage } from '../src/query/errorMessages';
import { formatDuration, getActiveSqlInput, statementLabel } from '../src/query/text';

function createEditor(fullText: string, selectedText: string): TextEditor {
  const selection = { start: { line: 0, character: 3 } };

  return {
    selection,
    document: {
      getText: (range?: unknown) => (range === undefined ? fullText : selectedText),
      offsetAt: () => 3,
    },
  } as unknown as TextEditor;
}

describe('query text helpers', () => {
  it('formats durations in milliseconds or seconds', () => {
    expect(formatDuration(undefined)).toBe('unknown time');
    expect(formatDuration(999)).toBe('999ms');
    expect(formatDuration(1500)).toBe('1.50s');
  });

  it('prefers a non-blank selection only when selection execution is enabled', () => {
    expect(getActiveSqlInput(createEditor('-- select 1', 'select 1'), true)).toEqual({
      sql: 'select 1',
      selectionUsed: true,
      baseOffset: 3,
    });
    expect(getActiveSqlInput(createEditor('-- select 1', 'select 1'), false)).toEqual({
      sql: '-- select 1',
      selectionUsed: false,
      baseOffset: 0,
    });
    expect(getActiveSqlInput(createEditor('select 2', '  '), true)?.sql).toBe('select 2');
    expect(getActiveSqlInput(createEditor(' \n ', ''), true)).toBeUndefined();
  });

  it('labels statements by their position', () => {
    expect(statementLabel(0, 1)).toBe('statement 1/1');
    expect(statementLabel(1, 3)).toBe('statement 2/3');
  });

  it('falls back when an error carries no readable message', () => {
    expect(getErrorMessage('  boom  ', 'fallback')).toBe('boom');
    expect(getErrorMessage(new Error(' failed '), 'fallback')).toBe('failed');
    expect(getErrorMessage('   ', 'fallback')).toBe('fallback');
    expect(getErrorMessage({ message: '  ' }, 'fallback')).toBe('fallback');
    expect(getErrorMessage({ message: 5 }, 'fallback')).toBe('fallback');
    expect(getErrorMessage(undefined, 'fallback')).toBe('fallback');
  });
});
