import type { TextEditor } from 'vscode';

import type { ActiveSqlInput } from './types';

export function formatDuration(milliseconds: number | undefined): string {
  if (milliseconds === undefined) {
    return 'unknown time';
  }

  if (milliseconds < 1000) {
    return `${milliseconds}ms`;
  }

  return `${(milliseconds / 1000).toFixed(2)}s`;
}

export function getActiveSqlInput(editor: TextEditor, executeOnSelection: boolean): ActiveSqlInput | undefined {
  const { document, selection } = editor;
  const selectedText = document.getText(selection);

  if (executeOnSelection && selectedText.trim().length > 0) {
    return {
      sql: selectedText,
      selectionUsed: true,
      baseOffset: document.offsetAt(selection.start),
    };
  }

  const fullText = document.getText();
  if (fullText.trim().length === 0) {
    return undefined;
  }

  return {
    sql: fullText,
    selectionUsed: false,
    baseOffset: 0,
  };
}

export function statementLabel(statementIndex: number, totalStatements: number): string {
  return totalStatements === 1 ? 'statement 1/1' : `statement ${statementIndex + 1}/${totalStatements}`;
}
