import {
  CancellationToken,
  CompletionItem,
  CompletionItemKind,
  CompletionItemProvider,
  CompletionList,
  Disposable,
  MarkdownString,
  Position,
  Range,
  TextDocument,
} from 'vscode';

import type { CatalogInfo, ColumnInfo, TableInfo } from '../drivers/interfaces';
import type { ConnectionManager } from '../managers/connectionManager';
import type { DriverManager } from '../managers/driverManager';
import { getSqlParserBinding } from '../sql/sqlParser';
import type { SqlCompletionContext, SqlDialect, SqlParserBinding } from '../sql/types';
import type { StoredConnectionConfig } from '../types/connections';
import { SqlCompletionMetadataService } from './sqlCompletionMetadata';

const COMPLETION_CONTEXT_DEBOUNCE_MS = 60;
// Cap the list so one large schema does not flood the VS Code completion widget.
const MAX_COMPLETION_ITEMS = 200;
const SUPPORTED_SQL_LANGUAGE_IDS = new Set(['sql', 'trino', 'postgres']);
const SIMPLE_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_$]*$/u;
const IDENTIFIER_CHARACTER_PATTERN = /[A-Za-z0-9_$]/u;

const SQL_KEYWORDS = [
  'SELECT',
  'FROM',
  'WHERE',
  'JOIN',
  'LEFT JOIN',
  'RIGHT JOIN',
  'INNER JOIN',
  'FULL JOIN',
  'ON',
  'WITH',
  'AS',
  'GROUP BY',
  'ORDER BY',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'DISTINCT',
  'UNION',
  'ALL',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'AND',
  'OR',
  'NOT',
  'NULL',
  'IS',
  'IN',
  'EXISTS',
  'BETWEEN',
  'LIKE',
  'DESC',
  'ASC',
] as const;

const RESERVED_IDENTIFIER_PARTS = new Set(
  SQL_KEYWORDS.flatMap((keyword) => keyword.split(/\s+/u)),
);

const TRINO_FUNCTIONS = [
  {
    name: 'approx_distinct',
    signature: 'approx_distinct(x)',
    description: 'Estimate the number of distinct input values.',
  },
  {
    name: 'array_agg',
    signature: 'array_agg(x)',
    description: 'Aggregate values into an array.',
  },
  {
    name: 'cardinality',
    signature: 'cardinality(x)',
    description: 'Return the number of elements in an array or map.',
  },
  {
    name: 'coalesce',
    signature: 'coalesce(value1, value2, ...)',
    description: 'Return the first non-null argument.',
  },
  {
    name: 'count_if',
    signature: 'count_if(condition)',
    description: 'Count rows where the condition evaluates to true.',
  },
  {
    name: 'current_catalog',
    signature: 'current_catalog()',
    description: 'Return the active catalog name.',
  },
  {
    name: 'current_schema',
    signature: 'current_schema()',
    description: 'Return the active schema name.',
  },
  {
    name: 'date_add',
    signature: "date_add('unit', value, timestamp)",
    description: 'Add a time interval to a date or timestamp.',
  },
  {
    name: 'date_diff',
    signature: "date_diff('unit', timestamp1, timestamp2)",
    description: 'Measure the interval between two dates or timestamps.',
  },
  {
    name: 'date_trunc',
    signature: "date_trunc('unit', timestamp)",
    description: 'Truncate a timestamp to the requested unit.',
  },
  {
    name: 'format_datetime',
    signature: 'format_datetime(timestamp, format)',
    description: 'Render a timestamp as a formatted string.',
  },
  {
    name: 'from_iso8601_timestamp',
    signature: 'from_iso8601_timestamp(string)',
    description: 'Parse an ISO-8601 timestamp string.',
  },
  {
    name: 'json_extract',
    signature: 'json_extract(json, json_path)',
    description: 'Read JSON content using a JSON path expression.',
  },
  {
    name: 'json_extract_scalar',
    signature: 'json_extract_scalar(json, json_path)',
    description: 'Read a scalar JSON value as text.',
  },
  {
    name: 'map_agg',
    signature: 'map_agg(key, value)',
    description: 'Aggregate key-value pairs into a map.',
  },
  {
    name: 'regexp_extract',
    signature: 'regexp_extract(string, pattern)',
    description: 'Extract the first substring matched by a regular expression.',
  },
  {
    name: 'regexp_replace',
    signature: 'regexp_replace(string, pattern, replacement)',
    description: 'Replace regular expression matches in a string.',
  },
  {
    name: 'try_cast',
    signature: 'try_cast(value AS type)',
    description: 'Cast a value and return null instead of failing on errors.',
  },
  {
    name: 'unnest',
    signature: 'unnest(array_or_map)',
    description: 'Expand arrays or maps into rows.',
  },
] as const;

