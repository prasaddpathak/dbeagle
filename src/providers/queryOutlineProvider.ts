import {
  Disposable,
  DocumentSelector,
  Event,
  EventEmitter,
  Range,
  Selection,
  TextDocument,
  TextDocumentChangeEvent,
  ThemeIcon,
  TreeDataProvider,
  TreeItem,
  TreeItemCollapsibleState,
  window,
  workspace,
} from 'vscode';

import { getSupportedSqlLanguageIds } from '../drivers/descriptors';
import type { ConnectionManager } from '../managers/connectionManager';
import { resolveSqlDialectForEditorContext } from '../sql/dialectResolver';
import { getSqlParserBinding } from '../sql/sqlParser';
import type { SqlOffsetRange, SqlOutlineNode } from '../sql/types';
import {
  createCteItem,
  createStatementItem,
  createTableRefItem,
  type QueryOutlineItemState,
} from './queryOutlineItems';

export type { QueryOutlineItemState };

interface QueryOutlineTreeData {
  readonly roots: readonly QueryOutlineItemState[];
  readonly itemById: ReadonlyMap<string, QueryOutlineItemState>;
  readonly childrenByParentId: ReadonlyMap<string, readonly QueryOutlineItemState[]>;
}

const SQL_DOCUMENT_SELECTOR: DocumentSelector = getSupportedSqlLanguageIds().map((language) => ({ language }));

export class QueryOutlineProvider implements TreeDataProvider<QueryOutlineItemState>, Disposable {
  private readonly onDidChangeTreeDataEmitter = new EventEmitter<QueryOutlineItemState | undefined | void>();
  private readonly documentChangeListener: Disposable;
  private readonly activeEditorChangeListener: Disposable;
  private readonly connectionChangeListener: Disposable;
  private currentDocumentUri: string | undefined;

  readonly onDidChangeTreeData: Event<QueryOutlineItemState | undefined | void> =
    this.onDidChangeTreeDataEmitter.event;

  constructor(private readonly connectionManager: ConnectionManager) {
    this.documentChangeListener = workspace.onDidChangeTextDocument(this.handleDocumentChange.bind(this));
    this.activeEditorChangeListener = window.onDidChangeActiveTextEditor(this.handleActiveEditorChange.bind(this));
    this.connectionChangeListener = connectionManager.onDidChangeConnections(() => {
      this.onDidChangeTreeDataEmitter.fire();
    });
    
    const activeEditor = window.activeTextEditor;
    if (activeEditor && this.isSqlDocument(activeEditor.document)) {
      this.currentDocumentUri = activeEditor.document.uri.toString();
    }
  }

  dispose(): void {
    this.documentChangeListener.dispose();
    this.activeEditorChangeListener.dispose();
    this.connectionChangeListener.dispose();
    this.onDidChangeTreeDataEmitter.dispose();
  }

  getTreeItem(element: QueryOutlineItemState): TreeItem {
    return {
      id: element.id,
      label: element.label,
      description: element.description,
      tooltip: element.tooltip,
      collapsibleState: element.collapsibleState,
      contextValue: element.contextValue,
      iconPath: element.icon,
      command: element.command,
    };
  }

  async getChildren(element?: QueryOutlineItemState): Promise<QueryOutlineItemState[]> {
    const tree = this.getCurrentTree();

    if (element === undefined) {
      return [...tree.roots];
    }

    return [...(tree.childrenByParentId.get(element.id) ?? [])];
  }

  getParent(element: QueryOutlineItemState): QueryOutlineItemState | undefined {
    if (!element.parentId) {
      return undefined;
    }

    return this.getCurrentTree().itemById.get(element.parentId);
  }

  private getCurrentTree(): QueryOutlineTreeData {
    const activeEditor = window.activeTextEditor;
    if (!activeEditor || !this.isSqlDocument(activeEditor.document)) {
      return createStaticTree(getPlaceholderItems());
    }

    return this.buildOutlineTree(activeEditor.document);
  }

  private buildOutlineTree(document: TextDocument): QueryOutlineTreeData {
    const sql = document.getText();
    const parserBinding = getSqlParserBinding();
    const dialect = resolveSqlDialectForEditorContext({
      languageId: document.languageId,
      activeConnectionDriverId: this.connectionManager.getActiveConnection()?.driver,
    });

    try {
      const outline = parserBinding.buildQueryOutline(sql, dialect);
      if (outline.statements.length === 0) {
        return createStaticTree(getMessageItems());
      }

      const itemById = new Map<string, QueryOutlineItemState>();
      const childrenByParentId = new Map<string, readonly QueryOutlineItemState[]>();
      const roots = outline.statements.map((stmt, index) => {
        const startLine = document.positionAt(stmt.range.start).line + 1;
        const endLine = document.positionAt(Math.max(stmt.range.end - 1, stmt.range.start)).line + 1;
        const item = createStatementItem(
          index,
          stmt.statementType,
          stmt.range,
          formatLineDescription(startLine, endLine),
          `${stmt.statementType} statement on ${formatLineDescription(startLine, endLine).toLowerCase()}`,
        );
        itemById.set(item.id, item);
        return item;
      });

      outline.statements.forEach((statement, index) => {
        const children = statement.children.map((child, childIndex) =>
          this.createOutlineNodeItem(roots[index].id, childIndex, child, itemById, childrenByParentId),
        );

        if (children.length > 0) {
          childrenByParentId.set(roots[index].id, children);
        }
      });

      return {
        roots,
        itemById,
        childrenByParentId,
      };
    } catch {
      return createStaticTree(getMessageItems());
    }
  }

