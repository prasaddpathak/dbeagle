import * as path from 'node:path';

import {
  Command,
  ThemeIcon,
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

function formatNodeCount(nodeCount: number): string {
  return `${nodeCount} ${nodeCount === 1 ? 'node' : 'nodes'}`;
}