type CompletionGroup = 'metadata' | 'function' | 'keyword';
type RelationInsertMode = 'table_only' | 'schema_qualified' | 'catalog_schema_qualified';

interface IdentifierReference {
  readonly currentWord: string;
  readonly qualifierSegments: readonly string[];
}

interface PendingContextRequest {
  cancellation?: Disposable;
  readonly resolve: (value: SqlCompletionContext | undefined) => void;
  timer?: NodeJS.Timeout;
}

class DebouncedCompletionContextResolver {
  private readonly pending = new Map<string, PendingContextRequest>();

  constructor(
    private readonly parser: SqlParserBinding,
    private readonly debounceMs = COMPLETION_CONTEXT_DEBOUNCE_MS,
  ) {}

  async resolve(
    documentKey: string,
    sql: string,
    cursorOffset: number,
    dialect: SqlDialect,
    token: CancellationToken,
  ): Promise<SqlCompletionContext | undefined> {
    return new Promise((resolve) => {
      if (token.isCancellationRequested) {
        resolve(undefined);
        return;
      }

      const existing = this.pending.get(documentKey);
      if (existing) {
        clearTimeout(existing.timer);
        existing.cancellation?.dispose();
        existing.resolve(undefined);
      }

      const pendingRequest: PendingContextRequest = {
        resolve,
      };
      const finalize = (value: SqlCompletionContext | undefined) => {
        if (this.pending.get(documentKey) === pendingRequest) {
          this.pending.delete(documentKey);
        }
        pendingRequest.cancellation?.dispose();
        resolve(value);
      };

      const cancellation = token.onCancellationRequested(() => {
        if (pendingRequest.timer) {
          clearTimeout(pendingRequest.timer);
        }
        finalize(undefined);
      });

      pendingRequest.cancellation = cancellation;
      pendingRequest.timer = setTimeout(() => {
        try {
          finalize(this.parser.completionContext(sql, cursorOffset, dialect));
        } catch {
          finalize(undefined);
        }
      }, this.debounceMs);

      this.pending.set(documentKey, pendingRequest);
    });
  }
}

function isSupportedSqlDocument(document: TextDocument): boolean {
  return SUPPORTED_SQL_LANGUAGE_IDS.has(document.languageId);
}

function isIdentifierCharacter(character: string | undefined): boolean {
  return character !== undefined && IDENTIFIER_CHARACTER_PATTERN.test(character);
}

function extractCurrentWord(sql: string, cursorOffset: number): string {
  let startOffset = cursorOffset;
  while (startOffset > 0 && isIdentifierCharacter(sql[startOffset - 1])) {
    startOffset -= 1;
  }

  return sql.slice(startOffset, cursorOffset);
}

function getIdentifierReference(
  sql: string,
  cursorOffset: number,
  currentWord: string,
): IdentifierReference {
  const qualifierSegments: string[] = [];
  let scanOffset = cursorOffset - currentWord.length;

  while (scanOffset > 0) {
    while (scanOffset > 0 && /\s/u.test(sql[scanOffset - 1] ?? '')) {
      scanOffset -= 1;
    }

    if (scanOffset === 0 || sql[scanOffset - 1] !== '.') {
      break;
    }
    scanOffset -= 1;

    while (scanOffset > 0 && /\s/u.test(sql[scanOffset - 1] ?? '')) {
      scanOffset -= 1;
    }

    const segmentEnd = scanOffset;
    while (scanOffset > 0 && isIdentifierCharacter(sql[scanOffset - 1])) {
      scanOffset -= 1;
    }

    const segment = sql.slice(scanOffset, segmentEnd);
    if (segment.length === 0) {
      break;
    }

    qualifierSegments.unshift(segment);
  }

  return {
    currentWord,
    qualifierSegments,
  };
}

