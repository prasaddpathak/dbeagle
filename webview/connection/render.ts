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

function renderDriverOption(state: AppState, option: AppState['driverOptions'][number]): string {
  const checked = option.value === state.form.driver ? 'checked' : '';
  const disabled = state.driverLocked || option.disabled ? 'disabled' : '';
  const selectedClass = option.value === state.form.driver ? ' is-selected' : '';
  const disabledClass = option.disabled ? ' is-disabled' : '';

  return `
    <label class="driver-card${selectedClass}${disabledClass}">
      <span class="driver-card-body">
        ${option.iconUri ? `<img class="driver-icon" src="${escapeHtml(option.iconUri)}" alt="" />` : ''}
        <span class="driver-copy">
          <span class="driver-title">${escapeHtml(option.label)}</span>
          ${option.disabled ? '<span class="driver-note">Coming soon</span>' : ''}
        </span>
        <input type="radio" name="driver" value="${escapeHtml(option.value)}" ${checked} ${disabled} />
      </span>
    </label>
  `;
}

const styles = `
  :root {
    color-scheme: light dark;
    --good: var(--vscode-testing-iconPassed, #89d185);
    --good-bg: color-mix(in srgb, var(--good) 14%, transparent);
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
    max-width: 1120px;
    margin: 0 auto;
    padding: 16px 20px;
  }

  .panel {
    border: 1px solid var(--vscode-panel-border, var(--vscode-editorWidget-border));
    border-radius: 6px;
    background: var(--vscode-editor-background);
    padding: 18px 20px;
  }

  .header {
    margin-bottom: 16px;
  }

  .header h1 {
    margin: 0;
    font-size: 24px;
    font-weight: 600;
    line-height: 1.2;
  }

  .description {
    margin: 4px 0 0;
    color: var(--vscode-descriptionForeground);
  }

  .banner {
    margin-bottom: 16px;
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
    border-color: var(--good);
    background: var(--good-bg);
  }

  .banner-error {
    border-color: var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground));
    background: var(--vscode-inputValidation-errorBackground, transparent);
  }

  .section {
    margin-top: 16px;
    padding-top: 16px;
    border-top: 1px solid var(--vscode-panel-border, var(--vscode-editorWidget-border));
  }

  .section:first-of-type {
    margin-top: 0;
    padding-top: 0;
    border-top: none;
  }

  .section h2 {
    margin: 0 0 10px;
    font-size: 13px;
    font-weight: 600;
  }

  .section-copy {
    margin: 0 0 12px;
    color: var(--vscode-descriptionForeground);
  }

  .driver-grid {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 12px;
  }

  .driver-card {
    display: block;
    min-height: 176px;
    padding: 14px 12px 12px;
    border: 1px solid var(--vscode-input-border, var(--vscode-editorWidget-border));
    border-radius: 4px;
    background: var(--vscode-input-background);
    cursor: pointer;
  }

  .driver-card:hover {
    background: var(--vscode-list-hoverBackground, var(--vscode-input-background));
  }

  .driver-card.is-selected {
    border-color: var(--vscode-focusBorder);
    background: var(--vscode-list-activeSelectionBackground, var(--vscode-input-background));
  }

  .driver-card.is-disabled {
    opacity: 0.72;
    cursor: default;
  }

  .driver-card input {
    margin: 0;
  }

  .driver-card-body {
    display: grid;
    grid-template-rows: auto auto 1fr;
    gap: 10px;
    justify-items: center;
    align-items: start;
    min-height: 100%;
  }

  .driver-icon {
    width: 60px;
    height: 60px;
    object-fit: contain;
  }

  .driver-copy {
    text-align: center;
    display: grid;
    gap: 4px;
  }

  .driver-title {
    font-weight: 600;
  }

  .driver-note {
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
  }

  .form-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px 16px;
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

  .field input:not([type="checkbox"]):not([type="radio"]),
  .field textarea {
    width: 100%;
    padding: 6px 8px;
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, var(--vscode-editorWidget-border));
    border-radius: 2px;
  }

  .field textarea {
    min-height: 84px;
    resize: vertical;
  }

  .field input:not([type="checkbox"]):not([type="radio"]):focus,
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
    gap: 8px;
    min-height: 28px;
    cursor: pointer;
  }

  .checkbox-row input {
    width: auto;
    margin: 0;
    padding: 0;
    flex: 0 0 auto;
  }

  .password-meta {
    display: grid;
    gap: 6px;
    margin-top: 6px;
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
    margin-top: 20px;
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

  @media (max-width: 1220px) {
    .driver-grid {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
  }

  @media (max-width: 1040px) {
    .driver-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  @media (max-width: 860px) {
    .page {
      padding: 12px;
    }

    .panel {
      padding: 14px;
    }

    .form-grid {
      grid-template-columns: 1fr;
    }

    .field.span-2 {
      grid-column: auto;
    }
  }

  @media (max-width: 640px) {
    .driver-grid {
      grid-template-columns: 1fr;
    }
  }

  @media (max-width: 640px) {
    .driver-grid {
      grid-template-columns: 1fr;
    }
  }
`;

