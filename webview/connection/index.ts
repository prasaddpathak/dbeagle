import type {
  ConnectionFormAction,
  ConnectionFormInboundMessage,
  ConnectionFormInitializeMessage,
  ConnectionFormOutboundMessage,
  ConnectionFormPasswordMode,
  ConnectionFormPasswordOption,
  ConnectionFormValues,
} from '../../src/connectionForm/protocol';

declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void };
  }
}

interface BannerState {
  readonly status: 'success' | 'error' | 'running';
  readonly message: string;
  readonly action: ConnectionFormAction;
}

interface AppState {
  readonly initialized: boolean;
  readonly title: string;
  readonly description: string;
  readonly driverLabel: string;
  readonly driverLocked: boolean;
  readonly preferredAction: 'save' | 'saveAndConnect';
  readonly passwordOptions: readonly ConnectionFormPasswordOption[];
  readonly form: ConnectionFormValues;
  readonly advancedExpanded: boolean;
  readonly busyAction?: ConnectionFormAction;
  readonly banner?: BannerState;
  readonly labels: ConnectionFormInitializeMessage['actionLabels'];
  readonly showValidation: boolean;
}

const vscode = window.acquireVsCodeApi?.();

const fieldErrorKeys = [
  'name',
  'host',
  'port',
  'password',
  'timeoutSeconds',
  'headers',
  'properties',
] as const;

type FieldErrorKey = (typeof fieldErrorKeys)[number];

const defaultState: AppState = {
  initialized: false,
  title: 'Connection',
  description: 'Loading connection form...',
  driverLabel: 'Trino',
  driverLocked: true,
  preferredAction: 'save',
  passwordOptions: [],
  form: {
    name: '',
    driver: 'trino',
    host: '',
    port: '8080',
    catalog: '',
    schema: '',
    user: '',
    password: '',
    passwordMode: 'clear',
    ssl: true,
    headers: '',
    properties: '',
    timeoutSeconds: '',
  },
  advancedExpanded: false,
  labels: {
    test: 'Test Connection',
    save: 'Save Connection',
    saveAndConnect: 'Save and Connect',
  },
  showValidation: false,
};

let state = defaultState;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function getRoot(): HTMLElement | null {
  return document.getElementById('app');
}

function isNonNegativeInteger(value: string): boolean {
  return /^\d+$/u.test(value.trim());
}

function hasHostScheme(value: string): boolean {
  return /^https?:\/\//iu.test(value.trim());
}

function validateRecordBlock(value: string, label: string): string | undefined {
  const invalidLine = value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.includes('='));

  return invalidLine ? `${label} entries must use key=value format.` : undefined;
}

function isPasswordMode(value: string): value is ConnectionFormPasswordMode {
  return value === 'preserve' || value === 'set' || value === 'clear';
}

function validateForm(form: ConnectionFormValues): Partial<Record<keyof ConnectionFormValues, string>> {
  const errors: Partial<Record<keyof ConnectionFormValues, string>> = {};

  if (form.name.trim().length === 0) {
    errors.name = 'A connection name is required.';
  }

  if (form.host.trim().length === 0) {
    errors.host = 'A host is required.';
  } else if (hasHostScheme(form.host)) {
    errors.host = 'Enter a host name without http:// or https://.';
  }

  if (!isNonNegativeInteger(form.port)) {
    errors.port = 'Enter a numeric port.';
  } else {
    const port = Number(form.port.trim());
    if (port < 1 || port > 65535) {
      errors.port = 'Enter a port between 1 and 65535.';
    }
  }

  if (form.passwordMode === 'set' && form.password.trim().length === 0) {
    errors.password = 'Enter a password or choose a different password option.';
  }

  if (form.timeoutSeconds.trim().length > 0 && !isNonNegativeInteger(form.timeoutSeconds)) {
    errors.timeoutSeconds = 'Timeout must be a whole number of seconds.';
  }

  const headersError = validateRecordBlock(form.headers, 'Header');
  if (headersError) {
    errors.headers = headersError;
  }

  const propertiesError = validateRecordBlock(form.properties, 'Session property');
  if (propertiesError) {
    errors.properties = propertiesError;
  }

  return errors;
}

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

function setFieldError(key: FieldErrorKey, message: string | undefined): void {
  const errorElement = document.getElementById(`error-${key}`);
  if (!errorElement) {
    return;
  }

  const nextMessage = state.showValidation ? message : undefined;
  errorElement.textContent = nextMessage ?? '';
  errorElement.hidden = !nextMessage;
}

