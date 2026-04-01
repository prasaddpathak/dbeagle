import {
  Disposable,
  Event,
  EventEmitter,
  ThemeIcon,
  TreeDataProvider,
  TreeItem,
  TreeItemCollapsibleState,
} from 'vscode';

import { COMMANDS } from '../constants';
import {
  ScratchEntry,
  ScratchService,
  describeScratchActivity,
  formatScratchTimestamp,
} from '../scratches/scratchService';

type ScratchTreeItemKind = 'scratch' | 'placeholder' | 'message';

class ScratchTreeItem extends TreeItem {
  readonly kind: ScratchTreeItemKind;
  readonly scratchPath?: string;

  constructor(
    readonly itemId: string,
    label: string,
    collapsibleState: TreeItemCollapsibleState,
    kind: ScratchTreeItemKind,
    scratchPath?: string,
  ) {
    super(label, collapsibleState);
    this.id = itemId;
    this.kind = kind;
    this.scratchPath = scratchPath;
  }
}

export class ScratchTreeProvider extends Disposable implements TreeDataProvider<ScratchTreeItem> {
  private readonly onDidChangeTreeDataEmitter = new EventEmitter<ScratchTreeItem | undefined | void>();

  readonly onDidChangeTreeData: Event<ScratchTreeItem | undefined | void> =
    this.onDidChangeTreeDataEmitter.event;

  constructor(private readonly scratchService: ScratchService) {
    const subscription = scratchService.onDidChangeScratches(() => {
      this.refresh();
    });
    super(() => {
      subscription.dispose();
      this.onDidChangeTreeDataEmitter.dispose();
    });
  }

  refresh(): void {
    this.onDidChangeTreeDataEmitter.fire();
  }

  getTreeItem(element: ScratchTreeItem): TreeItem {
    return element;
  }

  async getChildren(element?: ScratchTreeItem): Promise<ScratchTreeItem[]> {
    if (element) {
      return [];
    }

    try {
      const scratches = await this.scratchService.listScratches();
      if (scratches.length === 0) {
        return [createPlaceholderItem()];
      }

      return scratches.map((scratch) => createScratchItem(scratch));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Scratch files could not be loaded.';
      return [createMessageItem('Could not load scratches', message)];
    }
  }
}

function createScratchItem(scratch: ScratchEntry): ScratchTreeItem {
  const item = new ScratchTreeItem(
    scratch.relativePath,
    scratch.fileName,
    TreeItemCollapsibleState.None,
    'scratch',
    scratch.uri.fsPath,
  );
  item.description = describeScratchActivity(scratch);
  item.tooltip =
    `${scratch.uri.fsPath}\n` +
    `${describeScratchActivity(scratch)}\n` +
    `Modified ${formatScratchTimestamp(scratch.modifiedAt)}`;
  item.contextValue = 'dbeagle.scratch';
  item.iconPath = new ThemeIcon('file-code');
  item.resourceUri = scratch.uri;
  item.command = {
    command: COMMANDS.openScratch,
    title: 'Open Scratch',
    arguments: [{ scratchPath: scratch.uri.fsPath }],
  };
  return item;
}

function createPlaceholderItem(): ScratchTreeItem {
  const item = new ScratchTreeItem(
    'scratch-placeholder',
    'No scratches yet',
    TreeItemCollapsibleState.None,
    'placeholder',
  );
  item.description = 'Create a DBeagle scratch to get started';
  item.tooltip = 'Scratch queries live outside the current repo and stay local to this machine.';
  item.contextValue = 'dbeagle.scratch.placeholder';
  item.iconPath = new ThemeIcon('file-add');
  item.command = {
    command: COMMANDS.newScratch,
    title: 'New Scratch',
  };
  return item;
}

function createMessageItem(label: string, tooltip: string): ScratchTreeItem {
  const item = new ScratchTreeItem(
    'scratch-message',
    label,
    TreeItemCollapsibleState.None,
    'message',
  );
  item.tooltip = tooltip;
  item.contextValue = 'dbeagle.scratch.message';
  item.iconPath = new ThemeIcon('warning');
  return item;
}
