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
  ProgressLocation,
  Range,
  TextDocument,
  TextEditor,
  Uri,
  window,
} from 'vscode';

import type { DBeagleConfiguration } from '../config';
import { getDriverSqlDialect } from '../drivers/descriptors';
import type { StoredConnectionConfig } from '../types/connections';
import type { DriverManager } from '../managers/driverManager';
import type { ResultViewManager } from '../results/resultViewManager';
import { getSqlParserBinding } from '../sql/sqlParser';
import { QueryHistoryStore } from './historyStore';
import { getErrorMessage } from './errorMessages';
import type { QueryParametersManager } from './queryParametersManager';
import {
  extractLocation,
  toDiagnosticRange,
  toQueryHistoryStatement,
  toStatementRange,
  toStatementStartRange,
} from './diagnostics';
import { isCancelledExecution, runStatementExecution } from './executionRunner';
import { formatDuration } from './text';
import type {
  ActiveExecutionDescriptor,
  QueryExecutionAnnotation,
  QueryExecutionResult,
  QueryExecutionState,
  QueryExecutionStatementPlan,
  QueryExecutionStatementResult,
} from './types';
export type {
  QueryExecutionAnnotation,
  QueryExecutionResult,
  QueryExecutionState,
} from './types';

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
    private readonly queryParametersManager: QueryParametersManager,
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
    const parameterResolution = await this.queryParametersManager.resolveExecutableInput(editor, configuration);
    if (parameterResolution.kind === 'noSql') {
      return {
        outcome: 'failed',
        message: parameterResolution.message,
      };
    }

    if (parameterResolution.kind === 'blocked') {
      return {
        outcome: 'failed',
        message: parameterResolution.message,
      };
    }

    const input = parameterResolution.input;

    this.clearDiagnostics(editor.document.uri);
    this.clearExecutionAnnotations(editor.document.uri);

    const startedAt = new Date().toISOString();
    const parser = getSqlParserBinding();
    const dialect = getDriverSqlDialect(connection.driver);
    const inputRange = this.toInputRange(editor.document, input);
    let statements: QueryExecutionStatementPlan[];

    try {
      const splitStatements = parser.splitStatements(input.sql);
      const parsedSql = parser.parseSql(input.sql, dialect);
      const templateStatements = input.hasParameters ? parser.splitStatements(input.templateSql) : splitStatements;
      const canUseStatementRanges = templateStatements.length === splitStatements.length;

      statements = splitStatements.map((statement) => ({
        fragment: statement,
        templateFragment: canUseStatementRanges ? templateStatements[statement.index] : undefined,
        statementType: parsedSql.statements[statement.index]?.statementType ?? 'query',
        range:
          canUseStatementRanges && templateStatements[statement.index]
            ? toStatementRange(editor.document, input.baseOffset, templateStatements[statement.index])
            : inputRange,
      }));
    } catch (error) {
      const message = getErrorMessage(error, 'The SQL could not be parsed.');
      this.setDiagnostic(
        editor.document,
        input.hasParameters
          ? inputRange
          : toDiagnosticRange(
              editor.document,
              input.baseOffset,
              input.sql,
              extractLocation(error),
              inputRange,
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
        sourceLength: input.templateSql.length,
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
      const readOnlyCheck = parser.checkReadOnly(input.sql, dialect);
      const blockedStatement = readOnlyCheck.statements.find((statement) => !statement.readOnly);
      if (blockedStatement) {
        const blockedPlan = statements[blockedStatement.index];
        const message =
          blockedStatement.reason ?? 'Mutating SQL is blocked while DBeagle is read-only.';

        this.setDiagnostic(
          editor.document,
          blockedPlan?.range ?? inputRange,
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
          sourceLength: input.templateSql.length,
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
    let statementResults: readonly QueryExecutionStatementResult[] = [];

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

            statementResults = await runStatementExecution({
              editor,
              connection,
              configuration,
              driverManager: this.driverManager,
              resultViewManager: this.resultViewManager,
              statements,
              selectionUsed: input.selectionUsed,
              baseOffset: input.baseOffset,
              progress,
              abortController,
            });
          },
        );
    } catch (error) {
      const message = getErrorMessage(error, 'The query execution failed.');
        const lastStatement = statements[statementResults.length] ?? statements[statements.length - 1];
        const fallbackRange = lastStatement?.range ?? inputRange;

        if (!(abortController.signal.aborted || message.toLowerCase().includes('cancelled'))) {
          this.setDiagnostic(
            editor.document,
            input.hasParameters
              ? fallbackRange
              : toDiagnosticRange(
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
                  isCancelledExecution(abortController.signal.aborted, message) ? 'cancelled' : 'failed',
                  toStatementStartRange(lastStatement.range),
                  isCancelledExecution(abortController.signal.aborted, message) ? 'Cancelled' : '✕ Failed',
                  isCancelledExecution(abortController.signal.aborted, message)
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
          sourceLength: input.templateSql.length,
          outcome: isCancelledExecution(abortController.signal.aborted, message) ? 'cancelled' : 'failed',
          startedAt,
          completedAt: new Date().toISOString(),
          totalRowCount: statementResults.reduce((total, statement) => total + statement.rowCount, 0),
          totalExecutionTimeMs: statementResults.at(-1)?.executionTimeMs,
          errorMessage: message,
          statements: statementResults.map(toQueryHistoryStatement),
        });

        if (isCancelledExecution(abortController.signal.aborted, message)) {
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
        sourceLength: input.templateSql.length,
        outcome: 'success',
        startedAt,
        completedAt: new Date().toISOString(),
        totalRowCount,
        totalExecutionTimeMs: executionTimeMs,
        statements: statementResults.map(toQueryHistoryStatement),
      });

      return {
        outcome: 'success',
        message: `Query complete. Streamed ${totalRowCount} row${totalRowCount === 1 ? '' : 's'} in ${formatDuration(executionTimeMs)}.`,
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

  private toInputRange(document: TextDocument, input: { readonly baseOffset: number; readonly templateSql: string }): Range {
    return new Range(
      document.positionAt(input.baseOffset),
      document.positionAt(input.baseOffset + input.templateSql.length),
    );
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
