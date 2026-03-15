import { randomUUID } from 'node:crypto';

import {
  Diagnostic,
  DiagnosticCollection,
  DiagnosticSeverity,
  Disposable,
  Event,
  EventEmitter,
  Memento,
  languages,
  Position,
  ProgressLocation,
  Range,
  TextDocument,
  TextEditor,
  Uri,
  window,
} from 'vscode';

import type { DBeagleConfiguration } from '../config';
import type { StoredConnectionConfig } from '../types/connections';
import type { DriverManager } from '../managers/driverManager';
import type { ResultViewManager } from '../results/resultViewManager';
import { getSqlParserBinding, type SqlSplitStatement } from '../sql/sqlParser';
import { QueryHistoryStore, type QueryHistoryStatementEntry } from './historyStore';

interface QueryLocation {
  readonly line: number;
  readonly column: number;
}

interface QueryExecutionStatementPlan {
  readonly fragment: SqlSplitStatement;
  readonly statementType: string;
}

interface QueryExecutionStatementResult {
  readonly statementIndex: number;
  readonly statementType: string;
  readonly rowCount: number;
  readonly pageCount: number;
  readonly executionTimeMs?: number;
  readonly queryId?: string;
  readonly preview: string;
  readonly range?: Range;
}

interface ActiveSqlInput {
  readonly sql: string;
  readonly selectionUsed: boolean;
  readonly baseOffset: number;
}

