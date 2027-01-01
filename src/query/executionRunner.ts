import type { TextEditor } from 'vscode';

import type { DBeagleConfiguration } from '../config';
import type { DriverManager } from '../managers/driverManager';
import type { ResultViewManager } from '../results/resultViewManager';
import type { StoredConnectionConfig } from '../types/connections';
import { getConnectionTimeoutSeconds } from '../types/connections';
import { getErrorMessage } from './errorMessages';
import { statementLabel } from './text';
import type { QueryExecutionStatementPlan, QueryExecutionStatementResult } from './types';

export function buildRowLimitMessage(rowLimit: number): string {
  return `Result truncated at ${rowLimit} rows to respect the configured DBeagle limit.`;
}

export function isCancelledExecution(aborted: boolean, message: string): boolean {
  const normalizedMessage = message.toLowerCase();
  return (
    aborted ||
    normalizedMessage.includes('cancelled') ||
    normalizedMessage.includes('canceled') ||
    normalizedMessage.includes('aborted')
  );
}

export async function runStatementExecution(options: {
  readonly editor: TextEditor;
  readonly connection: StoredConnectionConfig;
  readonly configuration: DBeagleConfiguration;
  readonly driverManager: DriverManager;
  readonly resultViewManager: ResultViewManager;
  readonly statements: readonly QueryExecutionStatementPlan[];
  readonly selectionUsed: boolean;
  readonly baseOffset: number;
  readonly progress: {
    report(value: { readonly message?: string }): void;
  };
  readonly abortController: AbortController;
}): Promise<readonly QueryExecutionStatementResult[]> {
  const statementResults: QueryExecutionStatementResult[] = [];
  const maxRows = Math.max(1, options.configuration.resultGridMaxRows);

  for (const statement of options.statements) {
    if (options.abortController.signal.aborted) {
      throw new Error('The query execution was cancelled.');
    }

    const statementAbortController = new AbortController();
    const resultSession = options.resultViewManager.createSession({
      editor: options.editor,
      connectionName: options.connection.name,
      sql: statement.fragment.text,
      templateSql: statement.templateFragment?.text,
      pageSize: options.configuration.resultGridPageSize,
      statementIndex: statement.fragment.index,
      totalStatements: options.statements.length,
      statementType: statement.statementType,
      selectionUsed: options.selectionUsed,
      cancel: () => {
        options.abortController.abort();
        statementAbortController.abort();
      },
    });
    let rowCount = 0;
    let pageCount = 0;
    let executionTimeMs: number | undefined;
    let queryId: string | undefined;
    let truncatedByRowLimit = false;
    const completeSession = () => {
      resultSession.complete({
        executionTimeMs,
        queryId,
        truncated: truncatedByRowLimit,
        statusMessage: truncatedByRowLimit ? buildRowLimitMessage(rowCount) : undefined,
      });
    };

    try {
      options.progress.report({
        message: `Preparing ${statementLabel(statement.fragment.index, options.statements.length)}`,
      });

      const request = options.driverManager.createStreamQueryRequest(statement.fragment.text, {
        pageSize: options.configuration.resultGridPageSize,
        timeoutSeconds: getConnectionTimeoutSeconds(options.connection) ?? options.configuration.queryTimeoutSeconds,
        abortSignal: statementAbortController.signal,
      });

      for await (const page of options.driverManager.stream(options.connection, request)) {
        const remainingRows = maxRows - rowCount;
        const acceptedRows =
          remainingRows >= page.rows.length ? page.rows : page.rows.slice(0, Math.max(remainingRows, 0));
        const pageRowsWereTruncated = acceptedRows.length !== page.rows.length;
        const storedPage = acceptedRows.length === page.rows.length ? page : { ...page, rows: acceptedRows };

        if (storedPage.rows.length > 0) {
          resultSession.appendPage(storedPage);
          rowCount += storedPage.rows.length;
          pageCount += 1;
        }
        queryId = page.queryId ?? queryId;
        executionTimeMs = page.stats?.executionTimeMs ?? executionTimeMs;

        options.progress.report({
          message:
            `${statementLabel(statement.fragment.index, options.statements.length)}: ` +
            `${rowCount} rows streamed across ${pageCount} page${pageCount === 1 ? '' : 's'}`,
        });

        const hitRowLimit = rowCount >= maxRows;
        if (page.truncated || (hitRowLimit && (pageRowsWereTruncated || !page.isLast))) {
          truncatedByRowLimit = true;
          statementAbortController.abort();
          if (queryId) {
            await options.driverManager.cancel(options.connection, queryId);
          }

          options.progress.report({
            message: `${statementLabel(statement.fragment.index, options.statements.length)}: ${buildRowLimitMessage(rowCount)}`,
          });
          break;
        }
      }

      completeSession();
    } catch (error) {
      const message = getErrorMessage(error, 'The query execution failed.');

      if (truncatedByRowLimit && isCancelledExecution(statementAbortController.signal.aborted, message)) {
        completeSession();
      } else if (options.abortController.signal.aborted) {
        resultSession.cancel('Query cancelled.');
      } else {
        resultSession.fail(message);
        throw error;
      }
    }

    statementResults.push({
      statementIndex: statement.fragment.index,
      statementType: statement.statementType,
      rowCount,
      pageCount,
      executionTimeMs,
      queryId,
      range: statement.range,
    });
  }

  return statementResults;
}
