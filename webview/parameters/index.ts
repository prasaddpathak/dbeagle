import type { QueryParametersOutboundMessage, QueryParametersViewParameter, QueryParametersViewState } from '../../src/query/parameterProtocol';

declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void };
  }
}

const vscode = window.acquireVsCodeApi?.();
const root = document.getElementById('app');

let currentState: QueryParametersViewState = {
  kind: 'noEditor',
  title: 'No SQL editor',
  description: 'Open a SQL file to edit query parameters.',
  hint: '',
};
let eventsBound = false;

function postMessage(message: unknown): void {
  vscode?.postMessage(message);
}

function render(): void {
  if (!root) {
    return;
  }

  const focusSnapshot = captureFocusSnapshot();
  root.innerHTML = renderState(currentState);
  restoreFocusSnapshot(focusSnapshot);
  bindEvents();
}

function bindEvents(): void {
  if (!root || eventsBound) {
    return;
  }

  eventsBound = true;

  root.addEventListener('input', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) {
      return;
    }

    const name = target.dataset.parameterName;
    if (!name || target.dataset.parameterField !== 'rawValue') {
      return;
    }

    postMessage({
      type: 'updateParameter',
      name,
      rawValue: target.value,
    });
  });

  root.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLSelectElement)) {
      return;
    }

    const name = target.dataset.parameterName;
    const field = target.dataset.parameterField;
    if (!name || !field) {
      return;
    }

    if (field === 'type') {
      postMessage({
        type: 'updateParameter',
        name,
        valueType: target.value,
      });
      return;
    }

    if (field === 'rawValue') {
      postMessage({
        type: 'updateParameter',
        name,
        rawValue: target.value,
      });
    }
  });
}

function renderState(state: QueryParametersViewState): string {
  return `
    <style>${styles}</style>
    <main class="view">
      ${state.kind === 'parameters' ? renderParametersState(state) : renderEmptyState(state)}
    </main>
  `;
}

function renderEmptyState(state: Exclude<QueryParametersViewState, { kind: 'parameters' }>): string {
  return `
    <section class="empty-state">
      <p class="empty-title">${escapeHtml(state.title)}</p>
      <p class="empty-message">${escapeHtml(state.description)}</p>
      ${state.documentLabel ? `<p class="meta-line">${escapeHtml(state.documentLabel)}</p>` : ''}
      ${state.selectionUsed ? '<p class="meta-line">Selection scope</p>' : ''}
      ${state.hint ? `<p class="hint">${escapeHtml(state.hint)}</p>` : ''}
    </section>
  `;
}

function renderParametersState(state: Extract<QueryParametersViewState, { kind: 'parameters' }>): string {
  return `
    <section class="meta-strip" aria-label="Active parameter scope">
      <span class="meta-file" title="${escapeHtml(state.documentLabel)}">${escapeHtml(state.documentLabel)}</span>
      <span class="meta-separator">•</span>
      <span>${state.selectionUsed ? 'Selection' : 'File'} scope</span>
    </section>
    <section class="parameter-list" role="list">
      ${state.parameters.map(renderParameterRow).join('')}
    </section>
  `;
}

function renderParameterRow(parameter: QueryParametersViewParameter): string {
  const domId = toDomId(parameter.name);
  const hasError = parameter.validationMessage !== undefined;
  return `
    <div class="parameter-row ${hasError ? 'parameter-row-error' : ''}" role="listitem">
      <div class="parameter-header">
        <label class="parameter-label" for="param-value-${domId}" title="${escapeHtml(parameter.placeholder)}">
          <code>${escapeHtml(parameter.placeholder)}</code>
        </label>
        ${parameter.occurrenceCount > 1 ? `<span class="occurrence-badge">${parameter.occurrenceCount}x</span>` : ''}
      </div>
      <div class="parameter-controls">
        <div class="value-cell">
          ${renderValueField(parameter, domId)}
        </div>
        <div class="type-cell">
          <select
            id="param-type-${domId}"
            class="type-select"
            data-parameter-name="${escapeHtml(parameter.name)}"
            data-parameter-field="type"
            aria-label="Type for ${escapeHtml(parameter.placeholder)}"
          >
          ${renderTypeOption(parameter.valueType, 'string', 'Text')}
          ${renderTypeOption(parameter.valueType, 'number', 'Number')}
          ${renderTypeOption(parameter.valueType, 'boolean', 'Bool')}
          ${renderTypeOption(parameter.valueType, 'rawSql', 'Raw')}
          </select>
        </div>
      </div>
      ${parameter.valueType === 'rawSql' ? '<div class="parameter-note">Unsafe: inserted verbatim with no escaping.</div>' : ''}
      ${parameter.validationMessage ? `<div class="error-text">${escapeHtml(parameter.validationMessage)}</div>` : ''}
    </div>
  `;
}

