import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { encode, decode } from '@msgpack/msgpack';
import { encodePage } from '../native/pageEncoder';
import { normalizeNativePayload } from '../native/serialization';
import type { NativeBinding, NativeBoundedPageResponse, NativeCellText, NativeColumnProfileResponse, NativeModule, NativeStorageUsage } from '../native/types';
import type { ReadOnlyCheckResult, FormatSqlResult, SqlDialect, SqlCompletionResult, SqlSplitStatement } from '../sql/types';
const requireNative = createRequire(__filename);
export interface RuntimeParser {
  replace_completion_metadata?(id: string, metadataJson: string): void;
  /** Both `sql.suggest` functions are missing from older parser bundles. */
  suggest_apply_metadata?(connectionId: string, opsJson: string): void;
  suggest?(connectionId: string, requestJson: string): string;
  check_read_only(sql: string, dialect?: SqlDialect): string;
  format_sql(sql: string, dialect?: SqlDialect): string;
  split_statements?(sql: string): string;
  complete_with_metadata(id: string, sql: string, offset?: number, dialect?: SqlDialect, catalog?: string, schema?: string, maxItems?: number): string;
}
export function loadRuntimeParser(root: string): RuntimeParser {
  const candidates = [path.join(root, 'dist/sql-parser/sql_parser.js'), path.join(root, 'sql-parser/sql_parser.js')];
  const file = candidates.find(existsSync);
  if (!file) throw new Error('SQL parser bundle missing. Run npm run build:sql-parser:debug.');
  return requireNative(file) as RuntimeParser;
}
export function checkReadOnly(parser: RuntimeParser, sql: string, dialect: SqlDialect): ReadOnlyCheckResult {
  return JSON.parse(parser.check_read_only(sql, dialect)) as ReadOnlyCheckResult;
}
export function formatSql(parser: RuntimeParser, sql: string, dialect: SqlDialect): FormatSqlResult {
  return JSON.parse(parser.format_sql(sql, dialect)) as FormatSqlResult;
}
export function splitSql(parser: RuntimeParser, sql: string): readonly SqlSplitStatement[] {
  if (!parser.split_statements) throw new Error('SQL statement splitter is unavailable. Reinstall the matching runtime.');
  return JSON.parse(parser.split_statements(sql)) as SqlSplitStatement[];
}
export function completeSql(parser: RuntimeParser, id: string, sql: string, offset: number, dialect: SqlDialect): SqlCompletionResult {
  return JSON.parse(parser.complete_with_metadata(id, sql, Buffer.byteLength(sql.slice(0, offset)), dialect, undefined, undefined, 100)) as SqlCompletionResult;
}
export function loadRuntimeNative(root: string): NativeBinding {
  const suffix = process.platform === 'win32' ? '-msvc' : process.platform === 'linux' ? '-gnu' : '';
  const file = path.join(root, 'native', `index.${process.platform}-${process.arch}${suffix}.node`);
  const native = requireNative(file) as NativeModule;
  native.configureNativeThreads();
  const pack = (value: unknown): Buffer => Buffer.from(encode(normalizeNativePayload(value)));
  return { trimMemory: () => native.trimMemory?.(), configureResultStorage: limits => native.configureResultStorage(limits), createResultStore: () => {
    const store = new native.ResultStore();
    return {
      appendPage: page => store.appendPage(encodePage(page).payload),
      preparePage: page => { const { payload, jsonBytes } = encodePage(page); return { jsonBytes, append: () => store.appendPage(payload) }; },
      finalize: () => store.finalizeStore(),
      isFinalized: () => store.isFinalized(), rowCount: () => store.rowCount(),
      countRows: options => store.countRows(options ? pack(options) : undefined),
      getPage: (offset, limit, options) => decode(store.getPage(offset, limit, options ? pack(options) : undefined)) as ReturnType<import('../native/types').NativeResultStoreApi['getPage']>,
      chart: request => decode(store.chart(pack(request))) as ReturnType<import('../native/types').NativeResultStoreApi['chart']>,
      columnProfile: request => decode(store.columnProfile(pack(request))) as ReturnType<import('../native/types').NativeResultStoreApi['columnProfile']>,
      exportCsv: (filePath, options) => store.exportCsv(filePath, options ? pack(options) : undefined),
      exportJson: (filePath, options) => store.exportJson(filePath, options ? pack(options) : undefined),
      boundedPage: async (offset, limit, maxBytes, options) => decode(await store.boundedPage(offset, limit, maxBytes, options ? pack(options) : undefined)) as NativeBoundedPageResponse,
      columnProfileAsync: async request => decode(await store.columnProfileAsync(pack(request))) as NativeColumnProfileResponse,
      exportAsync: (filePath, format, options) => store.exportAsync(filePath, format === 'json', options ? pack(options) : undefined),
      cellText: (column, row, start, maxBytes) => decode(store.cellText(column, row, start, maxBytes)) as NativeCellText,
      usage: () => decode(store.usage()) as NativeStorageUsage,
      dispose: () => store.dispose?.(),
    };
  } };
}
