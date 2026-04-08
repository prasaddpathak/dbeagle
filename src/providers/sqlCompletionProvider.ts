import {
  commands,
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
  TextDocumentChangeEvent,
  window,
  workspace,
} from 'vscode';

import {
  getSupportedSqlLanguageIds,
} from '../drivers/descriptors';
import type { ConnectionManager } from '../managers/connectionManager';
import type { DriverManager } from '../managers/driverManager';
import { resolveSqlDialectForEditorContext } from '../sql/dialectResolver';
import { getSqlParserBinding } from '../sql/sqlParser';
import type {
  SqlCompletionCandidate,
  SqlCompletionContext,
  SqlDialect,
  SqlParserBinding,
} from '../sql/types';
import { SqlCompletionMetadataService } from './sqlCompletionMetadata';

const COMPLETION_CONTEXT_DEBOUNCE_MS = 60;
const MAX_COMPLETION_ITEMS = 200;
const SUPPORTED_SQL_LANGUAGE_IDS = new Set(getSupportedSqlLanguageIds());
const IDENTIFIER_CHARACTER_PATTERN = /[A-Za-z0-9_$]/u;
const AUTO_TRIGGER_CONTEXT_PATTERN =
  /\b(?:SELECT|FROM|JOIN|LEFT\s+JOIN|RIGHT\s+JOIN|INNER\s+JOIN|FULL\s+JOIN|FULL\s+OUTER\s+JOIN|CROSS\s+JOIN|NATURAL\s+JOIN|WHERE)$/iu;
const JOIN_TRIGGER_PATTERN =
  /\b(?:JOIN|LEFT\s+JOIN|RIGHT\s+JOIN|INNER\s+JOIN|FULL\s+JOIN|FULL\s+OUTER\s+JOIN|CROSS\s+JOIN|NATURAL\s+JOIN)$/iu;
// This sentinel is only used for keyword/function completions when no active connection
// exists; we never sync metadata into WASM for it.
const NO_CONNECTION_COMPLETION_ID = '__dbeagle_no_connection__';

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

      pendingRequest.cancellation = token.onCancellationRequested(() => {
        if (pendingRequest.timer) {
          clearTimeout(pendingRequest.timer);
        }
        finalize(undefined);
      });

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

function isAutoTriggerWhitespace(text: string): boolean {
  return text.length > 0 && /^\s+$/u.test(text);
}

function shouldAutoTriggerContextSuggestions(prefixBeforeChange: string): boolean {
  return AUTO_TRIGGER_CONTEXT_PATTERN.test(prefixBeforeChange) || shouldAutoTriggerJoinOn(prefixBeforeChange);
}

