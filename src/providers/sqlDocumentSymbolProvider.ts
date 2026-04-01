import {
  CancellationToken,
  DocumentSymbol,
  DocumentSymbolProvider,
  ProviderResult,
  Range,
  SymbolKind,
  TextDocument,
} from 'vscode';

import { getSqlParserBinding } from '../sql/sqlParser';
import type { SqlOutlineNode } from '../sql/types';

export class SqlDocumentSymbolProvider implements DocumentSymbolProvider {
  provideDocumentSymbols(
    document: TextDocument,
    token: CancellationToken,
  ): ProviderResult<DocumentSymbol[]> {
    if (token.isCancellationRequested) {
      return null;
    }

    const sql = document.getText();
    const parserBinding = getSqlParserBinding();
    const dialect = this.getDialect(document.languageId);

    try {
      const outline = parserBinding.buildQueryOutline(sql, dialect);
      const symbols: DocumentSymbol[] = [];

      for (const statement of outline.statements) {
        const stmtRange = new Range(
          document.positionAt(statement.range.start),
          document.positionAt(statement.range.end),
        );
        
        const stmtSymbol = new DocumentSymbol(statement.statementType, '', SymbolKind.Namespace, stmtRange, stmtRange);

        for (const child of statement.children) {
          const childSymbol = this.createSymbol(document, child, stmtRange);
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
    _parentRange: Range,
  ): DocumentSymbol | null {
    if (node.kind === 'cte') {
      const range = new Range(
        document.positionAt(node.range.start),
        document.positionAt(node.range.end),
      );
      const symbol = new DocumentSymbol(node.name || 'CTE', '', SymbolKind.Module, range, range);

      if (node.children) {
        for (const child of node.children) {
          const childSymbol = this.createSymbol(document, child, range);
          if (childSymbol) {
            symbol.children.push(childSymbol);
          }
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

  private getDialect(languageId: string): 'ansi' | 'trino' {
    switch (languageId) {
      case 'trino':
        return 'trino';
      default:
        return 'ansi';
    }
  }
}
