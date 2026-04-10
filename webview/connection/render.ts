import type { ConnectionFormPasswordOption } from '../../src/connectionForm/protocol';
import type { AppState, FieldErrorKey } from './state';
import { escapeHtml } from './validation';

function renderBanner(state: AppState): string {
  if (!state.banner) {
    return '';
  }

  return `<div class="banner banner-${state.banner.status}" role="status">${escapeHtml(state.banner.message)}</div>`;
}

function renderFieldError(key: FieldErrorKey): string {
  return `<div id="error-${key}" class="field-error" hidden></div>`;
}

function renderPasswordOption(state: AppState, option: ConnectionFormPasswordOption): string {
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

const styles = `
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
`;

export function renderApp(state: AppState): string {
  const showPasswordField = state.form.passwordMode === 'set';

  return `
    <style>${styles}</style>
    <div class="page">
      <div class="panel">
        <div class="header">
          <h1>${escapeHtml(state.title)}</h1>
          <p class="description">${escapeHtml(state.description)}</p>
        </div>
        ${renderBanner(state)}

        <section class="section">
          <h2>Connection</h2>
          <div class="form-grid">
            <div class="field span-2">
              <label for="driver">Driver</label>
              <select id="driver" ${state.driverLocked ? 'disabled' : ''}>
                ${state.driverOptions
                  .map((option) => `
                    <option value="${escapeHtml(option.value)}" ${option.value === state.form.driver ? 'selected' : ''}>
                      ${escapeHtml(option.label)}
                    </option>
                  `)
                  .join('')}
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

            ${state.fields.catalog.visible
              ? `
                <div class="field">
                  <label for="catalog">${escapeHtml(state.fields.catalog.label)}</label>
                  <input id="catalog" type="text" value="${escapeHtml(state.form.catalog)}" autocomplete="off" />
                </div>
              `
              : ''}

            ${state.fields.schema.visible
              ? `
                <div class="field">
                  <label for="schema">${escapeHtml(state.fields.schema.label)}</label>
                  <input id="schema" type="text" value="${escapeHtml(state.form.schema)}" autocomplete="off" />
                </div>
              `
              : ''}

            <div class="field span-2">
              <label for="ssl">Transport</label>
              <label class="checkbox-row">
                <input id="ssl" type="checkbox" ${state.form.ssl ? 'checked' : ''} />
                <span>${escapeHtml(state.fields.sslLabel)}</span>
              </label>
            </div>
          </div>
        </section>

        <section class="section">
          <h2>Authentication</h2>
          <div class="radio-list">
            ${state.passwordOptions.map((option) => renderPasswordOption(state, option)).join('')}
          </div>
          ${showPasswordField
            ? `
            <div class="form-grid" style="margin-top: 16px;">
              <div class="field span-2">
                <label for="password">Password</label>
                <input id="password" type="password" value="${escapeHtml(state.form.password)}" />
                ${renderFieldError('password')}
              </div>
            </div>
          `
            : ''}
        </section>

        <section class="section">
          <button id="advancedToggle" class="link-button" type="button">
            ${state.advancedExpanded ? 'Hide advanced settings' : 'Show advanced settings'}
          </button>
          ${state.advancedExpanded
            ? `
            <div class="form-grid" style="margin-top: 16px;">
              <div class="field">
                <label for="timeoutSeconds">Timeout (seconds)</label>
                <input id="timeoutSeconds" type="number" min="0" value="${escapeHtml(state.form.timeoutSeconds)}" />
                ${renderFieldError('timeoutSeconds')}
              </div>

              ${state.fields.maxPoolSize.visible
                ? `
                  <div class="field">
                    <label for="maxPoolSize">${escapeHtml(state.fields.maxPoolSize.label)}</label>
                    <input id="maxPoolSize" type="number" min="1" value="${escapeHtml(state.form.maxPoolSize)}" />
                    ${state.fields.maxPoolSize.helpText ? `<div class="field-help">${escapeHtml(state.fields.maxPoolSize.helpText)}</div>` : ''}
                    ${renderFieldError('maxPoolSize')}
                  </div>
                `
                : '<div class="field"></div>'}

              ${state.fields.trustServerCertificate.visible
                ? `
                  <div class="field span-2">
                    <label class="checkbox-row">
                      <input id="trustServerCertificate" type="checkbox" ${state.form.trustServerCertificate ? 'checked' : ''} />
                      <span>${escapeHtml(state.fields.trustServerCertificate.label)}</span>
                    </label>
                    ${state.fields.trustServerCertificate.helpText ? `<div class="field-help">${escapeHtml(state.fields.trustServerCertificate.helpText)}</div>` : ''}
                  </div>
                `
                : ''}

              ${state.fields.headers.visible
                ? `
                  <div class="field">
                    <label for="headers">${escapeHtml(state.fields.headers.label)}</label>
                    <textarea id="headers" spellcheck="false">${escapeHtml(state.form.headers)}</textarea>
                    ${state.fields.headers.helpText ? `<div class="field-help">${escapeHtml(state.fields.headers.helpText)}</div>` : ''}
                    ${renderFieldError('headers')}
                  </div>
                `
                : ''}

              ${state.fields.properties.visible
                ? `
                  <div class="field">
                    <label for="properties">${escapeHtml(state.fields.properties.label)}</label>
                    <textarea id="properties" spellcheck="false">${escapeHtml(state.form.properties)}</textarea>
                    ${state.fields.properties.helpText ? `<div class="field-help">${escapeHtml(state.fields.properties.helpText)}</div>` : ''}
                    ${renderFieldError('properties')}
                  </div>
                `
                : ''}
            </div>
          `
            : ''}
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
}