function renderValueField(parameter: QueryParametersViewParameter, domId: string): string {
  if (parameter.valueType === 'boolean') {
    return `
      <select
        id="param-value-${domId}"
        data-parameter-name="${escapeHtml(parameter.name)}"
        data-parameter-field="rawValue"
        aria-label="Value for ${escapeHtml(parameter.placeholder)}"
      >
        <option value="" ${parameter.rawValue.length === 0 ? 'selected' : ''}>Value</option>
        <option value="TRUE" ${parameter.rawValue === 'TRUE' ? 'selected' : ''}>TRUE</option>
        <option value="FALSE" ${parameter.rawValue === 'FALSE' ? 'selected' : ''}>FALSE</option>
      </select>
    `;
  }

  return `
    <input
      id="param-value-${domId}"
      data-parameter-name="${escapeHtml(parameter.name)}"
      data-parameter-field="rawValue"
      type="text"
      spellcheck="false"
      autocomplete="off"
      ${parameter.valueType === 'null' ? 'disabled' : ''}
      value="${escapeHtml(parameter.valueType === 'null' ? 'NULL' : parameter.rawValue)}"
      placeholder="${escapeHtml(getValuePlaceholder(parameter))}"
      aria-label="Value for ${escapeHtml(parameter.placeholder)}"
    />
  `;
}

function renderTypeOption(currentValue: QueryParametersViewParameter['valueType'], optionValue: string, label: string): string {
  return `<option value="${optionValue}" ${currentValue === optionValue ? 'selected' : ''}>${label}</option>`;
}

function getValuePlaceholder(parameter: QueryParametersViewParameter): string {
  switch (parameter.valueType) {
    case 'number':
      return 'Number';
    case 'rawSql':
      return 'Raw SQL';
    case 'null':
      return 'NULL';
    default:
      return 'Value';
  }
}

function captureFocusSnapshot(): {
  readonly id?: string;
  readonly selectionStart?: number;
  readonly selectionEnd?: number;
} {
  const activeElement = document.activeElement;
  if (!(activeElement instanceof HTMLInputElement) && !(activeElement instanceof HTMLSelectElement)) {
    return {};
  }

  return {
    id: activeElement.id,
    selectionStart: activeElement instanceof HTMLInputElement ? activeElement.selectionStart ?? undefined : undefined,
    selectionEnd: activeElement instanceof HTMLInputElement ? activeElement.selectionEnd ?? undefined : undefined,
  };
}

function restoreFocusSnapshot(snapshot: {
  readonly id?: string;
  readonly selectionStart?: number;
  readonly selectionEnd?: number;
}): void {
  if (!snapshot.id) {
    return;
  }

  const target = document.getElementById(snapshot.id);
  if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLSelectElement)) {
    return;
  }

  target.focus();
  if (
    snapshot.selectionStart !== undefined &&
    snapshot.selectionEnd !== undefined &&
    target instanceof HTMLInputElement
  ) {
    target.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd);
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;');
}

function toDomId(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9_-]/g, '-');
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
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    color: var(--vscode-foreground);
    font: 13px/1.4 var(--vscode-font-family, sans-serif);
  }

  button,
  input,
  select {
    font: inherit;
  }

  code {
    font-family: var(--vscode-editor-font-family, ui-monospace, monospace);
  }

  .view {
    display: grid;
    gap: 10px;
    padding: 10px 12px 12px;
  }

  .meta-strip,
  .empty-state {
    color: var(--vscode-descriptionForeground);
  }

  .meta-strip {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    font-size: 12px;
  }

  .meta-file {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .meta-separator {
    color: var(--vscode-descriptionForeground);
  }

  .parameter-list {
    display: grid;
    gap: 8px;
  }

  .parameter-row {
    display: grid;
    gap: 4px;
    padding: 6px 0 7px;
  }

  .parameter-row-error {
    padding-bottom: 5px;
  }

  .parameter-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }

  .parameter-controls {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 5.25rem;
    gap: 8px;
    align-items: center;
  }

  .parameter-label {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
    line-height: 1.2;
    letter-spacing: 0.01em;
    text-transform: none;
  }

  .parameter-label code {
    font-size: inherit;
  }

  .occurrence-badge {
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
    font-weight: 400;
  }

  .value-cell,
  .type-cell {
    min-width: 0;
  }

  input,
  select {
    width: 100%;
    min-width: 0;
    padding: 4px 6px;
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, var(--vscode-dropdown-border, var(--vscode-panel-border)));
    border-radius: 2px;
  }

  input:disabled {
    opacity: 0.8;
  }

  input:focus,
  select:focus {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: 0;
  }

  .error-text {
    padding-left: 1px;
    color: var(--vscode-errorForeground);
    font-size: 12px;
    line-height: 1.3;
    margin-top: -1px;
  }

  .parameter-note {
    padding-left: 1px;
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
    line-height: 1.3;
    margin-top: -1px;
  }

  .empty-state {
    display: grid;
    gap: 6px;
    padding-top: 2px;
  }

  .empty-state p {
    margin: 0;
  }

  .empty-title {
    color: var(--vscode-foreground);
    font-weight: 600;
  }

  .hint,
  .meta-line {
    font-size: 12px;
  }

  @media (max-width: 320px) {
    .parameter-controls {
      grid-template-columns: minmax(0, 1fr) 4.75rem;
      gap: 6px;
    }
  }
`;

window.addEventListener('message', (event: MessageEvent<QueryParametersOutboundMessage>) => {
  const message = event.data;
  if (!message || message.type !== 'state') {
    return;
  }

  currentState = message.state;
  render();
});

render();
postMessage({ type: 'ready' });

export {};