function quoteIdentifierPart(value: string): string {
  if (SIMPLE_IDENTIFIER_PATTERN.test(value) && !RESERVED_IDENTIFIER_PARTS.has(value.toUpperCase())) {
    return value;
  }

  return `"${value.replaceAll('"', '""')}"`;
}

function joinQualifiedIdentifier(parts: readonly string[]): string {
  return parts.map((part) => quoteIdentifierPart(part)).join('.');
}

function matchesPrefix(candidate: string, prefix: string): boolean {
  return prefix.length === 0 || candidate.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase());
}

function toReplacementRange(
  document: TextDocument,
  cursorOffset: number,
  currentWord: string,
): Range {
  return new Range(
    document.positionAt(cursorOffset - currentWord.length),
    document.positionAt(cursorOffset),
  );
}

function createDocumentation(value: string): MarkdownString {
  return new MarkdownString(value);
}

function resolveCompletionDialect(_document: TextDocument): SqlDialect {
  // DBeagle only ships a Trino runtime today; editor language ids are treated as grammar choices.
  return 'trino';
}

function createFallbackContext(
  sql: string,
  cursorOffset: number,
  dialect: SqlDialect,
): SqlCompletionContext {
  return {
    dialect,
    cursorOffset,
    currentWord: extractCurrentWord(sql, cursorOffset),
    clause: 'unknown',
    expectsIdentifier: false,
    expectsRelation: false,
    expectsColumn: false,
    withinString: false,
    withinQuotedIdentifier: false,
    parenthesisDepth: 0,
    suggestionKinds: ['keyword', 'function', 'table', 'view'],
  };
}

export class SqlCompletionProvider extends Disposable implements CompletionItemProvider {
  private readonly metadataService: SqlCompletionMetadataService;
  private readonly contextResolver: DebouncedCompletionContextResolver;

  constructor(
    connectionManager: ConnectionManager,
    driverManager: DriverManager,
  ) {
    const parser = getSqlParserBinding();
    const metadataService = new SqlCompletionMetadataService(connectionManager, driverManager);

    super(() => {
      metadataService.dispose();
    });

    this.metadataService = metadataService;
    this.contextResolver = new DebouncedCompletionContextResolver(parser);
  }

  async provideCompletionItems(
    document: TextDocument,
    position: Position,
    token: CancellationToken,
  ): Promise<CompletionList | undefined> {
    if (!isSupportedSqlDocument(document)) {
      return undefined;
    }

    const sql = document.getText();
    const cursorOffset = document.offsetAt(position);
    const dialect = resolveCompletionDialect(document);
    const completionContext =
      (await this.contextResolver.resolve(document.uri.toString(), sql, cursorOffset, dialect, token)) ??
      createFallbackContext(sql, cursorOffset, dialect);

    if (token.isCancellationRequested || completionContext.withinString || completionContext.withinQuotedIdentifier) {
      return undefined;
    }

    const reference = getIdentifierReference(sql, cursorOffset, completionContext.currentWord);
    const replacementRange = toReplacementRange(document, cursorOffset, reference.currentWord);
    const items = new Map<string, CompletionItem>();

    if (reference.qualifierSegments.length > 0) {
      const activeConnection = this.metadataService.getActiveConnection();
      if (activeConnection) {
        await this.addQualifiedMetadataItems(
          items,
          activeConnection,
          completionContext,
          reference,
          replacementRange,
          token,
        );
      }
    } else {
      this.addKeywordItems(items, completionContext, replacementRange);
      this.addFunctionItems(items, completionContext, replacementRange);

      const activeConnection = this.metadataService.getActiveConnection();
      if (activeConnection) {
        await this.addUnqualifiedMetadataItems(
          items,
          activeConnection,
          completionContext,
          replacementRange,
          token,
        );
      }
    }

    const sortedItems = [...items.values()].sort((left, right) =>
      this.toSortValue(left).localeCompare(this.toSortValue(right)),
    );
    const isIncomplete = sortedItems.length > MAX_COMPLETION_ITEMS;

    return new CompletionList(
      sortedItems.slice(0, MAX_COMPLETION_ITEMS),
      isIncomplete,
    );
  }

