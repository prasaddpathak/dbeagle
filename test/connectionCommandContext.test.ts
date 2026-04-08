import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMocks = vi.hoisted(() => ({
  executeCommand: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('vscode', () => ({
  commands: {
    executeCommand: vscodeMocks.executeCommand,
  },
}));

import { CONTEXT_KEYS } from '../src/constants';
import { ConnectionCommandContext } from '../src/status/connectionCommandContext';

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

    context.dispose();
  });
});
