import type { ConnectionFormAction, ConnectionFormValues } from '../../src/connectionForm/protocol';
import type { AppState, FieldErrors, FieldErrorKey } from './state';
import { fieldErrorKeys } from './state';

export interface ConnectionFormDomHandlers {
  onInput: <K extends keyof ConnectionFormValues>(key: K, value: ConnectionFormValues[K]) => void;
  onStoredPasswordToggle: (value: boolean) => void;
  onToggleAdvanced: () => void;
  onRunAction: (action: ConnectionFormAction) => void;
}

export function getRoot(): HTMLElement | null {
  return document.getElementById('app');
}

function setFieldError(key: FieldErrorKey, message: string | undefined, showValidation: boolean): void {
  const errorElement = document.getElementById(`error-${key}`);
  if (!errorElement) {
    return;
  }

  const nextMessage = showValidation ? message : undefined;
  errorElement.textContent = nextMessage ?? '';
  errorElement.hidden = !nextMessage;
}

function updateActionButtons(hasErrors: boolean, busy: boolean): void {
  const testButton = document.getElementById('testButton') as HTMLButtonElement | null;
  const saveButton = document.getElementById('saveButton') as HTMLButtonElement | null;
  const saveAndConnectButton = document.getElementById('saveAndConnectButton') as HTMLButtonElement | null;

  if (testButton) {
    testButton.disabled = busy || hasErrors;
  }

  if (saveButton) {
    saveButton.disabled = busy || hasErrors;
  }

  if (saveAndConnectButton) {
    saveAndConnectButton.disabled = busy || hasErrors;
  }
}

function syncStoredPasswordToggle(state: Pick<AppState, 'hasStoredPassword' | 'form'>): void {
  const removeStoredPassword = document.getElementById('removeStoredPassword') as HTMLInputElement | null;
  if (!removeStoredPassword) {
    return;
  }

  removeStoredPassword.checked =
    state.hasStoredPassword && state.form.passwordMode === 'clear' && state.form.password.trim().length === 0;
}

export function refreshFormUi(
  errors: FieldErrors,
  state: Pick<AppState, 'showValidation' | 'busyAction' | 'hasStoredPassword' | 'form'>,
): void {
  for (const key of fieldErrorKeys) {
    setFieldError(key, errors[key], state.showValidation);
  }

  updateActionButtons(Object.keys(errors).length > 0, Boolean(state.busyAction));
  syncStoredPasswordToggle(state);
}

export function bindEvents(handlers: ConnectionFormDomHandlers): void {
  const inputBindings: Array<[string, keyof ConnectionFormValues]> = [
    ['name', 'name'],
    ['host', 'host'],
    ['port', 'port'],
    ['catalog', 'catalog'],
    ['schema', 'schema'],
    ['user', 'user'],
    ['password', 'password'],
    ['headers', 'headers'],
    ['properties', 'properties'],
    ['timeoutSeconds', 'timeoutSeconds'],
    ['maxPoolSize', 'maxPoolSize'],
  ];

  for (const [id, key] of inputBindings) {
    const element = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
    element?.addEventListener('input', () => {
      handlers.onInput(key, element.value as ConnectionFormValues[typeof key]);
    });
  }

  document.querySelectorAll<HTMLInputElement>('input[name="driver"]').forEach((option) => {
    option.addEventListener('change', () => {
      if (option.checked) {
        handlers.onInput('driver', option.value as ConnectionFormValues['driver']);
      }
    });
  });

  const checkboxBindings: Array<[string, keyof Pick<ConnectionFormValues, 'ssl' | 'verifyServerCertificate' | 'trustServerCertificate'>]> = [
    ['ssl', 'ssl'],
    ['verifyServerCertificate', 'verifyServerCertificate'],
    ['trustServerCertificate', 'trustServerCertificate'],
  ];

  for (const [id, key] of checkboxBindings) {
    const element = document.getElementById(id) as HTMLInputElement | null;
    element?.addEventListener('change', () => {
      handlers.onInput(key, Boolean(element.checked) as ConnectionFormValues[typeof key]);
    });
  }

  const removeStoredPassword = document.getElementById('removeStoredPassword') as HTMLInputElement | null;
  removeStoredPassword?.addEventListener('change', () => {
    handlers.onStoredPasswordToggle(Boolean(removeStoredPassword.checked));
  });

  document.getElementById('advancedToggle')?.addEventListener('click', () => {
    handlers.onToggleAdvanced();
  });

  document.getElementById('testButton')?.addEventListener('click', () => {
    handlers.onRunAction('test');
  });

  document.getElementById('saveButton')?.addEventListener('click', () => {
    handlers.onRunAction('save');
  });

  document.getElementById('saveAndConnectButton')?.addEventListener('click', () => {
    handlers.onRunAction('saveAndConnect');
  });
}
