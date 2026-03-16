import {
  Position,
  Range,
  TextDocument,
} from 'vscode';

import type { QueryHistoryStatementEntry } from './historyStore';
import type {
  QueryExecutionStatementResult,
  QueryLocation,
} from './types';
import type { SqlSplitStatement } from '../sql/sqlParser';

export function offsetAtLineAndColumn(text: string, location: QueryLocation): number {
  if (location.line === 1 && location.column === 1) {
    return 0;
  }

  let line = 1;
  let column = 1;

  for (let index = 0; index < text.length; index += 1) {
    if (line === location.line && column === location.column) {
      return index;
    }

    const character = text[index];
    if (character === '\n') {
      line += 1;
      column = 1;
      continue;
    }

    if (character !== '\r') {
      column += 1;
    }
  }

  return text.length;
}

export function extractLocationFromMessage(message: string): QueryLocation | undefined {
  const patterns = [
    /line\s+(\d+)\s*:\s*(\d+)\s*:/i,
    /line\s+(\d+)\s*,\s*column\s+(\d+)/i,
    /line\s*:\s*(\d+)\s*,\s*column\s*:\s*(\d+)/i,
  ];

  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (!match) {
      continue;
    }

    return {
      line: Number(match[1]),
      column: Number(match[2]),
    };
  }

  return undefined;
}

export function extractLocation(error: unknown): QueryLocation | undefined {
  if (error && typeof error === 'object') {
    const candidate = error as {
      readonly queryLocation?: QueryLocation;
      readonly errorLocation?: { readonly lineNumber?: number; readonly columnNumber?: number };
    };

    if (candidate.queryLocation) {
      return candidate.queryLocation;
    }

    if (
      candidate.errorLocation?.lineNumber !== undefined &&
      candidate.errorLocation?.columnNumber !== undefined
    ) {
      return {
        line: candidate.errorLocation.lineNumber,
        column: candidate.errorLocation.columnNumber,
      };
    }
  }

  if (error instanceof Error) {
    return extractLocationFromMessage(error.message);
  }

  if (typeof error === 'string') {
    return extractLocationFromMessage(error);
  }

  return undefined;
}

export function toDiagnosticRange(
  document: TextDocument,
  baseOffset: number,
  sql: string,
  location: QueryLocation | undefined,
  fallbackRange: Range,
): Range {
  if (!location) {
    return fallbackRange;
  }

  const absoluteOffset = baseOffset + offsetAtLineAndColumn(sql, location);
  const start = document.positionAt(absoluteOffset);
  const line = document.lineAt(start.line);
  const endCharacter = Math.min(start.character + 1, line.text.length);

  return new Range(start, new Position(start.line, endCharacter));
}

export function toStatementRange(document: TextDocument, baseOffset: number, statement: SqlSplitStatement): Range {
  return new Range(
    document.positionAt(baseOffset + statement.startOffset),
    document.positionAt(baseOffset + statement.endOffset),
  );
}

export function toStatementStartRange(range: Range): Range {
  return new Range(range.start, range.start);
}

export function toQueryHistoryStatement(result: QueryExecutionStatementResult): QueryHistoryStatementEntry {
  return {
    statementIndex: result.statementIndex,
    statementType: result.statementType,
    rowCount: result.rowCount,
    pageCount: result.pageCount,
    executionTimeMs: result.executionTimeMs,
    queryId: result.queryId,
  };
}
