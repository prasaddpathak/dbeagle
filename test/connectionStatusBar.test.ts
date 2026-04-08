import { beforeEach, describe, expect, it, vi } from 'vitest';

import { COMMANDS } from '../src/constants';

const vscodeMocks = vi.hoisted(() => {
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

  const statusBarItem = {
    text: '',
    tooltip: '',
    command: undefined as string | undefined,
    name: '',
    show: vi.fn(),
    dispose: vi.fn(),
  };

  return {
    EventEmitter: MockEventEmitter,
    StatusBarAlignment: {
      Left: 1,
    },
    statusBarItem,
    createStatusBarItem: vi.fn(() => statusBarItem),
  };
});

vi.mock('vscode', () => ({
  StatusBarAlignment: vscodeMocks.StatusBarAlignment,
  window: {
    createStatusBarItem: vscodeMocks.createStatusBarItem,
  },
}));

import { ConnectionStatusBar } from '../src/status/connectionStatusBar';

function createConnectionManager(
  state: { activeConnection?: import('../src/types/connections').StoredConnectionConfig },
) {
  const emitter = new vscodeMocks.EventEmitter<void>();

  return {
    emitter,
    manager: {
      getActiveConnection: vi.fn(() => state.activeConnection),
      onDidChangeConnections: emitter.event,
    } as unknown as import('../src/managers/connectionManager').ConnectionManager,
  };
}

function createQueryExecutionManager(
  state: { executionState: import('../src/query/executionManager').QueryExecutionState },
) {
  const emitter = new vscodeMocks.EventEmitter<import('../src/query/executionManager').QueryExecutionState>();

  return {
    emitter,
    manager: {
      getExecutionState: vi.fn(() => state.executionState),
      onDidChangeExecutionState: emitter.event,
    } as unknown as import('../src/query/executionManager').QueryExecutionManager,
  };
}

describe('ConnectionStatusBar', () => {
  beforeEach(() => {
    vscodeMocks.statusBarItem.text = '';
    vscodeMocks.statusBarItem.tooltip = '';
    vscodeMocks.statusBarItem.command = undefined;
    vscodeMocks.statusBarItem.name = '';
    vscodeMocks.statusBarItem.show.mockReset();
    vscodeMocks.statusBarItem.dispose.mockReset();
    vscodeMocks.createStatusBarItem.mockClear();
  });

  it('shows the active connection context when idle', () => {
    const state = {
      activeConnection: {
        id: 'connection-1',
        name: 'Warehouse',
        driver: 'trino' as const,
        settings: {
          host: 'localhost',
          port: 8080,
          catalog: 'sales',
          schema: 'analytics',
          ssl: true,
        },
      },
    };
    const execution = {
      executionState: {
        activeExecutionCount: 0,
        activeStatementCount: 0,
        connectionNames: [],
      },
    };
    const { manager: connectionManager } = createConnectionManager(state);
    const { manager: queryExecutionManager } = createQueryExecutionManager(execution);

    const statusBar = new ConnectionStatusBar(connectionManager, queryExecutionManager);

    expect(vscodeMocks.statusBarItem.text).toBe('$(plug) Warehouse • sales.analytics');
    expect(vscodeMocks.statusBarItem.command).toBe(COMMANDS.connect);
    expect(vscodeMocks.statusBarItem.name).toBe('DBeagle Connection Status');
    expect(vscodeMocks.statusBarItem.tooltip).toBe(
      'localhost:8080\nCurrent context: sales.analytics\nClick to switch connections',
    );

    statusBar.dispose();
  });

  it('shows running query state updates from the execution manager', () => {
    const connectionState = {
      activeConnection: {
        id: 'connection-1',
        name: 'Warehouse',
        driver: 'trino' as const,
        settings: {
          host: 'localhost',
          port: 8080,
          catalog: 'sales',
          schema: 'analytics',
          ssl: true,
        },
      },
    };
    const executionState = {
      executionState: {
        activeExecutionCount: 0,
        activeStatementCount: 0,
        connectionNames: [],
      },
    };
    const { manager: connectionManager } = createConnectionManager(connectionState);
    const { emitter, manager: queryExecutionManager } = createQueryExecutionManager(executionState);
    const statusBar = new ConnectionStatusBar(connectionManager, queryExecutionManager);

    executionState.executionState = {
      activeExecutionCount: 1,
      activeStatementCount: 2,
      connectionNames: ['Warehouse'],
    };
    emitter.fire(executionState.executionState);

    expect(vscodeMocks.statusBarItem.text).toBe(
      '$(sync~spin) Warehouse • sales.analytics • Running 2 statements',
    );
    expect(vscodeMocks.statusBarItem.tooltip).toBe(
      'localhost:8080\nCurrent context: sales.analytics\nRunning 2 statements on Warehouse\nClick to switch connections',
    );

    statusBar.dispose();
  });
});
