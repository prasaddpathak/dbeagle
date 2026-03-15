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
}

const vscode = window.acquireVsCodeApi?.();

const defaultState: AppState = {
  initialized: false,
  title: 'DBeagle Connection',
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
    errors.password = 'Enter a password or switch to a different password mode.';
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

function setState(nextState: AppState): void {
  state = nextState;
  render();
}

function updateFormValue<K extends keyof ConnectionFormValues>(key: K, value: ConnectionFormValues[K]): void {
  setState({
    ...state,
    form: {
      ...state.form,
      [key]: value,
    },
  });
}

function actionButtonClass(action: 'save' | 'saveAndConnect'): string {
  const classes = ['button'];
  if (state.preferredAction === action) {
    classes.push('button-primary');
  } else {
    classes.push('button-secondary');
  }

  return classes.join(' ');
}

function isBusy(action: ConnectionFormAction): boolean {
  return state.busyAction === action;
}

function passwordOptionMarkup(option: ConnectionFormPasswordOption): string {
  const checked = state.form.passwordMode === option.value ? 'checked' : '';

  return `
    <label class="option-tile">
      <input type="radio" name="passwordMode" value="${escapeHtml(option.value)}" ${checked} />
      <span class="option-title">${escapeHtml(option.label)}</span>
      <span class="option-copy">${escapeHtml(option.description)}</span>
    </label>
  `;
}

function renderBanner(): string {
  if (!state.banner) {
    return '';
  }

  return `<div class="banner banner-${state.banner.status}">${escapeHtml(state.banner.message)}</div>`;
}

function renderFieldError(error: string | undefined): string {
  return error ? `<div class="field-error">${escapeHtml(error)}</div>` : '';
}

function render(): void {
  const root = getRoot();
  if (!root) {
    return;
  }

  const errors = validateForm(state.form);
  const saveDisabled = Object.keys(errors).length > 0 || Boolean(state.busyAction);
  const showPasswordField = state.form.passwordMode === 'set';

  root.innerHTML = `
    <style>
      :root {
        color-scheme: light dark;
        --panel-border: color-mix(in srgb, var(--vscode-editorWidget-border, #3a3a3a) 65%, transparent);
        --panel-fill: color-mix(in srgb, var(--vscode-editor-background, #111827) 92%, #0b1824 8%);
        --panel-fill-soft: color-mix(in srgb, var(--vscode-editor-background, #111827) 86%, #143349 14%);
        --accent: #0f9d8f;
        --accent-strong: #0b7f74;
        --accent-soft: color-mix(in srgb, var(--accent) 22%, transparent);
        --danger-soft: color-mix(in srgb, var(--vscode-errorForeground, #e5534b) 18%, transparent);
        --success-soft: color-mix(in srgb, #2f9e44 18%, transparent);
        --text-strong: var(--vscode-foreground, #e5e7eb);
        --text-muted: var(--vscode-descriptionForeground, #9ca3af);
        --input-fill: color-mix(in srgb, var(--vscode-input-background, #1f2937) 90%, #081018 10%);
        --shadow: 0 24px 70px rgba(0, 0, 0, 0.22);
        --radius-xl: 22px;
        --radius-lg: 16px;
        --radius-md: 12px;
      }

      * {
        box-sizing: border-box;
      }

      body {
        margin: 0;
        min-height: 100vh;
        background:
          radial-gradient(circle at top left, color-mix(in srgb, var(--accent) 15%, transparent) 0, transparent 38%),
          linear-gradient(180deg, color-mix(in srgb, var(--vscode-editor-background, #111827) 95%, #04121b 5%) 0%, var(--vscode-editor-background, #111827) 100%);
        color: var(--text-strong);
        font: 13px/1.45 var(--vscode-font-family, "SF Pro Text", "Segoe UI", sans-serif);
      }

      .page {
        max-width: 1120px;
        margin: 0 auto;
        padding: 28px;
      }

      .shell {
        display: grid;
        grid-template-columns: minmax(0, 1.45fr) minmax(280px, 0.8fr);
        gap: 20px;
      }

      .panel,
      .sidebar {
        background: linear-gradient(180deg, var(--panel-fill) 0%, var(--panel-fill-soft) 100%);
        border: 1px solid var(--panel-border);
        border-radius: var(--radius-xl);
        box-shadow: var(--shadow);
        overflow: hidden;
      }

      .panel {
        padding: 24px;
      }

      .sidebar {
        padding: 22px;
        position: sticky;
        top: 24px;
        height: fit-content;
      }

      .eyebrow {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 6px 12px;
        border-radius: 999px;
        background: var(--accent-soft);
        color: var(--accent);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.08em;
        text-transform: uppercase;
      }

      h1 {
        margin: 14px 0 10px;
        font-size: 28px;
        line-height: 1.1;
      }

      .lead,
      .sidebar-copy,
      .hint,
      .option-copy,
      .field-hint {
        color: var(--text-muted);
      }

      .banner {
        margin: 18px 0 0;
        padding: 12px 14px;
        border-radius: var(--radius-md);
        border: 1px solid transparent;
      }

      .banner-running {
        background: var(--accent-soft);
        border-color: color-mix(in srgb, var(--accent) 45%, transparent);
      }

      .banner-success {
        background: var(--success-soft);
        border-color: color-mix(in srgb, #2f9e44 45%, transparent);
      }

      .banner-error {
        background: var(--danger-soft);
        border-color: color-mix(in srgb, var(--vscode-errorForeground, #e5534b) 45%, transparent);
      }

      .form-grid {
        margin-top: 24px;
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 16px;
      }

      .field,
      .field-span-2 {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .field-span-2 {
        grid-column: 1 / -1;
      }

      .label-row {
        display: flex;
        justify-content: space-between;
        gap: 12px;
        align-items: baseline;
      }

      label {
        font-weight: 600;
      }

      input,
      textarea,
      select {
        width: 100%;
        border: 1px solid color-mix(in srgb, var(--panel-border) 80%, transparent);
        border-radius: var(--radius-md);
        background: var(--input-fill);
        color: var(--text-strong);
        padding: 11px 12px;
        font: inherit;
        outline: none;
        transition: border-color 0.15s ease, box-shadow 0.15s ease, transform 0.15s ease;
      }

      textarea {
        min-height: 122px;
        resize: vertical;
      }

      input:focus,
      textarea:focus,
      select:focus {
        border-color: color-mix(in srgb, var(--accent) 75%, white 8%);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent);
      }

      .checkbox {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        padding: 12px 14px;
        border-radius: var(--radius-md);
        border: 1px solid var(--panel-border);
        background: color-mix(in srgb, var(--panel-fill) 70%, transparent);
        font-weight: 600;
      }

      .checkbox input {
        width: auto;
        margin: 0;
      }

      .field-error {
        color: var(--vscode-errorForeground, #e5534b);
        font-size: 12px;
      }

      .password-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
        gap: 12px;
      }

      .option-tile {
        display: grid;
        gap: 6px;
        padding: 14px;
        border: 1px solid var(--panel-border);
        border-radius: var(--radius-md);
        background: color-mix(in srgb, var(--panel-fill) 78%, transparent);
        cursor: pointer;
      }

      .option-tile:has(input:checked) {
        border-color: color-mix(in srgb, var(--accent) 68%, transparent);
        box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 45%, transparent);
        background: color-mix(in srgb, var(--accent) 10%, var(--panel-fill) 90%);
      }

      .option-tile input {
        width: auto;
        margin: 0;
      }

      .option-title {
        font-weight: 700;
      }

      .advanced-toggle {
        margin-top: 8px;
        padding: 0;
        border: none;
        background: none;
        color: var(--accent);
        font: inherit;
        font-weight: 700;
        cursor: pointer;
        text-align: left;
      }

      .actions {
        margin-top: 26px;
        display: flex;
        flex-wrap: wrap;
        gap: 12px;
        align-items: center;
      }

      .button {
        border: 1px solid transparent;
        border-radius: 999px;
        padding: 11px 16px;
        font: inherit;
        font-weight: 700;
        cursor: pointer;
      }

      .button:disabled {
        cursor: not-allowed;
        opacity: 0.6;
      }

      .button-primary {
        background: linear-gradient(135deg, var(--accent) 0%, #34b7ab 100%);
        color: #03211e;
      }

      .button-secondary {
        background: transparent;
        color: var(--text-strong);
        border-color: var(--panel-border);
      }

      .button-ghost {
        background: transparent;
        color: var(--accent);
        border-color: color-mix(in srgb, var(--accent) 28%, transparent);
      }

      .sidebar h2 {
        margin: 0 0 10px;
        font-size: 18px;
      }

      .sidebar-list {
        margin: 18px 0 0;
        padding: 0;
        list-style: none;
        display: grid;
        gap: 12px;
      }

      .sidebar-item {
        padding: 14px;
        border-radius: var(--radius-md);
        border: 1px solid var(--panel-border);
        background: color-mix(in srgb, var(--panel-fill) 72%, transparent);
      }

      .sidebar-item strong {
        display: block;
        margin-bottom: 4px;
      }

      .field-hint {
        font-size: 12px;
      }

      @media (max-width: 900px) {
        .page {
          padding: 16px;
        }

        .shell {
          grid-template-columns: 1fr;
        }

        .sidebar {
          position: static;
        }

        .form-grid {
          grid-template-columns: 1fr;
        }

        .field-span-2 {
          grid-column: auto;
        }
      }
    </style>
    <div class="page">
      <div class="shell">
        <section class="panel">
          <div class="eyebrow">Phase 1 Trino Connection</div>
          <h1>${escapeHtml(state.title)}</h1>
          <div class="lead">${escapeHtml(state.description)}</div>
          ${renderBanner()}
          <div class="form-grid">
            <div class="field-span-2">
              <div class="label-row">
                <label for="driver">Driver</label>
                <span class="field-hint">Locked to Trino for Phase 1</span>
              </div>
              <select id="driver" ${state.driverLocked ? 'disabled' : ''}>
                <option value="trino" selected>${escapeHtml(state.driverLabel)}</option>
              </select>
            </div>

            <div class="field">
              <label for="name">Connection name</label>
              <input id="name" type="text" value="${escapeHtml(state.form.name)}" placeholder="Warehouse Cluster" />
              ${renderFieldError(errors.name)}
            </div>

            <div class="field">
              <label for="host">Host</label>
              <input id="host" type="text" value="${escapeHtml(state.form.host)}" placeholder="trino.example.com" />
              ${renderFieldError(errors.host)}
            </div>

            <div class="field">
              <label for="port">Port</label>
              <input id="port" type="number" min="1" max="65535" value="${escapeHtml(state.form.port)}" />
              ${renderFieldError(errors.port)}
            </div>

            <div class="field">
              <label for="user">User</label>
              <input id="user" type="text" value="${escapeHtml(state.form.user)}" placeholder="analytics" />
            </div>

            <div class="field">
              <label for="catalog">Default catalog</label>
              <input id="catalog" type="text" value="${escapeHtml(state.form.catalog)}" placeholder="system" />
            </div>

            <div class="field">
              <label for="schema">Default schema</label>
              <input id="schema" type="text" value="${escapeHtml(state.form.schema)}" placeholder="information_schema" />
            </div>

            <div class="field-span-2">
              <label class="checkbox" for="ssl">
                <input id="ssl" type="checkbox" ${state.form.ssl ? 'checked' : ''} />
                Use HTTPS / SSL
              </label>
            </div>

            <div class="field-span-2">
              <div class="label-row">
                <label>Password handling</label>
                <span class="field-hint">Passwords stay in VS Code SecretStorage</span>
              </div>
              <div class="password-grid">
                ${state.passwordOptions.map(passwordOptionMarkup).join('')}
              </div>
            </div>

            ${showPasswordField ? `
            <div class="field-span-2">
              <label for="password">Password</label>
              <input id="password" type="password" value="${escapeHtml(state.form.password)}" placeholder="Stored securely" />
              ${renderFieldError(errors.password)}
            </div>
            ` : ''}

            <div class="field-span-2">
              <button id="advancedToggle" class="advanced-toggle" type="button">
                ${state.advancedExpanded ? 'Hide' : 'Show'} advanced settings
              </button>
            </div>

            ${state.advancedExpanded ? `
            <div class="field">
              <label for="timeoutSeconds">Timeout (seconds)</label>
              <input id="timeoutSeconds" type="number" min="0" value="${escapeHtml(state.form.timeoutSeconds)}" placeholder="300" />
              <div class="field-hint">Overrides the query timeout for this connection.</div>
              ${renderFieldError(errors.timeoutSeconds)}
            </div>

            <div class="field"></div>

            <div class="field">
              <label for="headers">Advanced headers</label>
              <textarea id="headers" placeholder="X-Trino-Client-Info=dbeagle">${escapeHtml(state.form.headers)}</textarea>
              <div class="field-hint">One header per line in <code>key=value</code> format.</div>
              ${renderFieldError(errors.headers)}
            </div>

            <div class="field">
              <label for="properties">Session properties</label>
              <textarea id="properties" placeholder="query_max_run_time=5m">${escapeHtml(state.form.properties)}</textarea>
              <div class="field-hint">One property per line in <code>key=value</code> format.</div>
              ${renderFieldError(errors.properties)}
            </div>
            ` : ''}
          </div>

          <div class="actions">
            <button id="testButton" class="button button-ghost" type="button" ${state.busyAction ? 'disabled' : ''}>
              ${isBusy('test') ? 'Testing...' : escapeHtml(state.labels.test)}
            </button>
            <button id="saveButton" class="${actionButtonClass('save')}" type="button" ${saveDisabled ? 'disabled' : ''}>
              ${isBusy('save') ? 'Saving...' : escapeHtml(state.labels.save)}
            </button>
            <button id="saveAndConnectButton" class="${actionButtonClass('saveAndConnect')}" type="button" ${saveDisabled ? 'disabled' : ''}>
              ${isBusy('saveAndConnect') ? 'Connecting...' : escapeHtml(state.labels.saveAndConnect)}
            </button>
          </div>
        </section>

        <aside class="sidebar">
          <div class="eyebrow">Connection Notes</div>
          <h2>What this phase supports</h2>
          <div class="sidebar-copy">
            The form is intentionally scoped to Trino for Phase 1 while still exposing the advanced knobs we already store in settings.
          </div>
          <ul class="sidebar-list">
            <li class="sidebar-item">
              <strong>Safe by default</strong>
              The form always tests before it saves, so bad settings do not get persisted accidentally.
            </li>
            <li class="sidebar-item">
              <strong>Passwords stay separate</strong>
              The password itself never lives in workspace settings. DBeagle stores it in SecretStorage.
            </li>
            <li class="sidebar-item">
              <strong>Advanced knobs included</strong>
              Custom headers, session properties, and timeout overrides are available without dropping back to raw settings.
            </li>
          </ul>
        </aside>
      </div>
    </div>
  `;

  bindEvents();
}

function readTextValue(id: string): string {
  const element = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
  return element?.value ?? '';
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
      updateFormValue(key, readTextValue(id));
    });
  }

  const ssl = document.getElementById('ssl') as HTMLInputElement | null;
  ssl?.addEventListener('change', () => {
    updateFormValue('ssl', Boolean(ssl.checked));
  });

  document.querySelectorAll<HTMLInputElement>('input[name="passwordMode"]').forEach((option) => {
    option.addEventListener('change', () => {
      if (isPasswordMode(option.value)) {
        updateFormValue('passwordMode', option.value);
      }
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
  const nextBanner: BannerState | undefined =
    action === 'test'
      ? {
          action,
          status: 'running',
          message: 'Testing connection settings...',
        }
      : undefined;

  setState({
    ...state,
    busyAction: action,
    banner: nextBanner,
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
