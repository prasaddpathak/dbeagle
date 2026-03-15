import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { window } from 'vscode';

export type SqlDialect = 'ansi' | 'trino' | 'presto';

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
  readonly compatibilityMode?: string;
  readonly statementCount: number;
  readonly statements: readonly ParsedSqlStatement[];
}

export interface SqlCompletionContext {
  readonly dialect: SqlDialect;
  readonly compatibilityMode?: string;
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
  readonly compatibilityMode?: string;
  readonly readOnly: boolean;
  readonly blockedStatementCount: number;
  readonly statements: readonly ReadOnlyStatementCheck[];
}

export interface FormatSqlResult {
  readonly dialect: SqlDialect;
  readonly compatibilityMode?: string;
  readonly statementCount: number;
  readonly formattedSql: string;
}

interface SqlParserModule {
  parse_sql(sql: string, dialect?: SqlDialect): string;
  completion_context(sql: string, cursorOffset?: number, dialect?: SqlDialect): string;
  check_read_only(sql: string, dialect?: SqlDialect): string;
  format_sql(sql: string, dialect?: SqlDialect): string;
  split_statements(sql: string): string;
}

export interface SqlParserBinding {
  readonly parseSql: (sql: string, dialect?: SqlDialect) => ParseSqlResult;
  readonly completionContext: (sql: string, cursorOffset?: number, dialect?: SqlDialect) => SqlCompletionContext;
  readonly checkReadOnly: (sql: string, dialect?: SqlDialect) => ReadOnlyCheckResult;
  readonly formatSql: (sql: string, dialect?: SqlDialect) => FormatSqlResult;
  readonly splitStatements: (sql: string) => readonly SqlSplitStatement[];
}

const parserSearchRoots = [
  path.resolve(__dirname, 'sql-parser'),
  path.resolve(__dirname, '..', 'crates', 'sql-parser', 'pkg'),
];

const parserRequire = createRequire(__filename);
let cachedParserModule: SqlParserModule | undefined;
let cachedParserBinding: SqlParserBinding | undefined;

function describeDirectoryContents(directory: string): string {
  if (!existsSync(directory)) {
    return '(missing)';
  }

  const entries = readdirSync(directory).sort();
  return entries.length > 0 ? entries.join(', ') : '(empty)';
}

function resolveParserModulePath(): string {
  for (const directory of parserSearchRoots) {
    const entryPath = path.join(directory, 'sql_parser.js');
    if (existsSync(entryPath)) {
      return entryPath;
    }
  }

  const scannedDirectories = parserSearchRoots
    .map((directory) => `${directory}: ${describeDirectoryContents(directory)}`)
    .join('; ');
  throw new Error(`No SQL parser module was found. Scanned ${scannedDirectories}`);
}

function parseResult<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function loadSqlParserModule(): SqlParserModule {
  if (cachedParserModule) {
    return cachedParserModule;
  }

  try {
    const parserModulePath = resolveParserModulePath();
    const loadedModule = parserRequire(parserModulePath) as SqlParserModule | { readonly default?: SqlParserModule };
    const parserModule = (
      'default' in loadedModule && loadedModule.default !== undefined ? loadedModule.default : loadedModule
    ) as SqlParserModule;
    cachedParserModule = parserModule;
    return parserModule;
  } catch (error) {
    const message =
      'DBeagle: Failed to load the SQL parser WASM bundle. Build the parser before activating the extension. ' +
      `${error instanceof Error ? error.message : String(error)}`;
    void window.showErrorMessage(message);
    throw new Error(message);
  }
}

export async function initializeSqlParser(): Promise<SqlParserBinding> {
  if (cachedParserBinding) {
    return cachedParserBinding;
  }

  const parserModule = loadSqlParserModule();
  cachedParserBinding = {
    parseSql: (sql, dialect = 'trino') => parseResult<ParseSqlResult>(parserModule.parse_sql(sql, dialect)),
    completionContext: (sql, cursorOffset, dialect = 'trino') =>
      parseResult<SqlCompletionContext>(parserModule.completion_context(sql, cursorOffset, dialect)),
    checkReadOnly: (sql, dialect = 'trino') =>
      parseResult<ReadOnlyCheckResult>(parserModule.check_read_only(sql, dialect)),
    formatSql: (sql, dialect = 'trino') => parseResult<FormatSqlResult>(parserModule.format_sql(sql, dialect)),
    splitStatements: (sql) => parseResult<SqlSplitStatement[]>(parserModule.split_statements(sql)),
  };

  return cachedParserBinding;
}

export function getSqlParserBinding(): SqlParserBinding {
  if (!cachedParserBinding) {
    throw new Error('DBeagle: SQL parser binding has not been initialized yet.');
  }

  return cachedParserBinding;
}
