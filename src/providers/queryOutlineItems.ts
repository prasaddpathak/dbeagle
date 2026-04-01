import * as path from 'node:path';

import {
  Command,
  ThemeIcon,
  TreeItem,
  TreeItemCollapsibleState,
  Uri,
} from 'vscode';

import { COMMANDS } from '../constants';
import type { SqlOffsetRange } from '../sql/types';

export type QueryOutlineItemKind = 'statement' | 'cte' | 'table' | 'placeholder' | 'message';

export interface QueryOutlineItemState {
  readonly id: string;
  readonly parentId?: string;
  readonly kind: QueryOutlineItemKind;
  readonly label: string;
  readonly description?: string;
  readonly tooltip?: string;
  readonly collapsibleState: TreeItemCollapsibleState;
  readonly contextValue: string;
  readonly icon: ThemeIcon | { readonly light: Uri; readonly dark: Uri };
  readonly range: SqlOffsetRange;
  readonly command?: Command;
}

const QUERY_OUTLINE_TABLE_ICON = {
  light: Uri.file(path.join(__dirname, '../resources/icons/query-outline-table-light.svg')),
  dark: Uri.file(path.join(__dirname, '../resources/icons/query-outline-table-dark.svg')),
} as const;

export const PLACEHOLDER_ITEMS: readonly QueryOutlineItemState[] = [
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

export const MESSAGE_ITEMS: readonly QueryOutlineItemState[] = [
  {
    id: 'unsupported',
    kind: 'message',
    label: 'Unsupported file type',
    description: 'Only SQL, Trino, and PostgreSQL files are supported',
    tooltip: 'Open a SQL file to see its outline.',
    collapsibleState: TreeItemCollapsibleState.None,
    contextValue: 'dbeagle.queryOutline.message',
    icon: new ThemeIcon('info'),
    range: { start: 0, end: 0 },
  },
];

export function buildOutlineItemId(parentId: string, index: number, kind: string): string {
  return `${parentId}:${kind}:${index}`;
}

export function createStatementItem(
  index: number,
  statementType: string,
  range: SqlOffsetRange,
  description: string,
  tooltip: string,
): QueryOutlineItemState {
  return {
    id: buildOutlineItemId('root', index, 'statement'),
    kind: 'statement',
    label: statementType,
    description,
    tooltip,
    collapsibleState: TreeItemCollapsibleState.Expanded,
    contextValue: 'dbeagle.queryOutline.statement',
    icon: new ThemeIcon('code'),
    range,
    command: {
      title: 'Reveal in Editor',
      command: COMMANDS.revealOutlineItem,
      arguments: [{ range }],
    },
  };
}

export function createCteItem(
  parentId: string,
  index: number,
  name: string,
  range: SqlOffsetRange,
  nodeCount: number,
): QueryOutlineItemState {
  return {
    id: buildOutlineItemId(parentId, index, 'cte'),
    parentId,
    kind: 'cte',
    label: name,
    description: formatNodeCount(nodeCount),
    tooltip: `Common Table Expression "${name}" at offset ${range.start} - ${range.end}`,
    collapsibleState: nodeCount > 0 ? TreeItemCollapsibleState.Collapsed : TreeItemCollapsibleState.None,
    contextValue: 'dbeagle.queryOutline.cte',
    icon: new ThemeIcon('folder'),
    range,
    command: {
      title: 'Reveal in Editor',
      command: COMMANDS.revealOutlineItem,
      arguments: [{ range }],
    },
  };
}

export function createTableRefItem(
  parentId: string,
  index: number,
  name: string,
  range: SqlOffsetRange,
): QueryOutlineItemState {
  return {
    id: buildOutlineItemId(parentId, index, 'table'),
    parentId,
    kind: 'table',
    label: name,
    description: 'Relation',
    tooltip: `Relation "${name}" at offset ${range.start} - ${range.end}`,
    collapsibleState: TreeItemCollapsibleState.None,
    contextValue: 'dbeagle.queryOutline.tableRef',
    icon: QUERY_OUTLINE_TABLE_ICON,
    range,
    command: {
      title: 'Reveal in Editor',
      command: COMMANDS.revealOutlineItem,
      arguments: [{ range }],
    },
  };
}

export class QueryOutlineItem extends TreeItem {
  readonly kind: QueryOutlineItemKind;
  readonly range: SqlOffsetRange;

  constructor(readonly state: QueryOutlineItemState) {
    super(state.label, state.collapsibleState);
    this.id = state.id;
    this.description = state.description;
    this.tooltip = state.tooltip;
    this.contextValue = state.contextValue;
    this.iconPath = state.icon;
    this.command = state.command;
    this.kind = state.kind;
    this.range = state.range;
  }
}

export function toTreeItems(states: readonly QueryOutlineItemState[]): QueryOutlineItem[] {
  return states.map((state) => new QueryOutlineItem(state));
}

function formatNodeCount(nodeCount: number): string {
  return `${nodeCount} ${nodeCount === 1 ? 'node' : 'nodes'}`;
}
