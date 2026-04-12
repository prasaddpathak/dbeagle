import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultState } from '../webview/connection/state';
import type { ConnectionFormDomHandlers } from '../webview/connection/dom';

function restoreGlobal(name: 'window' | 'document', value: typeof globalThis.window | typeof globalThis.document): void {
  if (value === undefined) {
    Reflect.deleteProperty(globalThis, name);
    return;
  }

  Object.defineProperty(globalThis, name, {
    configurable: true,
    value,
    writable: true,
  });
}

describe('connection webview interaction', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    restoreGlobal('window', originalWindow);
    restoreGlobal('document', originalDocument);
  });

  it('does not rerender the form when typing in the password field', async () => {
    let handlers: ConnectionFormDomHandlers | undefined;
    let messageListener: ((event: MessageEvent<unknown>) => void) | undefined;

    const root = { innerHTML: '' } as unknown as HTMLElement;
    const renderApp = vi.fn(() => '<div>connection form</div>');
    const bindEvents = vi.fn((nextHandlers: ConnectionFormDomHandlers) => {
      handlers = nextHandlers;
    });
    const refreshFormUi = vi.fn();
    const getRoot = vi.fn(() => root);
    const postMessage = vi.fn();

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        acquireVsCodeApi: () => ({ postMessage }),
        addEventListener: vi.fn((type: string, listener: (event: MessageEvent<unknown>) => void) => {
          if (type === 'message') {
            messageListener = listener;
          }
        }),
      },
      writable: true,
    });

    vi.doMock('../webview/connection/dom', () => ({
      bindEvents,
      getRoot,
      refreshFormUi,
    }));
    vi.doMock('../webview/connection/render', () => ({
      renderApp,
    }));

    await import('../webview/connection/index');

    messageListener?.({
      data: {
        type: 'initialize',
        mode: 'create',
        title: 'Add Connection',
        description: 'Configure connection settings.',
        driverLocked: false,
        driverOptions: [],
        preferredAction: 'save',
        hasStoredPassword: false,
        actionLabels: defaultState.labels,
        fields: defaultState.fields,
        form: {
          ...defaultState.form,
          driver: 'postgres',
          host: 'db.example.com',
          port: '5432',
        },
        advancedInitiallyExpanded: false,
      },
    } as MessageEvent<unknown>);

    expect(handlers).toBeDefined();

    const renderCountBeforeInput = renderApp.mock.calls.length;
    handlers?.onInput('password', 'hunter2');

    expect(renderApp).toHaveBeenCalledTimes(renderCountBeforeInput);
    expect(refreshFormUi).toHaveBeenLastCalledWith(
      expect.any(Object),
      expect.objectContaining({
        form: expect.objectContaining({
          password: 'hunter2',
          passwordMode: 'set',
        }),
      }),
    );
  });
});
