import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMocks = vi.hoisted(() => ({
  executeCommand: vi.fn().mockResolvedValue(undefined),
  configurationListeners: [] as Array<(event: { affectsConfiguration: (section: string) => boolean }) => void>,
}));

const configMocks = vi.hoisted(() => ({
  getConfiguration: vi.fn(),
}));

vi.mock('vscode', () => ({
  commands: {
    executeCommand: vscodeMocks.executeCommand,
  },
  workspace: {
    onDidChangeConfiguration: vi.fn((listener: (event: { affectsConfiguration: (section: string) => boolean }) => void) => {
      vscodeMocks.configurationListeners.push(listener);
      return {
        dispose: vi.fn(),
      };
    }),
  },
}));

import { CONTEXT_KEYS } from '../src/constants';
import { BLOCK_MUTATIONS_CONFIGURATION_KEY } from '../src/config';
import { ConnectionCommandContext } from '../src/status/connectionCommandContext';

vi.mock('../src/config', () => ({
  BLOCK_MUTATIONS_CONFIGURATION_KEY: 'dbeagle.query.blockMutations',
  getConfiguration: configMocks.getConfiguration,
}));

class TestEventEmitter<T> {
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
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('ConnectionCommandContext', () => {
  beforeEach(() => {
    vscodeMocks.executeCommand.mockClear();
    vscodeMocks.configurationListeners.length = 0;
    configMocks.getConfiguration.mockReset();
    configMocks.getConfiguration.mockReturnValue({ blockMutations: true });
  });

  it('sets disconnected toolbar context when there is no active connection', async () => {
    const state = {
      activeConnection: undefined as import('../src/types/connections').StoredConnectionConfig | undefined,
    };
    const emitter = new TestEventEmitter<void>();
    const context = new ConnectionCommandContext({
      getActiveConnection: vi.fn(() => state.activeConnection),
      onDidChangeConnections: emitter.event,
    } as unknown as import('../src/managers/connectionManager').ConnectionManager);

    await flushMicrotasks();

    expect(vscodeMocks.executeCommand).toHaveBeenNthCalledWith(
      1,
      'setContext',
      CONTEXT_KEYS.hasActiveConnection,
      false,
    );
    expect(vscodeMocks.executeCommand).toHaveBeenNthCalledWith(
      2,
      'setContext',
      CONTEXT_KEYS.activeConnectionDriver,
      '',
    );
    expect(vscodeMocks.executeCommand).toHaveBeenNthCalledWith(
      3,
      'setContext',
      CONTEXT_KEYS.readOnlyModeEnabled,
      true,
    );

    context.dispose();
  });

  it('updates the active driver context when the active connection changes', async () => {
    const state = {
      activeConnection: undefined as import('../src/types/connections').StoredConnectionConfig | undefined,
    };
    const emitter = new TestEventEmitter<void>();
    const context = new ConnectionCommandContext({
      getActiveConnection: vi.fn(() => state.activeConnection),
      onDidChangeConnections: emitter.event,
    } as unknown as import('../src/managers/connectionManager').ConnectionManager);

    await flushMicrotasks();
    vscodeMocks.executeCommand.mockClear();

    state.activeConnection = {
      id: 'connection-1',
      name: 'Warehouse',
      driver: 'mysql',
      settings: {
        host: 'localhost',
        port: 3306,
        ssl: true,
      },
    };
    emitter.fire();
    await flushMicrotasks();

    expect(vscodeMocks.executeCommand).toHaveBeenNthCalledWith(
      1,
      'setContext',
      CONTEXT_KEYS.hasActiveConnection,
      true,
    );
    expect(vscodeMocks.executeCommand).toHaveBeenNthCalledWith(
      2,
      'setContext',
      CONTEXT_KEYS.activeConnectionDriver,
      'mysql',
    );
    expect(vscodeMocks.executeCommand).toHaveBeenNthCalledWith(
      3,
      'setContext',
      CONTEXT_KEYS.readOnlyModeEnabled,
      true,
    );

    context.dispose();
  });

  it('refreshes the read-only context when the configuration changes', async () => {
    const emitter = new TestEventEmitter<void>();
    const context = new ConnectionCommandContext({
      getActiveConnection: vi.fn(() => undefined),
      onDidChangeConnections: emitter.event,
    } as unknown as import('../src/managers/connectionManager').ConnectionManager);

    await flushMicrotasks();
    vscodeMocks.executeCommand.mockClear();

    configMocks.getConfiguration.mockReturnValue({ blockMutations: false });
    vscodeMocks.configurationListeners[0]?.({
      affectsConfiguration: (section: string) => section === BLOCK_MUTATIONS_CONFIGURATION_KEY,
    });
    await flushMicrotasks();

    expect(vscodeMocks.executeCommand).toHaveBeenNthCalledWith(
      1,
      'setContext',
      CONTEXT_KEYS.hasActiveConnection,
      false,
    );
    expect(vscodeMocks.executeCommand).toHaveBeenNthCalledWith(
      2,
      'setContext',
      CONTEXT_KEYS.activeConnectionDriver,
      '',
    );
    expect(vscodeMocks.executeCommand).toHaveBeenNthCalledWith(
      3,
      'setContext',
      CONTEXT_KEYS.readOnlyModeEnabled,
      false,
    );

    context.dispose();
  });
});
