import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMocks = vi.hoisted(() => {
  class MockDisposable {
    constructor(private readonly disposeCallback: () => void) {}

    dispose(): void {
      this.disposeCallback();
    }
  }

  class MockEventEmitter<T> {
    private readonly listeners = new Set<(event: T) => void>();

    readonly event = (listener: (event: T) => void) => {
      this.listeners.add(listener);
      return {
        dispose: () => {
          this.listeners.delete(listener);
        },
      };
    };

    fire(event: T): void {
      for (const listener of this.listeners) {
        listener(event);
      }
    }

    dispose(): void {
      this.listeners.clear();
    }
  }

  class MockThemeIcon {
    constructor(readonly id: string) {}
  }

  class MockTreeItem {
    id?: string;
    description?: string;
    tooltip?: string;
    contextValue?: string;
    iconPath?: unknown;
    command?: unknown;

    constructor(
      readonly label: string,
      readonly collapsibleState: number,
    ) {}
  }

  return {
    Disposable: MockDisposable,
    EventEmitter: MockEventEmitter,
    ThemeIcon: MockThemeIcon,
    TreeItem: MockTreeItem,
    TreeItemCollapsibleState: {
      None: 0,
      Collapsed: 1,
      Expanded: 2,
    },
  };
});

vi.mock('vscode', () => ({
  Disposable: vscodeMocks.Disposable,
  EventEmitter: vscodeMocks.EventEmitter,
  ThemeIcon: vscodeMocks.ThemeIcon,
  TreeItem: vscodeMocks.TreeItem,
  TreeItemCollapsibleState: vscodeMocks.TreeItemCollapsibleState,
}));

import { COMMANDS } from '../src/constants';
import { ScratchTreeProvider } from '../src/providers/scratchTreeProvider';

function createScratchService(
  entries: readonly import('../src/scratches/scratchService').ScratchEntry[] = [],
) {
  const emitter = new vscodeMocks.EventEmitter<void>();

  return {
    listScratches: vi.fn().mockResolvedValue(entries),
    onDidChangeScratches: emitter.event,
    emitChange: () => {
      emitter.fire();
    },
  };
}

describe('ScratchTreeProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows a placeholder item when no scratches exist', async () => {
    const scratchService = createScratchService();
    const provider = new ScratchTreeProvider(
      scratchService as unknown as import('../src/scratches/scratchService').ScratchService,
    );

    const items = await provider.getChildren();

    expect(items).toHaveLength(1);
    expect(items[0].label).toBe('No scratches yet');
    expect(items[0].command).toEqual(
      expect.objectContaining({
        command: COMMANDS.newScratch,
      }),
    );
  });

  it('renders scratch items in the order returned by the service and wires open commands', async () => {
    const scratchService = createScratchService([
      {
        fileName: 'scratch-b.sql',
        relativePath: 'scratch-b.sql',
        modifiedAt: '2026-03-31T10:00:00',
        lastOpenedAt: '2026-03-31T11:00:00',
        uri: {
          scheme: 'file',
          fsPath: '/scratch/scratch-b.sql',
          path: '/scratch/scratch-b.sql',
          toString: () => 'file:///scratch/scratch-b.sql',
        },
      },
      {
        fileName: 'scratch-a.sql',
        relativePath: 'scratch-a.sql',
        modifiedAt: '2026-03-31T09:00:00',
        uri: {
          scheme: 'file',
          fsPath: '/scratch/scratch-a.sql',
          path: '/scratch/scratch-a.sql',
          toString: () => 'file:///scratch/scratch-a.sql',
        },
      },
    ]);
    const provider = new ScratchTreeProvider(
      scratchService as unknown as import('../src/scratches/scratchService').ScratchService,
    );

    const items = await provider.getChildren();

    expect(items.map((item) => item.label)).toEqual([
      'scratch-b.sql',
      'scratch-a.sql',
    ]);
    expect(items[0].command).toEqual(
      expect.objectContaining({
        command: COMMANDS.openScratch,
        arguments: [{ scratchPath: '/scratch/scratch-b.sql' }],
      }),
    );
    expect(items[0]).toEqual(
      expect.objectContaining({
        scratchPath: '/scratch/scratch-b.sql',
        resourceUri: expect.objectContaining({
          fsPath: '/scratch/scratch-b.sql',
        }),
      }),
    );
    expect(items[0].description).toBe('Opened 2026-03-31 11:00');
    expect(items[1].description).toBe('Modified 2026-03-31 09:00');
  });

  it('refreshes when the scratch service emits a change event', () => {
    const scratchService = createScratchService();
    const provider = new ScratchTreeProvider(
      scratchService as unknown as import('../src/scratches/scratchService').ScratchService,
    );
    const listener = vi.fn();

    provider.onDidChangeTreeData(listener);
    scratchService.emitChange();

    expect(listener).toHaveBeenCalledTimes(1);
  });
});
