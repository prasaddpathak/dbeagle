import type {
  ConnectionFormAction,
  ConnectionFormInboundMessage,
  ConnectionFormInitializeMessage,
  ConnectionFormOutboundMessage,
  ConnectionFormValues,
} from '../../src/connectionForm/protocol';
import { applyConnectionFormDriver, buildFieldPresentation } from '../../src/connectionForm/formValues';
import { bindEvents, getRoot, refreshFormUi } from './dom';
import { renderApp } from './render';
import { defaultState, type AppState } from './state';
import { validateForm } from './validation';

declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void };
  }
}

const vscode = window.acquireVsCodeApi?.();
let state = defaultState;

function postMessage(message: ConnectionFormInboundMessage): void {
  vscode?.postMessage(message);
}

function currentErrors(): Partial<Record<keyof ConnectionFormValues, string>> {
  return validateForm(state.form);
}

function setState(nextState: AppState): void {
  state = nextState;
  render();
}

function refreshUi(): void {
  refreshFormUi(currentErrors(), state);
}

function withResolvedPasswordMode(
  form: ConnectionFormValues,
  options: {
    readonly password?: string;
    readonly clearStoredPassword?: boolean;
  } = {},
): ConnectionFormValues {
  const password = options.password ?? form.password;
  const clearStoredPassword = options.clearStoredPassword ?? (state.hasStoredPassword && form.passwordMode === 'clear');

  let passwordMode = form.passwordMode;
  if (password.trim().length > 0) {
    passwordMode = 'set';
  } else if (state.hasStoredPassword) {
    passwordMode = clearStoredPassword ? 'clear' : 'preserve';
  } else {
    passwordMode = 'clear';
  }

  return {
    ...form,
    password,
    passwordMode,
  };
}

function updateFormValue<K extends keyof ConnectionFormValues>(key: K, value: ConnectionFormValues[K]): void {
  if (key === 'driver') {
    const nextDriver = value as ConnectionFormValues['driver'];
    setState({
      ...state,
      fields: buildFieldPresentation(nextDriver),
      advancedExpanded: false,
      form: withResolvedPasswordMode(applyConnectionFormDriver(state.form, nextDriver)),
    });
    return;
  }

  if (key === 'password') {
    state = {
      ...state,
      form: withResolvedPasswordMode(state.form, {
        password: value as ConnectionFormValues['password'],
      }),
    };
    refreshUi();
    return;
  }

  state = {
    ...state,
    form: {
      ...state.form,
      [key]: value,
    },
  };

  refreshUi();
}

function render(): void {
  const root = getRoot();
  if (!root) {
    return;
  }

  root.innerHTML = renderApp(state);
  bindEvents({
    onInput: updateFormValue,
    onStoredPasswordToggle: (clearStoredPassword) => {
      setState({
        ...state,
        form: withResolvedPasswordMode(state.form, {
          password: '',
          clearStoredPassword,
        }),
      });
    },
    onToggleAdvanced: () => {
      setState({
        ...state,
        advancedExpanded: !state.advancedExpanded,
      });
    },
    onRunAction: runAction,
  });
  refreshUi();
}

function runAction(action: ConnectionFormAction): void {
  state = {
    ...state,
    showValidation: true,
  };

  const errors = currentErrors();
  refreshUi();
  if (Object.keys(errors).length > 0) {
    return;
  }

  setState({
    ...state,
    busyAction: action,
    banner:
      action === 'test'
        ? {
            action,
            status: 'running',
            message: 'Testing connection settings...',
          }
        : state.banner,
  });

  postMessage({
    type: 'runAction',
    action,
    form: state.form,
  });
}

function handleInitialize(message: ConnectionFormInitializeMessage): void {
  setState({
    initialized: true,
    title: message.title,
    description: message.description,
    driverLocked: message.driverLocked,
    driverOptions: message.driverOptions,
    fields: message.fields,
    preferredAction: message.preferredAction,
    hasStoredPassword: message.hasStoredPassword,
    form: message.form,
    advancedExpanded: message.advancedInitiallyExpanded,
    labels: message.actionLabels,
    showValidation: false,
  });
}

function handleActionState(message: Extract<ConnectionFormOutboundMessage, { type: 'actionState' }>): void {
  setState({
    ...state,
    busyAction: message.status === 'running' ? message.action : undefined,
    banner: {
      action: message.action,
      status: message.status,
      message: message.message,
    },
  });
}

window.addEventListener('message', (event: MessageEvent<ConnectionFormOutboundMessage>) => {
  const message = event.data;
  if (!message) {
    return;
  }

  if (message.type === 'initialize') {
    handleInitialize(message);
    return;
  }

  if (message.type === 'actionState') {
    handleActionState(message);
  }
});

render();
postMessage({ type: 'ready' });

export {};
