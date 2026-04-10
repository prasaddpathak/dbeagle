import type {
  ConnectionFormAction,
  ConnectionFormPasswordMode,
  ConnectionFormValues,
} from '../../src/connectionForm/protocol';
import type { AppState, FieldErrors, FieldErrorKey } from './state';
import { fieldErrorKeys } from './state';
import { isPasswordMode } from './validation';

export interface ConnectionFormDomHandlers {
  onInput: <K extends keyof ConnectionFormValues>(key: K, value: ConnectionFormValues[K]) => void;
  onPasswordModeChange: (value: ConnectionFormPasswordMode) => void;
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
    testButton.disabled = busy;
  }

  if (saveButton) {
    saveButton.disabled = busy || hasErrors;
  }

  if (saveAndConnectButton) {
    saveAndConnectButton.disabled = busy || hasErrors;
  }
}

export function refreshFormUi(errors: FieldErrors, state: Pick<AppState, 'showValidation' | 'busyAction'>): void {
  for (const key of fieldErrorKeys) {
    setFieldError(key, errors[key], state.showValidation);
  }

  updateActionButtons(Object.keys(errors).length > 0, Boolean(state.busyAction));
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

  const driver = document.getElementById('driver') as HTMLSelectElement | null;
  driver?.addEventListener('change', () => {
    handlers.onInput('driver', driver.value as ConnectionFormValues['driver']);
  });

  const ssl = document.getElementById('ssl') as HTMLInputElement | null;
  ssl?.addEventListener('change', () => {
    handlers.onInput('ssl', Boolean(ssl.checked));
  });

  const trustServerCertificate = document.getElementById('trustServerCertificate') as HTMLInputElement | null;
  trustServerCertificate?.addEventListener('change', () => {
    handlers.onInput('trustServerCertificate', Boolean(trustServerCertificate.checked));
  });

  document.querySelectorAll<HTMLInputElement>('input[name="passwordMode"]').forEach((option) => {
    option.addEventListener('change', () => {
      if (isPasswordMode(option.value)) {
        handlers.onPasswordModeChange(option.value);
      }
    });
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