  private createOutlineNodeItem(
    parentId: string,
    index: number,
    node: SqlOutlineNode,
    itemById: Map<string, QueryOutlineItemState>,
    childrenByParentId: Map<string, readonly QueryOutlineItemState[]>,
  ): QueryOutlineItemState {
    if (node.kind === 'cte') {
      const item = createCteItem(
        parentId,
        index,
        node.name,
        node.range,
        countDescendants(node.children),
      );
      itemById.set(item.id, item);

      const children = node.children.map((child, childIndex) =>
        this.createOutlineNodeItem(item.id, childIndex, child, itemById, childrenByParentId),
      );
      if (children.length > 0) {
        childrenByParentId.set(item.id, children);
      }

      return item;
    }

    if (node.kind === 'table') {
      const item = createTableRefItem(parentId, index, node.name, node.range);
      itemById.set(item.id, item);
      return item;
    }

    const fallback = createTableRefItem(parentId, index, 'Relation', { start: 0, end: 0 });
    itemById.set(fallback.id, fallback);
    return fallback;
  }

  private handleDocumentChange(event: TextDocumentChangeEvent): void {
    if (event.document.uri.toString() === this.currentDocumentUri) {
      this.onDidChangeTreeDataEmitter.fire();
    }
  }

  private handleActiveEditorChange(): void {
    const activeEditor = window.activeTextEditor;
    const newUri = activeEditor?.document.uri.toString();
    
    if (newUri !== this.currentDocumentUri) {
      this.currentDocumentUri = newUri;
      this.onDidChangeTreeDataEmitter.fire();
    }
  }

  private isSqlDocument(document: TextDocument): boolean {
    const langId = document.languageId;
    return (SQL_DOCUMENT_SELECTOR as readonly { language?: string }[])
      .some((selector) => selector.language === langId);
  }
}

function createStaticTree(roots: readonly QueryOutlineItemState[]): QueryOutlineTreeData {
  const itemById = new Map<string, QueryOutlineItemState>();
  for (const root of roots) {
    itemById.set(root.id, root);
  }

  return {
    roots,
    itemById,
    childrenByParentId: new Map(),
  };
}

function getPlaceholderItems(): QueryOutlineItemState[] {
  return [
    {
      id: 'welcome',
      kind: 'placeholder',
      label: 'No SQL file open',
      description: 'Open a SQL file to see its outline',
      tooltip: 'The Query Outline shows the structure of the currently active SQL file.',
      collapsibleState: TreeItemCollapsibleState.None,
      contextValue: 'dbeagle.queryOutline.placeholder',
      icon: new ThemeIcon('list-tree'),
      range: { start: 0, end: 0 },
    },
  ];
}

function getMessageItems(): QueryOutlineItemState[] {
  return [
    {
      id: 'unsupported',
      kind: 'message',
      label: 'No outline available',
      description: 'The active SQL file does not expose any outline nodes yet',
      tooltip: 'The Query Outline appears when the active SQL file can be parsed.',
      collapsibleState: TreeItemCollapsibleState.None,
      contextValue: 'dbeagle.queryOutline.message',
      icon: new ThemeIcon('info'),
      range: { start: 0, end: 0 },
    },
  ];
}

export function revealOutlineItem(range: SqlOffsetRange): void {
  const activeEditor = window.activeTextEditor;
  if (!activeEditor) {
    return;
  }

  const document = activeEditor.document;
  const start = document.positionAt(range.start);
  const end = document.positionAt(range.end);
  
  const selection = new Selection(start, end);
  activeEditor.selection = selection;
  
  activeEditor.revealRange(new Range(start, end));
}

function countDescendants(nodes: readonly SqlOutlineNode[]): number {
  return nodes.reduce((total, node) => {
    if (node.kind === 'cte') {
      return total + 1 + countDescendants(node.children);
    }
    return total + 1;
  }, 0);
}

function formatLineDescription(startLine: number, endLine: number): string {
  if (startLine === endLine) {
    return `Line ${startLine}`;
  }

  return `Lines ${startLine}-${endLine}`;
}