function shouldAutoTriggerJoinOn(prefixBeforeChange: string): boolean {
  const normalizedPrefix = prefixBeforeChange.replace(/\s+$/u, '');
  if (!/\bON$/iu.test(normalizedPrefix)) {
    return false;
  }

  const currentStatementPrefix = normalizedPrefix.slice(normalizedPrefix.lastIndexOf(';') + 1);
  const joinMatch = [...currentStatementPrefix.matchAll(/\b(?:JOIN|LEFT\s+JOIN|RIGHT\s+JOIN|INNER\s+JOIN|FULL\s+JOIN|FULL\s+OUTER\s+JOIN|CROSS\s+JOIN|NATURAL\s+JOIN)\b/giu)].pop();
  if (!joinMatch) {
    return false;
  }

  const betweenJoinAndOn = currentStatementPrefix.slice(joinMatch.index ?? 0, currentStatementPrefix.length - 2);
  return JOIN_TRIGGER_PATTERN.test(joinMatch[0]) && !/\b(?:WHERE|GROUP\s+BY|ORDER\s+BY|HAVING|LIMIT|OFFSET|UNION|INTERSECT|EXCEPT|QUALIFY|WINDOW|OVER)\b/iu.test(betweenJoinAndOn);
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

function shouldSyncCompletionMetadata(context: SqlCompletionContext): boolean {
  return context.suggestionKinds.some((kind) => kind !== 'keyword' && kind !== 'function');
}

function shouldIncludeColumns(context: SqlCompletionContext): boolean {
  return context.suggestionKinds.includes('column') || (!context.expectsRelation && context.expectsIdentifier);
}

function createDocumentation(value: string | undefined): MarkdownString | undefined {
  return value ? new MarkdownString(value) : undefined;
}

function toCompletionItemKind(kind: SqlCompletionCandidate['kind']): CompletionItemKind {
  switch (kind) {
    case 'keyword':
      return CompletionItemKind.Keyword;
    case 'function':
      return CompletionItemKind.Function;
    case 'catalog':
      return CompletionItemKind.Module;
    case 'schema':
      return CompletionItemKind.Folder;
    case 'table':
      return CompletionItemKind.Struct;
    case 'view':
      return CompletionItemKind.Interface;
    case 'column':
      return CompletionItemKind.Field;
  }
}

export class SqlCompletionProvider extends Disposable implements CompletionItemProvider {
  private readonly documentChangeDisposable: Disposable;
  private readonly metadataService: SqlCompletionMetadataService;
  private readonly contextResolver: DebouncedCompletionContextResolver;
  private readonly parser: SqlParserBinding;
  private lastMetadataErrorMessage: string | undefined;

  constructor(
    connectionManager: ConnectionManager,
    driverManager: DriverManager,
  ) {
    const parser = getSqlParserBinding();
    const metadataService = new SqlCompletionMetadataService(connectionManager, driverManager, parser);

    super(() => {
      metadataService.dispose();
    });

    this.metadataService = metadataService;
    this.parser = parser;
    this.contextResolver = new DebouncedCompletionContextResolver(parser);
    this.documentChangeDisposable = workspace.onDidChangeTextDocument((event) => {
      void this.handleDocumentChange(event);
    });
  }

  override dispose(): void {
    this.documentChangeDisposable.dispose();
    super.dispose();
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
    const activeConnection = this.metadataService.getActiveConnection();
    const dialect = resolveSqlDialectForEditorContext({
      languageId: document.languageId,
      activeConnectionDriverId: activeConnection?.driver,
    });
    const completionContext =
      (await this.contextResolver.resolve(document.uri.toString(), sql, cursorOffset, dialect, token)) ??
      createFallbackContext(sql, cursorOffset, dialect);

    if (token.isCancellationRequested || completionContext.withinString || completionContext.withinQuotedIdentifier) {
      return undefined;
    }

    let defaultCatalog: string | undefined;
    let defaultSchema: string | undefined;

    if (activeConnection && shouldSyncCompletionMetadata(completionContext)) {
      try {
        const defaults = await this.metadataService.ensureCompletionMetadata(activeConnection, {
          includeColumns: shouldIncludeColumns(completionContext),
        });
        this.lastMetadataErrorMessage = undefined;
        defaultCatalog = defaults.catalog;
        defaultSchema = defaults.schema;
      } catch (error) {
        if (!token.isCancellationRequested) {
          this.reportMetadataError(error);
        }
        return undefined;
      }
    }

    if (token.isCancellationRequested) {
      return undefined;
    }

    let completionResult;
    try {
      completionResult = this.parser.completeWithMetadata(
        activeConnection?.id ?? NO_CONNECTION_COMPLETION_ID,
        sql,
        cursorOffset,
        dialect,
        defaultCatalog,
        defaultSchema,
        MAX_COMPLETION_ITEMS,
      );
    } catch {
      return undefined;
    }

    const replacementRange = toReplacementRange(document, cursorOffset, completionContext.currentWord);
    return new CompletionList(
      completionResult.items.map((candidate) => this.toCompletionItem(candidate, replacementRange)),
      completionResult.isIncomplete,
    );
  }

  private toCompletionItem(
    candidate: SqlCompletionCandidate,
    replacementRange: Range,
  ): CompletionItem {
    const item = new CompletionItem(candidate.label, toCompletionItemKind(candidate.kind));
    item.detail = candidate.detail;
    item.documentation = createDocumentation(candidate.documentation);
    item.insertText = candidate.insertText;
    item.filterText = candidate.filterText;
    item.range = replacementRange;
    item.sortText = candidate.sortText;
    return item;
  }

  private async handleDocumentChange(event: TextDocumentChangeEvent): Promise<void> {
    const editor = window.activeTextEditor;
    if (!editor || editor.document.uri.toString() !== event.document.uri.toString()) {
      return;
    }

    if (!isSupportedSqlDocument(event.document) || event.contentChanges.length !== 1) {
      return;
    }

    const change = event.contentChanges[0];
    if (!change || change.rangeLength !== 0 || !isAutoTriggerWhitespace(change.text)) {
      return;
    }

    const sql = event.document.getText();
    const prefixBeforeChange = sql.slice(0, change.rangeOffset);
    if (!shouldAutoTriggerContextSuggestions(prefixBeforeChange)) {
      return;
    }

    let completionContext: SqlCompletionContext;
    try {
      const activeConnection = this.metadataService.getActiveConnection();
      completionContext = this.parser.completionContext(
        sql,
        change.rangeOffset + change.text.length,
        resolveSqlDialectForEditorContext({
          languageId: event.document.languageId,
          activeConnectionDriverId: activeConnection?.driver,
        }),
      );
    } catch {
      return;
    }

    if (
      completionContext.withinString ||
      completionContext.withinQuotedIdentifier ||
      (!completionContext.expectsRelation && !completionContext.expectsColumn)
    ) {
      return;
    }

    // Text change events can arrive before VS Code updates the visible selection, so
    // triggering directly from the edit context is more reliable than checking the cursor.
    await commands.executeCommand('editor.action.triggerSuggest');
  }

  private reportMetadataError(error: unknown): void {
    const message =
      error instanceof Error
        ? error.message
        : 'DBeagle could not load SQL completion metadata.';
    if (message === this.lastMetadataErrorMessage) {
      return;
    }

    this.lastMetadataErrorMessage = message;
    void window.showErrorMessage(message);
  }
}