interface ActiveExecutionDescriptor {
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

function formatDuration(milliseconds: number | undefined): string {
  if (milliseconds === undefined) {
    return 'unknown time';
  }

  if (milliseconds < 1000) {
    return `${milliseconds}ms`;
  }

  return `${(milliseconds / 1000).toFixed(2)}s`;
}

function formatPreview(rows: readonly (readonly unknown[])[], columns: readonly { name: string }[]): string {
  if (rows.length === 0 || columns.length === 0) {
    return 'No rows returned.';
  }

  const header = columns.map((column) => column.name).join(' | ');
  const body = rows
    .slice(0, 3)
    .map((row) => row.map((value) => (value === null ? 'NULL' : String(value))).join(' | '))
    .join('\n');

  return `${header}\n${body}`;
}

function truncateForMessage(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 3)}...` : value;
}

function getActiveSqlInput(editor: TextEditor, executeOnSelection: boolean): ActiveSqlInput | undefined {
  const { document, selection } = editor;
  const selectedText = document.getText(selection);

  if (executeOnSelection && selectedText.trim().length > 0) {
    return {
      sql: selectedText,
      selectionUsed: true,
      baseOffset: document.offsetAt(selection.start),
    };
  }

  const fullText = document.getText();
  if (fullText.trim().length === 0) {
    return undefined;
  }

  return {
    sql: fullText,
    selectionUsed: false,
    baseOffset: 0,
  };
}

function statementLabel(statementIndex: number, totalStatements: number): string {
  return totalStatements === 1 ? 'statement 1/1' : `statement ${statementIndex + 1}/${totalStatements}`;
}

function offsetAtLineAndColumn(text: string, location: QueryLocation): number {
  if (location.line === 1 && location.column === 1) {
    return 0;
  }

  let line = 1;
  let column = 1;

  for (let index = 0; index < text.length; index += 1) {
    if (line === location.line && column === location.column) {
      return index;
    }

    const character = text[index];
    if (character === '\n') {
      line += 1;
      column = 1;
      continue;
    }

    if (character !== '\r') {
      column += 1;
    }
  }

  return text.length;
}

function extractLocationFromMessage(message: string): QueryLocation | undefined {
  const patterns = [
    /line\s+(\d+)\s*:\s*(\d+)\s*:/i,
    /line\s+(\d+)\s*,\s*column\s+(\d+)/i,
    /line\s*:\s*(\d+)\s*,\s*column\s*:\s*(\d+)/i,
  ];

  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (!match) {
      continue;
    }

    return {
      line: Number(match[1]),
      column: Number(match[2]),
    };
  }

  return undefined;
}

function extractLocation(error: unknown): QueryLocation | undefined {
  if (error && typeof error === 'object') {
    const candidate = error as {
      readonly queryLocation?: QueryLocation;
      readonly errorLocation?: { readonly lineNumber?: number; readonly columnNumber?: number };
    };

    if (candidate.queryLocation) {
      return candidate.queryLocation;
    }

    if (
      candidate.errorLocation?.lineNumber !== undefined &&
      candidate.errorLocation?.columnNumber !== undefined
    ) {
      return {
        line: candidate.errorLocation.lineNumber,
        column: candidate.errorLocation.columnNumber,
      };
    }
  }

  if (error instanceof Error) {
    return extractLocationFromMessage(error.message);
  }

  if (typeof error === 'string') {
    return extractLocationFromMessage(error);
  }

  return undefined;
}

function toDiagnosticRange(
  document: TextDocument,
  baseOffset: number,
  sql: string,
  location: QueryLocation | undefined,
  fallbackRange: Range,
): Range {
  if (!location) {
    return fallbackRange;
  }

  const absoluteOffset = baseOffset + offsetAtLineAndColumn(sql, location);
  const start = document.positionAt(absoluteOffset);
  const line = document.lineAt(start.line);
  const endCharacter = Math.min(start.character + 1, line.text.length);

  return new Range(start, new Position(start.line, endCharacter));
}

function toStatementRange(document: TextDocument, baseOffset: number, statement: SqlSplitStatement): Range {
  return new Range(
    document.positionAt(baseOffset + statement.startOffset),
    document.positionAt(baseOffset + statement.endOffset),
  );
}

function toStatementStartRange(range: Range): Range {
  return new Range(range.start, range.start);
}

function toQueryHistoryStatement(result: QueryExecutionStatementResult): QueryHistoryStatementEntry {
  return {
    statementIndex: result.statementIndex,
    statementType: result.statementType,
    rowCount: result.rowCount,
    pageCount: result.pageCount,
    executionTimeMs: result.executionTimeMs,
    queryId: result.queryId,
  };
}

export class QueryExecutionManager extends Disposable {
  private readonly diagnostics: DiagnosticCollection;
  private readonly history: QueryHistoryStore;
  private readonly onDidChangeExecutionStateEmitter = new EventEmitter<QueryExecutionState>();
  private readonly onDidChangeAnnotationsEmitter = new EventEmitter<void>();
  private readonly activeExecutions = new Map<string, ActiveExecutionDescriptor>();
  private readonly executionAnnotations = new Map<string, readonly QueryExecutionAnnotation[]>();

  readonly onDidChangeExecutionState: Event<QueryExecutionState> = this.onDidChangeExecutionStateEmitter.event;
  readonly onDidChangeAnnotations: Event<void> = this.onDidChangeAnnotationsEmitter.event;

  constructor(
    private readonly driverManager: DriverManager,
    historyState: Memento,
    private readonly resultViewManager: ResultViewManager,
  ) {
    const diagnostics = languages.createDiagnosticCollection('dbeagle.query');
    super(() => {
      diagnostics.dispose();
    });
    this.diagnostics = diagnostics;
    this.history = new QueryHistoryStore(historyState);
  }

  getExecutionState(): QueryExecutionState {
    const connectionNames: string[] = [];
    const seenConnectionNames = new Set<string>();
    let activeStatementCount = 0;

    for (const execution of this.activeExecutions.values()) {
      activeStatementCount += execution.statementCount;

      if (!seenConnectionNames.has(execution.connectionName)) {
        seenConnectionNames.add(execution.connectionName);
        connectionNames.push(execution.connectionName);
      }
    }

    return {
      activeExecutionCount: this.activeExecutions.size,
      activeStatementCount,
      connectionNames,
    };
  }

  getExecutionAnnotations(document: TextDocument): readonly QueryExecutionAnnotation[] {
    return this.executionAnnotations.get(document.uri.toString()) ?? [];
  }

  async executeEditorQuery(
    editor: TextEditor,
    connection: StoredConnectionConfig,
    configuration: DBeagleConfiguration,
  ): Promise<QueryExecutionResult> {
    const input = getActiveSqlInput(editor, configuration.executeOnSelection);
    if (!input) {
      return {
        outcome: 'failed',
        message: 'There is no SQL to run in the active editor.',
      };
    }

    this.clearDiagnostics(editor.document.uri);
    this.clearExecutionAnnotations(editor.document.uri);

    const startedAt = new Date().toISOString();
    const parser = getSqlParserBinding();
    let statements: QueryExecutionStatementPlan[];

    try {
      const splitStatements = parser.splitStatements(input.sql);
      const parsedSql = parser.parseSql(input.sql, 'trino');
      statements = splitStatements.map((statement) => ({
        fragment: statement,
        statementType: parsedSql.statements[statement.index]?.statementType ?? 'query',
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The SQL could not be parsed.';
      this.setDiagnostic(
        editor.document,
        toDiagnosticRange(
          editor.document,
          input.baseOffset,
          input.sql,
          extractLocation(error),
          new Range(editor.document.positionAt(input.baseOffset), editor.document.positionAt(input.baseOffset + input.sql.length)),
        ),
        message,
      );
      await this.history.record({
        id: randomUUID(),
        connectionId: connection.id,
        connectionName: connection.name,
        documentUri: editor.document.uri.toString(),
        selectionUsed: input.selectionUsed,
        statementCount: 0,
        statementTypes: [],
        sourceLength: input.sql.length,
        outcome: 'failed',
        startedAt,
        completedAt: new Date().toISOString(),
        totalRowCount: 0,
        errorMessage: message,
        statements: [],
      });
      return {
        outcome: 'failed',
        message: `Query validation failed. ${message}`,
      };
    }

    if (statements.length === 0) {
      return {
        outcome: 'failed',
        message: 'There is no SQL to run in the active editor.',
      };
    }

    if (configuration.blockMutations) {
      const readOnlyCheck = parser.checkReadOnly(input.sql, 'trino');
      const blockedStatement = readOnlyCheck.statements.find((statement) => !statement.readOnly);
      if (blockedStatement) {
        const blockedFragment = statements[blockedStatement.index]?.fragment;
        const message =
          blockedStatement.reason ?? 'Mutating SQL is blocked while DBeagle is read-only.';

        this.setDiagnostic(
          editor.document,
          blockedFragment
            ? toStatementRange(editor.document, input.baseOffset, blockedFragment)
            : new Range(
                editor.document.positionAt(input.baseOffset),
                editor.document.positionAt(input.baseOffset + input.sql.length),
              ),
          message,
        );

        await this.history.record({
          id: randomUUID(),
          connectionId: connection.id,
          connectionName: connection.name,
          documentUri: editor.document.uri.toString(),
          selectionUsed: input.selectionUsed,
          statementCount: statements.length,
          statementTypes: statements.map((statement) => statement.statementType),
          sourceLength: input.sql.length,
          outcome: 'failed',
          startedAt,
          completedAt: new Date().toISOString(),
          totalRowCount: 0,
          errorMessage: message,
          statements: [],
        });

        return {
          outcome: 'failed',
          message,
        };
      }
    }

    const driver = this.driverManager.getDriver(connection);
    if (!driver) {
      return {
        outcome: 'failed',
        message: `No runtime driver is registered for ${this.driverManager.getDriverDisplayName(connection.driver)}.`,
      };
    }

    const abortController = new AbortController();
    const executionId = this.startExecution(connection.name, statements.length);
    const statementResults: QueryExecutionStatementResult[] = [];

    try {
      try {
        await window.withProgress(
          {
            location: ProgressLocation.Notification,
            title:
              statements.length === 1
                ? `Running query on ${connection.name}`
                : `Running ${statements.length} statements on ${connection.name}`,
            cancellable: driver.features.supportsCancellation,
          },
          async (progress, token) => {
            token.onCancellationRequested(() => {
              abortController.abort();
            });

            for (const statement of statements) {
              const resultSession = this.resultViewManager.createSession({
                editor,
                connectionName: connection.name,
                sql: statement.fragment.text,
                pageSize: configuration.resultGridPageSize,
                statementIndex: statement.fragment.index,
                totalStatements: statements.length,
                statementType: statement.statementType,
                selectionUsed: input.selectionUsed,
                cancel: () => {
                  abortController.abort();
                },
              });
              let rowCount = 0;
              let pageCount = 0;
              let executionTimeMs: number | undefined;
              let queryId: string | undefined;
              let preview = 'No rows returned.';

              try {
                progress.report({
                  message: `Preparing ${statementLabel(statement.fragment.index, statements.length)}`,
                });

                const request = this.driverManager.createStreamQueryRequest(statement.fragment.text, {
                  pageSize: configuration.resultGridPageSize,
                  timeoutSeconds: connection.timeoutSeconds ?? configuration.queryTimeoutSeconds,
                  abortSignal: abortController.signal,
                });

                for await (const page of this.driverManager.stream(connection, request)) {
                  resultSession.appendPage(page);
                  rowCount += page.rows.length;
                  pageCount += 1;
                  queryId = page.queryId ?? queryId;
                  executionTimeMs = page.stats?.executionTimeMs ?? executionTimeMs;

                  if (pageCount === 1) {
                    preview = formatPreview(page.rows, page.columns);
                  }

                  progress.report({
                    message:
                      `${statementLabel(statement.fragment.index, statements.length)}: ` +
                      `${rowCount} rows streamed across ${pageCount} page${pageCount === 1 ? '' : 's'}`,
                  });
                }
                resultSession.complete({
                  executionTimeMs,
                  queryId,
                });
              } catch (error) {
                if (abortController.signal.aborted) {
                  resultSession.cancel('Query cancelled.');
                } else {
                  const message = error instanceof Error ? error.message : 'The query execution failed.';
                  resultSession.fail(message);
                }
                throw error;
              }

              statementResults.push({
                statementIndex: statement.fragment.index,
                statementType: statement.statementType,
                rowCount,
                pageCount,
                executionTimeMs,
                queryId,
                preview,
                range: toStatementRange(editor.document, input.baseOffset, statement.fragment),
              });
            }
          },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The query execution failed.';
        const lastStatement = statements[statementResults.length] ?? statements[statements.length - 1];
        const fallbackRange = lastStatement
          ? toStatementRange(editor.document, input.baseOffset, lastStatement.fragment)
          : new Range(
              editor.document.positionAt(input.baseOffset),
              editor.document.positionAt(input.baseOffset + input.sql.length),
            );

        if (!(abortController.signal.aborted || message.toLowerCase().includes('cancelled'))) {
          this.setDiagnostic(
            editor.document,
            toDiagnosticRange(
              editor.document,
              input.baseOffset + (lastStatement?.fragment.startOffset ?? 0),
              lastStatement?.fragment.text ?? input.sql,
              extractLocation(error),
              fallbackRange,
            ),
            message,
          );
        }
        this.setExecutionAnnotations(
          editor.document.uri,
          lastStatement
            ? [
                this.createAnnotation(
                  abortController.signal.aborted || message.toLowerCase().includes('cancelled')
                    ? 'cancelled'
                    : 'failed',
                  toStatementStartRange(toStatementRange(editor.document, input.baseOffset, lastStatement.fragment)),
                  abortController.signal.aborted || message.toLowerCase().includes('cancelled')
                    ? 'Cancelled'
                    : '✕ Failed',
                  abortController.signal.aborted || message.toLowerCase().includes('cancelled')
                    ? `Cancelled on ${connection.name}.`
                    : `Failed on ${connection.name}. ${message}`,
                ),
              ]
            : [],
        );
        await this.history.record({
          id: randomUUID(),
          connectionId: connection.id,
          connectionName: connection.name,
          documentUri: editor.document.uri.toString(),
          selectionUsed: input.selectionUsed,
          statementCount: statements.length,
          statementTypes: statements.map((statement) => statement.statementType),
          sourceLength: input.sql.length,
          outcome: abortController.signal.aborted || message.toLowerCase().includes('cancelled') ? 'cancelled' : 'failed',
          startedAt,
          completedAt: new Date().toISOString(),
          totalRowCount: statementResults.reduce((total, statement) => total + statement.rowCount, 0),
          totalExecutionTimeMs: statementResults.at(-1)?.executionTimeMs,
          errorMessage: message,
          statements: statementResults.map(toQueryHistoryStatement),
        });

        if (abortController.signal.aborted || message.toLowerCase().includes('cancelled')) {
          return {
            outcome: 'cancelled',
            message: `Cancelled the query for ${connection.name}.`,
          };
        }

        return {
          outcome: 'failed',
          message: `Query failed for ${connection.name}. ${message}`,
        };
      }

      this.clearDiagnostics(editor.document.uri);

      const totalRowCount = statementResults.reduce((total, statement) => total + statement.rowCount, 0);
      const executionTimeMs = statementResults.at(-1)?.executionTimeMs;
      const lastStatement = statementResults.at(-1);
      const preview = truncateForMessage(lastStatement?.preview ?? 'No rows returned.', 400);
      const statementCountLabel =
        statementResults.length === 1
          ? 'Query complete.'
          : `Completed ${statementResults.length} statements.`;

      this.setExecutionAnnotations(
        editor.document.uri,
        statementResults
          .filter((result): result is QueryExecutionStatementResult & { readonly range: Range } => result.range !== undefined)
          .map((result) =>
            this.createAnnotation(
              'success',
              toStatementStartRange(result.range),
              `✓ ${formatDuration(result.executionTimeMs)}`,
              [
                connection.name,
                result.queryId ? `Query ${result.queryId}` : undefined,
                `${result.rowCount} row${result.rowCount === 1 ? '' : 's'}`,
                formatDuration(result.executionTimeMs),
              ]
                .filter((value): value is string => value !== undefined)
                .join(' • '),
            ),
          ),
      );

      await this.history.record({
        id: randomUUID(),
        connectionId: connection.id,
        connectionName: connection.name,
        documentUri: editor.document.uri.toString(),
        selectionUsed: input.selectionUsed,
        statementCount: statements.length,
        statementTypes: statements.map((statement) => statement.statementType),
        sourceLength: input.sql.length,
        outcome: 'success',
        startedAt,
        completedAt: new Date().toISOString(),
        totalRowCount,
        totalExecutionTimeMs: executionTimeMs,
        statements: statementResults.map(toQueryHistoryStatement),
      });

      return {
        outcome: 'success',
        message:
          `${statementCountLabel} Streamed ${totalRowCount} row${totalRowCount === 1 ? '' : 's'} in ` +
          `${formatDuration(executionTimeMs)}.\n\n${preview}`,
      };
    } finally {
      this.finishExecution(executionId);
    }
  }

  private clearDiagnostics(uri: Uri): void {
    this.diagnostics.delete(uri);
  }

  private clearExecutionAnnotations(uri: Uri): void {
    if (!this.executionAnnotations.delete(uri.toString())) {
      return;
    }

    this.onDidChangeAnnotationsEmitter.fire();
  }

  private setExecutionAnnotations(uri: Uri, annotations: readonly QueryExecutionAnnotation[]): void {
    const key = uri.toString();
    if (annotations.length === 0) {
      this.executionAnnotations.delete(key);
    } else {
      this.executionAnnotations.set(key, annotations);
    }

    this.onDidChangeAnnotationsEmitter.fire();
  }

  private createAnnotation(
    kind: QueryExecutionAnnotation['kind'],
    range: Range,
    title: string,
    tooltip: string,
  ): QueryExecutionAnnotation {
    return {
      kind,
      range,
      title,
      tooltip,
    };
  }

  private setDiagnostic(document: TextDocument, range: Range, message: string): void {
    this.diagnostics.set(document.uri, [
      new Diagnostic(range, message, DiagnosticSeverity.Error),
    ]);
  }

  private startExecution(connectionName: string, statementCount: number): string {
    const executionId = randomUUID();
    this.activeExecutions.set(executionId, {
      connectionName,
      statementCount,
    });
    this.onDidChangeExecutionStateEmitter.fire(this.getExecutionState());
    return executionId;
  }

  private finishExecution(executionId: string): void {
    if (!this.activeExecutions.delete(executionId)) {
      return;
    }

    this.onDidChangeExecutionStateEmitter.fire(this.getExecutionState());
  }

  override dispose(): void {
    this.onDidChangeAnnotationsEmitter.dispose();
    this.onDidChangeExecutionStateEmitter.dispose();
    super.dispose();
  }
}
