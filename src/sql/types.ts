export type SqlDialect = 'ansi' | 'mysql' | 'mssql' | 'postgres' | 'trino' | 'vertica';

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

export interface SqlCompletionMetadataSnapshot {
  readonly catalogs: readonly {
    readonly name: string;
  }[];
  readonly schemas: readonly {
    readonly catalog: string;
    readonly name: string;
  }[];
  readonly tables: readonly {
    readonly catalog: string;
    readonly schema: string;
    readonly name: string;
    readonly type: 'table' | 'view';
  }[];
  readonly columns: readonly {
    readonly catalog: string;
    readonly schema: string;
    readonly table: string;
    readonly name: string;
    readonly type: string;
    readonly nullable?: boolean;
  }[];
}

export interface SqlCompletionCandidate {
  readonly label: string;
  readonly kind: 'keyword' | 'function' | 'catalog' | 'schema' | 'table' | 'view' | 'column';
  readonly detail?: string;
  readonly documentation?: string;
  readonly insertText: string;
  readonly filterText?: string;
  readonly sortText: string;
}

export interface SqlCompletionResult {
  readonly items: readonly SqlCompletionCandidate[];
  readonly isIncomplete: boolean;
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
  readonly replaceCompletionMetadata: (
    connectionId: string,
    snapshot: SqlCompletionMetadataSnapshot,
  ) => void;
  readonly clearCompletionMetadata: (connectionId?: string) => void;
  readonly completeWithMetadata: (
    connectionId: string,
    sql: string,
    cursorOffset?: number,
    dialect?: SqlDialect,
    defaultCatalog?: string,
    defaultSchema?: string,
    maxItems?: number,
  ) => SqlCompletionResult;
  readonly checkReadOnly: (sql: string, dialect?: SqlDialect) => ReadOnlyCheckResult;
  readonly formatSql: (sql: string, dialect?: SqlDialect) => FormatSqlResult;
  readonly splitStatements: (sql: string) => readonly SqlSplitStatement[];
  readonly buildQueryOutline: (sql: string, dialect?: SqlDialect) => SqlQueryOutline;
  readonly extractNamedParameters: (sql: string) => readonly SqlNamedParameter[];
}

export interface SqlOffsetRange {
  readonly start: number;
  readonly end: number;
}

export interface SqlNamedParameter {
  readonly name: string;
  readonly placeholder: string;
  readonly occurrences: readonly SqlOffsetRange[];
}

export interface SqlQueryOutline {
  readonly statements: readonly SqlOutlineStatement[];
}

export interface SqlOutlineStatement {
  readonly statementType: string;
  readonly range: SqlOffsetRange;
  readonly children: readonly SqlOutlineNode[];
}

export type SqlOutlineNode =
  | { readonly kind: 'table'; readonly name: string; readonly range: SqlOffsetRange }
  | { readonly kind: 'cte'; readonly name: string; readonly range: SqlOffsetRange; readonly children: readonly SqlOutlineNode[] };
