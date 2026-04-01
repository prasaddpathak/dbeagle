import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { window } from 'vscode';

import type { SqlDialect } from './types';

interface SqlParserModule {
  parse_sql(sql: string, dialect?: SqlDialect): string;
  completion_context(sql: string, cursorOffset?: number, dialect?: SqlDialect): string;
  replace_completion_metadata(connectionId: string, metadataJson: string): void;
  clear_completion_metadata(connectionId?: string): void;
  complete_with_metadata(
    connectionId: string,
    sql: string,
    cursorOffset?: number,
    dialect?: SqlDialect,
    defaultCatalog?: string,
    defaultSchema?: string,
    maxItems?: number,
  ): string;
  check_read_only(sql: string, dialect?: SqlDialect): string;
  format_sql(sql: string, dialect?: SqlDialect): string;
  split_statements(sql: string): string;
  build_query_outline(sql: string, dialect?: SqlDialect): string;
  extract_named_parameters(sql: string): string;
}

const parserRequire = createRequire(__filename);
let cachedParserModule: SqlParserModule | undefined;

export function resolveSqlParserModulePath(): string {
  const entryPath = path.resolve(__dirname, 'sql-parser', 'sql_parser.js');
  if (existsSync(entryPath)) {
    return entryPath;
  }

  throw new Error(`No SQL parser bundle was found at ${entryPath}.`);
}

export function loadSqlParserModule(): SqlParserModule {
  if (cachedParserModule) {
    return cachedParserModule;
  }

  try {
    const parserModulePath = resolveSqlParserModulePath();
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