  private async addUnqualifiedMetadataItems(
    items: Map<string, CompletionItem>,
    connection: StoredConnectionConfig,
    completionContext: SqlCompletionContext,
    replacementRange: Range,
    token: CancellationToken,
  ): Promise<void> {
    const suggestionKinds = new Set(completionContext.suggestionKinds);
    const currentWord = completionContext.currentWord;

    const catalogs =
      suggestionKinds.has('catalog') || (!connection.catalog && (suggestionKinds.has('schema') || suggestionKinds.has('table')))
        ? await this.metadataService.getCatalogs(connection)
        : [];
    if (token.isCancellationRequested) {
      return;
    }

    if (suggestionKinds.has('catalog')) {
      this.addCatalogItems(items, catalogs, currentWord, replacementRange);
    }

    const effectiveCatalog = await this.resolveEffectiveCatalog(connection, catalogs);
    if (!effectiveCatalog || token.isCancellationRequested) {
      return;
    }

    const schemas =
      suggestionKinds.has('schema') || (!connection.schema && (suggestionKinds.has('table') || suggestionKinds.has('column')))
        ? await this.metadataService.getSchemas(connection, effectiveCatalog)
        : [];
    if (token.isCancellationRequested) {
      return;
    }

    if (suggestionKinds.has('schema')) {
      this.addSchemaItems(items, schemas, currentWord, replacementRange);
    }

    if (suggestionKinds.has('table') || suggestionKinds.has('view')) {
      const effectiveSchema = await this.resolveEffectiveSchema(connection, effectiveCatalog, schemas);
      const relations = effectiveSchema
        ? await this.metadataService.getTables(connection, effectiveCatalog, effectiveSchema)
        : await this.metadataService.getTablesAcrossCatalog(connection, effectiveCatalog);
      if (token.isCancellationRequested) {
        return;
      }

      this.addRelationItems(
        items,
        relations,
        currentWord,
        replacementRange,
        effectiveSchema ? 'table_only' : 'schema_qualified',
      );
    }

    if (suggestionKinds.has('column')) {
      const effectiveSchema = await this.resolveEffectiveSchema(connection, effectiveCatalog, schemas);
      if (!effectiveSchema || token.isCancellationRequested) {
        return;
      }

      const columns = await this.metadataService.getSchemaColumns(connection, effectiveCatalog, effectiveSchema);
      if (token.isCancellationRequested) {
        return;
      }

      this.addColumnItems(items, columns, currentWord, replacementRange);
    }
  }

  private async addQualifiedMetadataItems(
    items: Map<string, CompletionItem>,
    connection: StoredConnectionConfig,
    completionContext: SqlCompletionContext,
    reference: IdentifierReference,
    replacementRange: Range,
    token: CancellationToken,
  ): Promise<void> {
    const [firstQualifier, secondQualifier, thirdQualifier] = reference.qualifierSegments;
    const effectiveCatalog = await this.resolveEffectiveCatalog(connection);
    const effectiveSchema = effectiveCatalog
      ? await this.resolveEffectiveSchema(connection, effectiveCatalog)
      : undefined;

    if (reference.qualifierSegments.length === 1) {
      if (!completionContext.expectsRelation && effectiveCatalog && effectiveSchema) {
        const columns = await this.metadataService.getColumnsForTable(
          connection,
          effectiveCatalog,
          effectiveSchema,
          firstQualifier,
        );
        if (token.isCancellationRequested) {
          return;
        }

        if (this.addColumnItems(items, columns, reference.currentWord, replacementRange) > 0) {
          return;
        }
      }

      if (effectiveCatalog) {
        const tables = await this.metadataService.getTables(connection, effectiveCatalog, firstQualifier);
        if (token.isCancellationRequested) {
          return;
        }

        if (this.addRelationItems(items, tables, reference.currentWord, replacementRange, 'table_only') > 0) {
          return;
        }
      }

      const schemas = await this.metadataService.getSchemas(connection, firstQualifier);
      if (token.isCancellationRequested) {
        return;
      }

      this.addSchemaItems(items, schemas, reference.currentWord, replacementRange);
      return;
    }

    if (reference.qualifierSegments.length === 2) {
      if (!completionContext.expectsRelation && effectiveCatalog) {
        const columns = await this.metadataService.getColumnsForTable(
          connection,
          effectiveCatalog,
          firstQualifier,
          secondQualifier,
        );
        if (token.isCancellationRequested) {
          return;
        }

        if (this.addColumnItems(items, columns, reference.currentWord, replacementRange) > 0) {
          return;
        }
      }

      const tables = await this.metadataService.getTables(connection, firstQualifier, secondQualifier);
      if (token.isCancellationRequested) {
        return;
      }

      this.addRelationItems(items, tables, reference.currentWord, replacementRange, 'table_only');
      return;
    }

    if (reference.qualifierSegments.length >= 3 && !completionContext.expectsRelation) {
      const columns = await this.metadataService.getColumnsForTable(
        connection,
        firstQualifier,
        secondQualifier,
        thirdQualifier,
      );
      if (token.isCancellationRequested) {
        return;
      }

      this.addColumnItems(items, columns, reference.currentWord, replacementRange);
    }
  }