function updateActionButtons(errors: Partial<Record<keyof ConnectionFormValues, string>>): void {
  const hasErrors = Object.keys(errors).length > 0;
  const busy = Boolean(state.busyAction);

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

function refreshFormUi(): void {
  const errors = currentErrors();

  for (const key of fieldErrorKeys) {
    setFieldError(key, errors[key]);
  }

  updateActionButtons(errors);
}

function updateFormValue<K extends keyof ConnectionFormValues>(key: K, value: ConnectionFormValues[K]): void {
  state = {
    ...state,
    form: {
      ...state.form,
      [key]: value,
    },
  };

  refreshFormUi();
}

function renderBanner(): string {
  if (!state.banner) {
    return '';
  }

  return `<div class="banner banner-${state.banner.status}" role="status">${escapeHtml(state.banner.message)}</div>`;
}

function renderFieldError(key: FieldErrorKey): string {
  return `<div id="error-${key}" class="field-error" hidden></div>`;
}

function renderPasswordOption(option: ConnectionFormPasswordOption): string {
  const checked = state.form.passwordMode === option.value ? 'checked' : '';

  return `
    <label class="radio-option">
      <input type="radio" name="passwordMode" value="${escapeHtml(option.value)}" ${checked} />
      <span class="radio-copy">
        <span class="radio-label">${escapeHtml(option.label)}</span>
        <span class="radio-description">${escapeHtml(option.description)}</span>
      </span>
    </label>
  `;
}

function render(): void {
  const root = getRoot();
  if (!root) {
    return;
  }

  const showPasswordField = state.form.passwordMode === 'set';

  root.innerHTML = `
    <style>
      :root {
        color-scheme: light dark;
      }

      * {
        box-sizing: border-box;
      }

      body {
        margin: 0;
        background: var(--vscode-editor-background);
        color: var(--vscode-foreground);
        font: 13px/1.5 var(--vscode-font-family, sans-serif);
      }

      button,
      input,
      select,
      textarea {
        font: inherit;
      }

      .page {
        max-width: 840px;
        margin: 0 auto;
        padding: 24px;
      }

      .panel {
        border: 1px solid var(--vscode-panel-border, var(--vscode-editorWidget-border));
        border-radius: 6px;
        background: var(--vscode-editor-background);
        padding: 24px;
      }

      .header {
        margin-bottom: 20px;
      }

      .header h1 {
        margin: 0;
        font-size: 24px;
        font-weight: 600;
        line-height: 1.25;
      }

      .description {
        margin: 6px 0 0;
        color: var(--vscode-descriptionForeground);
      }

      .banner {
        margin-bottom: 20px;
        padding: 10px 12px;
        border-radius: 4px;
        border: 1px solid var(--vscode-inputValidation-infoBorder, var(--vscode-editorWidget-border));
        background: var(--vscode-inputValidation-infoBackground, transparent);
      }

      .banner-running {
        border-color: var(--vscode-inputValidation-infoBorder, var(--vscode-editorWidget-border));
        background: var(--vscode-inputValidation-infoBackground, transparent);
      }

      .banner-success {
        border-color: var(--vscode-inputValidation-infoBorder, var(--vscode-editorWidget-border));
        background: var(--vscode-inputValidation-infoBackground, transparent);
      }

      .banner-error {
        border-color: var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground));
        background: var(--vscode-inputValidation-errorBackground, transparent);
      }

      .section {
        margin-top: 20px;
        padding-top: 20px;
        border-top: 1px solid var(--vscode-panel-border, var(--vscode-editorWidget-border));
      }

      .section:first-of-type {
        margin-top: 0;
        padding-top: 0;
        border-top: none;
      }

      .section h2 {
        margin: 0 0 14px;
        font-size: 13px;
        font-weight: 600;
      }

      .form-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 16px;
      }

      .field {
        min-width: 0;
      }

      .field.span-2 {
        grid-column: 1 / -1;
      }

      .field > label:not(.checkbox-row) {
        display: block;
        margin-bottom: 6px;
        font-size: 12px;
        font-weight: 600;
      }

      .field input:not([type="checkbox"]),
      .field select,
      .field textarea {
        width: 100%;
        padding: 6px 8px;
        color: var(--vscode-input-foreground);
        background: var(--vscode-input-background);
        border: 1px solid var(--vscode-input-border, var(--vscode-editorWidget-border));
        border-radius: 2px;
      }

      .field textarea {
        min-height: 100px;
        resize: vertical;
      }

      .field input:not([type="checkbox"]):focus,
      .field select:focus,
      .field textarea:focus {
        outline: 1px solid var(--vscode-focusBorder);
        outline-offset: 0;
      }

      .field-error {
        margin-top: 6px;
        font-size: 12px;
        color: var(--vscode-errorForeground);
      }

      .field-help {
        margin-top: 6px;
        font-size: 12px;
        color: var(--vscode-descriptionForeground);
      }

      .checkbox-row {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        min-height: 32px;
        cursor: pointer;
      }

      .checkbox-row input {
        width: auto;
        margin: 0;
        padding: 0;
        flex: 0 0 auto;
      }

      .checkbox-row span {
        line-height: 1.4;
      }

      .radio-list {
        display: grid;
        gap: 8px;
      }

      .radio-option {
        display: grid;
        grid-template-columns: auto 1fr;
        gap: 10px;
        align-items: flex-start;
        padding: 4px 0;
      }

      .radio-option input {
        margin: 2px 0 0;
      }

      .radio-copy {
        display: grid;
        gap: 2px;
      }

      .radio-label {
        font-weight: 500;
      }

      .radio-description {
        color: var(--vscode-descriptionForeground);
      }

      .link-button {
        padding: 0;
        border: none;
        background: none;
        color: var(--vscode-textLink-foreground);
        cursor: pointer;
      }

      .link-button:hover {
        color: var(--vscode-textLink-activeForeground);
      }

      .actions {
        margin-top: 24px;
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }

      .actions button {
        min-width: 120px;
        padding: 6px 14px;
        border-radius: 2px;
        border: 1px solid transparent;
        cursor: pointer;
      }

      .actions button:disabled {
        cursor: default;
      }

      .button-primary {
        color: var(--vscode-button-foreground);
        background: var(--vscode-button-background);
      }

      .button-primary:hover:enabled {
        background: var(--vscode-button-hoverBackground);
      }

      .button-secondary {
        color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
        background: var(--vscode-button-secondaryBackground, transparent);
        border-color: var(--vscode-button-border, var(--vscode-editorWidget-border));
      }

      .button-secondary:hover:enabled {
        background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground));
      }

      @media (max-width: 720px) {
        .page {
          padding: 16px;
        }

        .panel {
          padding: 16px;
        }

        .form-grid {
          grid-template-columns: 1fr;
        }

        .field.span-2 {
          grid-column: auto;
        }
      }
    </style>
    <div class="page">
      <div class="panel">
        <div class="header">
          <h1>${escapeHtml(state.title)}</h1>
          <p class="description">${escapeHtml(state.description)}</p>
        </div>
        ${renderBanner()}

        <section class="section">
          <h2>Connection</h2>
          <div class="form-grid">
            <div class="field span-2">
              <label for="driver">Driver</label>
              <select id="driver" ${state.driverLocked ? 'disabled' : ''}>
                <option value="trino" selected>${escapeHtml(state.driverLabel)}</option>
              </select>
            </div>

            <div class="field">
              <label for="name">Name</label>
              <input id="name" type="text" value="${escapeHtml(state.form.name)}" autocomplete="off" />
              ${renderFieldError('name')}
            </div>

            <div class="field">
              <label for="host">Host</label>
              <input id="host" type="text" value="${escapeHtml(state.form.host)}" placeholder="localhost" autocomplete="off" />
              ${renderFieldError('host')}
            </div>

            <div class="field">
              <label for="port">Port</label>
              <input id="port" type="number" min="1" max="65535" value="${escapeHtml(state.form.port)}" />
              ${renderFieldError('port')}
            </div>

            <div class="field">
              <label for="user">User</label>
              <input id="user" type="text" value="${escapeHtml(state.form.user)}" autocomplete="off" />
            </div>

            <div class="field">
              <label for="catalog">Catalog</label>
              <input id="catalog" type="text" value="${escapeHtml(state.form.catalog)}" autocomplete="off" />
            </div>

            <div class="field">
              <label for="schema">Schema</label>
              <input id="schema" type="text" value="${escapeHtml(state.form.schema)}" autocomplete="off" />
            </div>

            <div class="field span-2">
              <label for="ssl">Transport</label>
              <label class="checkbox-row">
                <input id="ssl" type="checkbox" ${state.form.ssl ? 'checked' : ''} />
                <span>Use HTTPS / SSL</span>
              </label>
            </div>
          </div>
        </section>

        <section class="section">
          <h2>Authentication</h2>
          <div class="radio-list">
            ${state.passwordOptions.map(renderPasswordOption).join('')}
          </div>
          ${showPasswordField ? `
            <div class="form-grid" style="margin-top: 16px;">
              <div class="field span-2">
                <label for="password">Password</label>
                <input id="password" type="password" value="${escapeHtml(state.form.password)}" />
                ${renderFieldError('password')}
              </div>
            </div>
          ` : ''}
        </section>

        <section class="section">
          <button id="advancedToggle" class="link-button" type="button">
            ${state.advancedExpanded ? 'Hide advanced settings' : 'Show advanced settings'}
          </button>
          ${state.advancedExpanded ? `
            <div class="form-grid" style="margin-top: 16px;">
              <div class="field">
                <label for="timeoutSeconds">Timeout (seconds)</label>
                <input id="timeoutSeconds" type="number" min="0" value="${escapeHtml(state.form.timeoutSeconds)}" />
                ${renderFieldError('timeoutSeconds')}
              </div>

              <div class="field"></div>

              <div class="field">
                <label for="headers">Headers</label>
                <textarea id="headers" spellcheck="false">${escapeHtml(state.form.headers)}</textarea>
                <div class="field-help">One entry per line in key=value format.</div>
                ${renderFieldError('headers')}
              </div>

              <div class="field">
                <label for="properties">Session properties</label>
                <textarea id="properties" spellcheck="false">${escapeHtml(state.form.properties)}</textarea>
                <div class="field-help">One entry per line in key=value format.</div>
                ${renderFieldError('properties')}
              </div>
            </div>
          ` : ''}
        </section>

        <div class="actions">
          <button id="testButton" type="button" class="button-secondary">
            ${state.busyAction === 'test' ? 'Testing...' : escapeHtml(state.labels.test)}
          </button>
          <button id="saveButton" type="button" class="${state.preferredAction === 'save' ? 'button-primary' : 'button-secondary'}">
            ${state.busyAction === 'save' ? 'Saving...' : escapeHtml(state.labels.save)}
          </button>
          <button id="saveAndConnectButton" type="button" class="${state.preferredAction === 'saveAndConnect' ? 'button-primary' : 'button-secondary'}">
            ${state.busyAction === 'saveAndConnect' ? 'Connecting...' : escapeHtml(state.labels.saveAndConnect)}
          </button>
        </div>
      </div>
    </div>
  `;

  bindEvents();
  refreshFormUi();
}

function bindEvents(): void {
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
  ];

  for (const [id, key] of inputBindings) {
    const element = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
    element?.addEventListener('input', () => {
      updateFormValue(key, element.value as ConnectionFormValues[typeof key]);
    });
  }

  const ssl = document.getElementById('ssl') as HTMLInputElement | null;
  ssl?.addEventListener('change', () => {
    updateFormValue('ssl', Boolean(ssl.checked));
  });

  document.querySelectorAll<HTMLInputElement>('input[name="passwordMode"]').forEach((option) => {
    option.addEventListener('change', () => {
      if (!isPasswordMode(option.value)) {
        return;
      }

      setState({
        ...state,
        form: {
          ...state.form,
          passwordMode: option.value,
        },
      });
    });
  });

  const advancedToggle = document.getElementById('advancedToggle');
  advancedToggle?.addEventListener('click', () => {
    setState({
      ...state,
      advancedExpanded: !state.advancedExpanded,
    });
  });

  const testButton = document.getElementById('testButton');
  testButton?.addEventListener('click', () => runAction('test'));

  const saveButton = document.getElementById('saveButton');
  saveButton?.addEventListener('click', () => runAction('save'));

  const saveAndConnectButton = document.getElementById('saveAndConnectButton');
  saveAndConnectButton?.addEventListener('click', () => runAction('saveAndConnect'));
}

function runAction(action: ConnectionFormAction): void {
  state = {
    ...state,
    showValidation: true,
  };

  const errors = currentErrors();
  refreshFormUi();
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
    driverLabel: message.driverLabel,
    driverLocked: message.driverLocked,
    preferredAction: message.preferredAction,
    passwordOptions: message.passwordOptions,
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