export function renderApp(state: AppState): string {
  const hasSelectedDriver = state.form.driver.length > 0;
  const removeStoredPassword =
    state.hasStoredPassword && state.form.passwordMode === 'clear' && state.form.password.trim().length === 0;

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
          <h2>Driver</h2>
          <p class="section-copy">Choose a database driver to reveal the connection fields.</p>
          <div class="driver-grid">
            ${state.driverOptions.map((option) => renderDriverOption(state, option)).join('')}
          </div>
          ${renderFieldError('driver')}
        </section>

        ${hasSelectedDriver
          ? `
            <section class="section">
              <h2>Connection</h2>
              <div class="form-grid">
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
              </div>
            </section>

            <section class="section">
              <h2>Authentication</h2>
              <div class="form-grid">
                <div class="field">
                  <label for="user">User</label>
                  <input id="user" type="text" value="${escapeHtml(state.form.user)}" autocomplete="off" />
                </div>

                <div class="field">
                  <label for="password">Password</label>
                  <input
                    id="password"
                    type="password"
                    value="${escapeHtml(state.form.password)}"
                    placeholder="${escapeHtml(state.hasStoredPassword ? 'Leave blank to keep the saved password' : 'Optional')}"
                    autocomplete="off"
                  />
                  <div class="password-meta">
                    <div class="field-help">
                      ${escapeHtml(
                        state.hasStoredPassword
                          ? 'Leave the password empty to keep the existing SecretStorage value.'
                          : 'Leave the password empty to save this connection without a password.',
                      )}
                    </div>
                    ${state.hasStoredPassword
                      ? `
                        <label class="checkbox-row">
                          <input id="removeStoredPassword" type="checkbox" ${removeStoredPassword ? 'checked' : ''} />
                          <span>Remove the stored password</span>
                        </label>
                      `
                      : ''}
                  </div>
                </div>
              </div>
            </section>

            <section class="section">
              <button id="advancedToggle" class="link-button" type="button">
                ${state.advancedExpanded ? 'Hide advanced settings' : 'Show advanced settings'}
              </button>
              ${state.advancedExpanded
                ? `
                  <div class="form-grid" style="margin-top: 14px;">
                    <div class="field">
                      <label class="checkbox-row">
                        <input id="ssl" type="checkbox" ${state.form.ssl ? 'checked' : ''} />
                        <span>${escapeHtml(state.fields.sslLabel)}</span>
                      </label>
                    </div>

                    ${state.fields.verifyServerCertificate.visible
                      ? `
                        <div class="field">
                          <label class="checkbox-row">
                            <input id="verifyServerCertificate" type="checkbox" ${state.form.verifyServerCertificate ? 'checked' : ''} />
                            <span>${escapeHtml(state.fields.verifyServerCertificate.label)}</span>
                          </label>
                          ${state.fields.verifyServerCertificate.helpText ? `<div class="field-help">${escapeHtml(state.fields.verifyServerCertificate.helpText)}</div>` : ''}
                        </div>
                      `
                      : state.fields.trustServerCertificate.visible
                        ? `
                          <div class="field">
                            <label class="checkbox-row">
                              <input id="trustServerCertificate" type="checkbox" ${state.form.trustServerCertificate ? 'checked' : ''} />
                              <span>${escapeHtml(state.fields.trustServerCertificate.label)}</span>
                            </label>
                            ${state.fields.trustServerCertificate.helpText ? `<div class="field-help">${escapeHtml(state.fields.trustServerCertificate.helpText)}</div>` : ''}
                          </div>
                        `
                        : '<div class="field"></div>'}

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
          `
          : ''}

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
