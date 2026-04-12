import { afterEach, describe, expect, it } from 'vitest';

import { refreshFormUi } from '../webview/connection/dom';
import { defaultState } from '../webview/connection/state';

function restoreDocument(value: typeof globalThis.document): void {
  if (value === undefined) {
    Reflect.deleteProperty(globalThis, 'document');
    return;
  }

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value,
    writable: true,
  });
}

describe('connection webview dom helpers', () => {
  const originalDocument = globalThis.document;

  afterEach(() => {
    restoreDocument(originalDocument);
  });

  it('keeps the stored-password toggle aligned with the resolved password mode', () => {
    const removeStoredPassword = { checked: true } as unknown as HTMLInputElement;

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        getElementById: (id: string) => (id === 'removeStoredPassword' ? removeStoredPassword : null),
      },
      writable: true,
    });

    refreshFormUi(
      {},
      {
        showValidation: false,
        busyAction: undefined,
        hasStoredPassword: true,
        form: {
          ...defaultState.form,
          password: 'hunter2',
          passwordMode: 'set',
        },
      },
    );

    expect(removeStoredPassword.checked).toBe(false);

    refreshFormUi(
      {},
      {
        showValidation: false,
        busyAction: undefined,
        hasStoredPassword: true,
        form: {
          ...defaultState.form,
          password: '',
          passwordMode: 'clear',
        },
      },
    );

    expect(removeStoredPassword.checked).toBe(true);
  });
});
