import { loadSqlParserModule } from './module';
import type {
  FormatSqlResult,
  ParseSqlResult,
  ReadOnlyCheckResult,
  SqlCompletionResult,
  SqlCompletionContext,
  SqlNamedParameter,
  SqlParserBinding,
  SqlSplitStatement,
  SqlQueryOutline,
} from './types';

export type { SqlDialect, SqlSplitStatement, SqlQueryOutline } from './types';
let cachedParserBinding: SqlParserBinding | undefined;

function parseResult<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function normalizeNamedParameters(raw: unknown): SqlNamedParameter[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const normalized: SqlNamedParameter[] = [];

  for (const parameter of raw) {
    if (!parameter || typeof parameter !== 'object') {
      continue;
    }

    const candidate = parameter as {
      readonly name?: unknown;
      readonly placeholder?: unknown;
      readonly occurrences?: unknown;
    };
    if (typeof candidate.name !== 'string' || typeof candidate.placeholder !== 'string' || !Array.isArray(candidate.occurrences)) {
      continue;
    }

    const occurrences: Array<{ readonly start: number; readonly end: number }> = [];
    for (const occurrence of candidate.occurrences) {
      if (!occurrence || typeof occurrence !== 'object') {
        continue;
      }

      const bounds = occurrence as {
        readonly start?: unknown;
        readonly end?: unknown;
        readonly startOffset?: unknown;
        readonly endOffset?: unknown;
      };
      const start =
        typeof bounds.start === 'number'
          ? bounds.start
          : typeof bounds.startOffset === 'number'
            ? bounds.startOffset
            : undefined;
      const end =
        typeof bounds.end === 'number'
          ? bounds.end
          : typeof bounds.endOffset === 'number'
            ? bounds.endOffset
            : undefined;
      if (start === undefined || end === undefined) {
        continue;
      }

      occurrences.push({ start, end });
    }

    normalized.push({
      name: candidate.name,
      placeholder: candidate.placeholder,
      occurrences,
    });
  }

  return normalized;
}

export function initializeSqlParser(): SqlParserBinding {
  if (cachedParserBinding) {
    return cachedParserBinding;
  }

  const parserModule = loadSqlParserModule();
  cachedParserBinding = {
    parseSql: (sql, dialect = 'trino') => parseResult<ParseSqlResult>(parserModule.parse_sql(sql, dialect)),
    completionContext: (sql, cursorOffset, dialect = 'trino') =>
      parseResult<SqlCompletionContext>(parserModule.completion_context(sql, cursorOffset, dialect)),
    replaceCompletionMetadata: (connectionId, snapshot) => {
      parserModule.replace_completion_metadata(connectionId, JSON.stringify(snapshot));
    },
    clearCompletionMetadata: (connectionId) => {
      parserModule.clear_completion_metadata(connectionId);
    },
    completeWithMetadata: (
      connectionId,
      sql,
      cursorOffset,
      dialect = 'trino',
      defaultCatalog,
      defaultSchema,
      maxItems,
    ) =>
      parseResult<SqlCompletionResult>(
        parserModule.complete_with_metadata(
          connectionId,
          sql,
          cursorOffset,
          dialect,
          defaultCatalog,
          defaultSchema,
          maxItems,
        ),
      ),
    checkReadOnly: (sql, dialect = 'trino') =>
      parseResult<ReadOnlyCheckResult>(parserModule.check_read_only(sql, dialect)),
    formatSql: (sql, dialect = 'trino') => parseResult<FormatSqlResult>(parserModule.format_sql(sql, dialect)),
    splitStatements: (sql) => parseResult<SqlSplitStatement[]>(parserModule.split_statements(sql)),
    buildQueryOutline: (sql, dialect = 'trino') =>
      parseResult<SqlQueryOutline>(parserModule.build_query_outline(sql, dialect)),
    extractNamedParameters: (sql) =>
      normalizeNamedParameters(parseResult<unknown>(parserModule.extract_named_parameters(sql))),
  };

  return cachedParserBinding;
}

export function getSqlParserBinding(): SqlParserBinding {
  if (!cachedParserBinding) {
    throw new Error('DBeagle: SQL parser binding has not been initialized yet.');
  }

  return cachedParserBinding;
}