  private addKeywordItems(
    items: Map<string, CompletionItem>,
    completionContext: SqlCompletionContext,
    replacementRange: Range,
  ): void {
    if (!completionContext.suggestionKinds.includes('keyword')) {
      return;
    }

    for (const keyword of SQL_KEYWORDS) {
      if (!matchesPrefix(keyword, completionContext.currentWord)) {
        continue;
      }

      const item = new CompletionItem(keyword, CompletionItemKind.Keyword);
      item.detail = 'SQL keyword';
      item.documentation = createDocumentation(`Keyword for ${completionContext.dialect.toUpperCase()} SQL authoring.`);
      item.insertText = keyword;
      item.range = replacementRange;
      item.sortText = this.toSortText('keyword', keyword);
      this.addItem(items, `keyword:${keyword}`, item);
    }
  }

  private addFunctionItems(
    items: Map<string, CompletionItem>,
    completionContext: SqlCompletionContext,
    replacementRange: Range,
  ): void {
    if (!completionContext.suggestionKinds.includes('function')) {
      return;
    }

    for (const definition of TRINO_FUNCTIONS) {
      if (!matchesPrefix(definition.name, completionContext.currentWord)) {
        continue;
      }

      const item = new CompletionItem(definition.name, CompletionItemKind.Function);
      item.detail = definition.signature;
      item.documentation = createDocumentation(definition.description);
      item.insertText = definition.name;
      item.range = replacementRange;
      item.sortText = this.toSortText('function', definition.name);
      this.addItem(items, `function:${definition.name}`, item);
    }
  }

  private addCatalogItems(
    items: Map<string, CompletionItem>,
    catalogs: readonly CatalogInfo[],
    currentWord: string,
    replacementRange: Range,
  ): number {
    let addedCount = 0;

    for (const catalog of catalogs) {
      if (!matchesPrefix(catalog.name, currentWord)) {
        continue;
      }

      const item = new CompletionItem(catalog.name, CompletionItemKind.Module);
      item.detail = 'Catalog';
      item.documentation = createDocumentation(`Catalog \`${catalog.name}\``);
      item.insertText = quoteIdentifierPart(catalog.name);
      item.range = replacementRange;
      item.sortText = this.toSortText('metadata', catalog.name);
      this.addItem(items, `catalog:${catalog.name}`, item);
      addedCount += 1;
    }

    return addedCount;
  }

  private addSchemaItems(
    items: Map<string, CompletionItem>,
    schemas: readonly { readonly catalog: string; readonly name: string }[],
    currentWord: string,
    replacementRange: Range,
  ): number {
    let addedCount = 0;

    for (const schema of schemas) {
      if (!matchesPrefix(schema.name, currentWord)) {
        continue;
      }

      const item = new CompletionItem(schema.name, CompletionItemKind.Folder);
      item.detail = `${schema.catalog} • schema`;
      item.documentation = createDocumentation(`Schema \`${schema.catalog}.${schema.name}\``);
      item.insertText = quoteIdentifierPart(schema.name);
      item.range = replacementRange;
      item.sortText = this.toSortText('metadata', `${schema.catalog}.${schema.name}`);
      this.addItem(items, `schema:${schema.catalog}:${schema.name}`, item);
      addedCount += 1;
    }

    return addedCount;
  }

