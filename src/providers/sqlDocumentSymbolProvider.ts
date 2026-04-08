import {
  CancellationToken,
  DocumentSymbol,
  DocumentSymbolProvider,
  ProviderResult,
  Range,
  SymbolKind,
  TextDocument,
} from 'vscode';

import type { ConnectionManager } from '../managers/connectionManager';
import { resolveSqlDialectForEditorContext } from '../sql/dialectResolver';
import { getSqlParserBinding } from '../sql/sqlParser';
import type { SqlOutlineNode } from '../sql/types';

export class SqlDocumentSymbolProvider implements DocumentSymbolProvider {
  constructor(private readonly connectionManager: ConnectionManager) {}

  provideDocumentSymbols(
    document: TextDocument,
    token: CancellationToken,
  ): ProviderResult<DocumentSymbol[]> {
    if (token.isCancellationRequested) {
      return null;
    }

    const sql = document.getText();
    const parserBinding = getSqlParserBinding();
    const dialect = resolveSqlDialectForEditorContext({
      languageId: document.languageId,
      activeConnectionDriverId: this.connectionManager.getActiveConnection()?.driver,
    });

    try {
      const outline = parserBinding.buildQueryOutline(sql, dialect);
      const symbols: DocumentSymbol[] = [];

      for (const statement of outline.statements) {
        if (token.isCancellationRequested) {
          return null;
        }

        const stmtRange = new Range(
          document.positionAt(statement.range.start),
          document.positionAt(statement.range.end),
        );
        
        const stmtSymbol = new DocumentSymbol(statement.statementType, '', SymbolKind.Namespace, stmtRange, stmtRange);

        for (const child of statement.children) {
          if (token.isCancellationRequested) {
            return null;
          }

          const childSymbol = this.createSymbol(document, child, token);
          if (childSymbol) {
            stmtSymbol.children.push(childSymbol);
          }
        }

        symbols.push(stmtSymbol);
      }

      return symbols;
    } catch {
      return null;
    }
  }

  private createSymbol(
    document: TextDocument,
    node: SqlOutlineNode,
    token: CancellationToken,
  ): DocumentSymbol | null {
    if (token.isCancellationRequested) {
      return null;
    }

    if (node.kind === 'cte') {
      const range = new Range(
        document.positionAt(node.range.start),
        document.positionAt(node.range.end),
      );
      const symbol = new DocumentSymbol(node.name, '', SymbolKind.Module, range, range);

      for (const child of node.children) {
        if (token.isCancellationRequested) {
          return null;
        }

        const childSymbol = this.createSymbol(document, child, token);
        if (childSymbol) {
          symbol.children.push(childSymbol);
        }
      }

      return symbol;
    }

    if (node.kind === 'table') {
      const range = new Range(
        document.positionAt(node.range.start),
        document.positionAt(node.range.end),
      );
      return new DocumentSymbol(node.name, '', SymbolKind.Struct, range, range);
    }

    return null;
  }
}
