import { loadSqlParserModule } from './module';
import type {
  FormatSqlResult,
  ParseSqlResult,
  ReadOnlyCheckResult,
  SqlCompletionResult,
  SqlCompletionContext,
  SqlParserBinding,
  SqlSplitStatement,
  SqlQueryOutline,
} from './types';

export type { SqlDialect, SqlSplitStatement, SqlQueryOutline } from './types';
let cachedParserBinding: SqlParserBinding | undefined;

function parseResult<T>(raw: string): T {
  return JSON.parse(raw) as T;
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
  };

  return cachedParserBinding;
}

export function getSqlParserBinding(): SqlParserBinding {
  if (!cachedParserBinding) {
    throw new Error('DBeagle: SQL parser binding has not been initialized yet.');
  }

  return cachedParserBinding;
}
