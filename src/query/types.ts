import type { Range } from 'vscode';

export interface QueryLocation {
  readonly line: number;
  readonly column: number;
}

export interface QueryExecutionStatementPlan {
  readonly fragment: import('../sql/sqlParser').SqlSplitStatement;
  readonly templateFragment?: import('../sql/sqlParser').SqlSplitStatement;
  readonly statementType: string;
  readonly range: Range;
}

export interface QueryExecutionStatementResult {
  readonly statementIndex: number;
  readonly statementType: string;
  readonly rowCount: number;
  readonly pageCount: number;
  readonly executionTimeMs?: number;
  readonly queryId?: string;
  readonly range?: Range;
}

export interface ActiveSqlInput {
  readonly sql: string;
  readonly selectionUsed: boolean;
  readonly baseOffset: number;
}

export interface ActiveExecutionDescriptor {
  readonly connectionName: string;
  readonly statementCount: number;
}

export interface QueryExecutionAnnotation {
  readonly kind: 'success' | 'failed' | 'cancelled';
  readonly range: Range;
  readonly title: string;
  readonly tooltip: string;
}

export interface QueryExecutionResult {
  readonly outcome: 'success' | 'cancelled' | 'failed';
  readonly message: string;
}

export interface QueryExecutionState {
  readonly activeExecutionCount: number;
  readonly activeStatementCount: number;
  readonly connectionNames: readonly string[];
}
