export type SqlDialect = 'ansi' | 'trino';

export interface SqlSplitStatement {
  readonly index: number;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly terminated: boolean;
}

export interface ParsedSqlStatement {
  readonly index: number;
  readonly statementType: string;
  readonly sourceSql: string;
  readonly normalizedSql: string;
  readonly startOffset?: number;
  readonly endOffset?: number;
  readonly readOnlyCandidate: boolean;
  readonly ast: unknown;
}

export interface ParseSqlResult {
  readonly dialect: SqlDialect;
  readonly statementCount: number;
  readonly statements: readonly ParsedSqlStatement[];
}

export interface SqlCompletionContext {
  readonly dialect: SqlDialect;
  readonly cursorOffset: number;
  readonly currentWord: string;
  readonly precedingKeyword?: string;
  readonly clause: string;
  readonly expectsIdentifier: boolean;
  readonly expectsRelation: boolean;
  readonly expectsColumn: boolean;
  readonly withinString: boolean;
  readonly withinQuotedIdentifier: boolean;
  readonly parenthesisDepth: number;
  readonly suggestionKinds: readonly string[];
}

export interface ReadOnlyStatementCheck {
  readonly index: number;
  readonly statementType: string;
  readonly readOnly: boolean;
  readonly reason?: string;
}

export interface ReadOnlyCheckResult {
  readonly dialect: SqlDialect;
  readonly readOnly: boolean;
  readonly blockedStatementCount: number;
  readonly statements: readonly ReadOnlyStatementCheck[];
}

export interface FormatSqlResult {
  readonly dialect: SqlDialect;
  readonly statementCount: number;
  readonly formattedSql: string;
}

export interface SqlParserBinding {
  readonly parseSql: (sql: string, dialect?: SqlDialect) => ParseSqlResult;
  readonly completionContext: (sql: string, cursorOffset?: number, dialect?: SqlDialect) => SqlCompletionContext;
  readonly checkReadOnly: (sql: string, dialect?: SqlDialect) => ReadOnlyCheckResult;
  readonly formatSql: (sql: string, dialect?: SqlDialect) => FormatSqlResult;
  readonly splitStatements: (sql: string) => readonly SqlSplitStatement[];
}
