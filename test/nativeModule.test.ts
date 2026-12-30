import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireMock = vi.hoisted(() => vi.fn());
const createRequireMock = vi.hoisted(() => vi.fn(() => requireMock));
const showErrorMessage = vi.hoisted(() => vi.fn());

vi.mock('node:module', () => ({
  createRequire: createRequireMock,
}));

vi.mock('vscode', () => ({
  window: {
    showErrorMessage,
  },
}));

describe('native module loader', () => {
  beforeEach(() => {
    requireMock.mockReset();
    createRequireMock.mockClear();
    showErrorMessage.mockReset();
    vi.resetModules();
  });

  it('loads and caches the canonical native binary', async () => {
    const loadedModule = {
      configureNativeThreads: vi.fn(),
      ResultStore: class {},
    };
    requireMock.mockReturnValue(loadedModule);

    const { loadNativeModule, resolveNativeBinaryPath } = await import('../src/native/module');

    expect(resolveNativeBinaryPath()).toMatch(/native[\\/].+\.node$/u);
    expect(loadNativeModule()).toBe(loadedModule);
    expect(loadNativeModule()).toBe(loadedModule);
    expect(requireMock).toHaveBeenCalledTimes(1);
    expect(requireMock).toHaveBeenCalledWith(resolveNativeBinaryPath());
  });

  it('fails loudly when the native binary cannot be loaded', async () => {
    requireMock.mockImplementation(() => {
      throw new Error('boom');
    });

    const { loadNativeModule } = await import('../src/native/module');

    expect(() => loadNativeModule()).toThrow(/Failed to load native module/u);
    expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('Build the native addon'));
  });
});

describe('native result store disposal', () => {
  beforeEach(() => {
    requireMock.mockReset();
    vi.resetModules();
  });

  function fakeModule(dispose?: () => void) {
    return {
      configureNativeThreads: vi.fn(),
      ResultStore: class { dispose = dispose; },
    };
  }

  async function stores(module: ReturnType<typeof fakeModule>) {
    requireMock.mockReturnValue(module);
    const { loadRuntimeNative } = await import('../src/runtime/bindings');
    const { NativeResultStore } = await import('../src/native/nativeBinding');
    return [loadRuntimeNative('/runtime').createResultStore(), new NativeResultStore(module as never)];
  }

  it('forwards dispose to the native store', async () => {
    const dispose = vi.fn();
    for (const store of await stores(fakeModule(dispose))) store.dispose?.();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('ignores dispose on an older native module', async () => {
    for (const store of await stores(fakeModule())) expect(() => store.dispose?.()).not.toThrow();
  });
});