  private addRelationItems(
    items: Map<string, CompletionItem>,
    relations: readonly TableInfo[],
    currentWord: string,
    replacementRange: Range,
    insertMode: RelationInsertMode,
  ): number {
    let addedCount = 0;

    for (const relation of relations) {
      const label =
        insertMode === 'table_only'
          ? relation.name
          : insertMode === 'schema_qualified'
            ? `${relation.schema}.${relation.name}`
            : `${relation.catalog}.${relation.schema}.${relation.name}`;
      if (!matchesPrefix(label, currentWord) && !matchesPrefix(relation.name, currentWord)) {
        continue;
      }

      const insertParts =
        insertMode === 'table_only'
          ? [relation.name]
          : insertMode === 'schema_qualified'
            ? [relation.schema, relation.name]
            : [relation.catalog, relation.schema, relation.name];
      const item = new CompletionItem(
        label,
        relation.type === 'view' ? CompletionItemKind.Interface : CompletionItemKind.Struct,
      );
      item.detail = `${relation.catalog}.${relation.schema} • ${relation.type}`;
      item.documentation = createDocumentation(
        `${relation.type === 'view' ? 'View' : 'Table'} \`${relation.catalog}.${relation.schema}.${relation.name}\``,
      );
      item.insertText = joinQualifiedIdentifier(insertParts);
      item.filterText = `${label} ${relation.name}`;
      item.range = replacementRange;
      item.sortText = this.toSortText('metadata', `${relation.catalog}.${relation.schema}.${relation.name}`);
      this.addItem(
        items,
        `relation:${relation.catalog}:${relation.schema}:${relation.name}:${insertMode}`,
        item,
      );
      addedCount += 1;
    }

    return addedCount;
  }

  private addColumnItems(
    items: Map<string, CompletionItem>,
    columns: readonly ColumnInfo[],
    currentWord: string,
    replacementRange: Range,
  ): number {
    let addedCount = 0;

    for (const column of columns) {
      if (!matchesPrefix(column.name, currentWord)) {
        continue;
      }

      const item = new CompletionItem(column.name, CompletionItemKind.Field);
      item.detail = `${column.table} • ${column.type}`;
      item.documentation = createDocumentation(
        `Column \`${column.catalog}.${column.schema}.${column.table}.${column.name}\`${column.nullable ? ' (nullable)' : ''}`,
      );
      item.insertText = quoteIdentifierPart(column.name);
      item.range = replacementRange;
      item.sortText = this.toSortText('metadata', `${column.name}:${column.table}`);
      this.addItem(
        items,
        `column:${column.catalog}:${column.schema}:${column.table}:${column.name}`,
        item,
      );
      addedCount += 1;
    }

    return addedCount;
  }

  private addItem(
    items: Map<string, CompletionItem>,
    key: string,
    item: CompletionItem,
  ): void {
    if (!items.has(key)) {
      items.set(key, item);
    }
  }

  private async resolveEffectiveCatalog(
    connection: StoredConnectionConfig,
    catalogs?: readonly CatalogInfo[],
  ): Promise<string | undefined> {
    if (connection.catalog) {
      return connection.catalog;
    }

    const availableCatalogs = catalogs ?? await this.metadataService.getCatalogs(connection);
    return availableCatalogs.length === 1 ? availableCatalogs[0]?.name : undefined;
  }

  private async resolveEffectiveSchema(
    connection: StoredConnectionConfig,
    catalog: string,
    schemas?: readonly { readonly catalog: string; readonly name: string }[],
  ): Promise<string | undefined> {
    if (connection.schema) {
      return connection.schema;
    }

    const availableSchemas = schemas ?? await this.metadataService.getSchemas(connection, catalog);
    return availableSchemas.length === 1 ? availableSchemas[0]?.name : undefined;
  }

  private toSortText(group: CompletionGroup, value: string): string {
    const groupPrefix =
      group === 'metadata'
        ? '0'
        : group === 'function'
          ? '1'
          : '2';
    return `${groupPrefix}:${value.toLocaleLowerCase()}`;
  }

  private toSortValue(item: CompletionItem): string {
    return item.sortText ?? (typeof item.label === 'string' ? item.label : item.label.label);
  }
}
