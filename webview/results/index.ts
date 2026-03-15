declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void };
  }
}

interface ColumnMetadata {
  readonly name: string;
  readonly type?: string;
}

interface ResultSortState {
  readonly columnIndex: number;
  readonly direction: 'asc' | 'desc';
}

interface ResultFilterState {
  readonly columnIndex: number;
  readonly value: string;
}

interface ResultCellSelection {
  readonly rowIndex: number;
  readonly columnIndex: number;
}

interface ResultSessionViewModel {
  readonly id: string;
  readonly documentLabel: string;
  readonly connectionName: string;
  readonly sqlPreview: string;
  readonly statementType: string;
  readonly statementIndex: number;
  readonly totalStatements: number;
  readonly selectionUsed: boolean;
  readonly status: 'streaming' | 'success' | 'cancelled' | 'failed';
  readonly statusMessage: string;
  readonly errorMessage?: string;
  readonly queryId?: string;
  readonly executionTimeMs?: number;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly finalized: boolean;
  readonly canCancel: boolean;
  readonly canInteract: boolean;
  readonly pageIndex: number;
  readonly pageSize: number;
  readonly pageCount: number;
  readonly materializedRows: number;
  readonly visibleRows: number;
  readonly pageCountMaterialized: number;
  readonly pageAvailable: boolean;
  readonly searchQuery: string;
  readonly searchMatchCount?: number;
  readonly sort?: ResultSortState;
  readonly filters: readonly ResultFilterState[];
  readonly selectedCell?: ResultCellSelection;
  readonly columns: readonly ColumnMetadata[];
  readonly rows: readonly unknown[][];
}

interface ExtensionStateMessage {
  readonly type: 'state';
  readonly session?: ResultSessionViewModel;
  readonly mainView: boolean;
}

const vscode = window.acquireVsCodeApi?.();
const root = document.getElementById('app');

const filterTimers = new Map<number, number>();
const columnWidths = new Map<number, number>();

let currentState: ExtensionStateMessage = {
  type: 'state',
  mainView: document.body.dataset.mainView === 'true',
};
let pageDraft = '1';
let searchDraft = '';

function postMessage(message: unknown): void {
  vscode?.postMessage(message);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatValue(value: unknown): string {
  if (value === null) {
    return 'NULL';
  }

  if (value === undefined) {
    return '';
  }

  if (typeof value === 'object') {
    return JSON.stringify(value);
  }

  return String(value);
}

function formatDuration(milliseconds: number | undefined): string {
  if (milliseconds === undefined) {
    return 'Unknown';
  }

  if (milliseconds < 1000) {
    return `${milliseconds}ms`;
  }

  return `${(milliseconds / 1000).toFixed(2)}s`;
}

function highlightMatch(value: string, query: string): string {
  if (query.trim().length === 0) {
    return escapeHtml(value);
  }

  const haystack = value.toLowerCase();
  const needle = query.toLowerCase();
  const index = haystack.indexOf(needle);
  if (index < 0) {
    return escapeHtml(value);
  }

  const before = escapeHtml(value.slice(0, index));
  const match = escapeHtml(value.slice(index, index + query.length));
  const after = escapeHtml(value.slice(index + query.length));
  return `${before}<mark>${match}</mark>${after}`;
}

function getFilterValue(session: ResultSessionViewModel, columnIndex: number): string {
  return session.filters.find((filter) => filter.columnIndex === columnIndex)?.value ?? '';
}

function getColumnWidth(columnIndex: number): number {
  return columnWidths.get(columnIndex) ?? 180;
}

function renderStyles(): string {
  return `
    <style>
      :root {
        color-scheme: light dark;
        --bg: color-mix(in srgb, var(--vscode-editor-background) 88%, transparent);
        --panel: color-mix(in srgb, var(--vscode-sideBar-background) 82%, var(--vscode-editor-background));
        --muted: var(--vscode-descriptionForeground);
        --border: color-mix(in srgb, var(--vscode-panel-border) 70%, transparent);
        --accent: #d97706;
        --accent-soft: color-mix(in srgb, var(--accent) 18%, transparent);
        --good: #0f766e;
        --warn: #b45309;
        --danger: #b91c1c;
        --shadow: 0 14px 40px rgba(0, 0, 0, 0.12);
      }

      * {
        box-sizing: border-box;
      }

      html, body {
        margin: 0;
        padding: 0;
        height: 100%;
        background:
          radial-gradient(circle at top left, color-mix(in srgb, var(--accent) 18%, transparent), transparent 32%),
          linear-gradient(180deg, color-mix(in srgb, var(--vscode-editor-background) 92%, #5b3b11 8%), var(--vscode-editor-background));
        color: var(--vscode-foreground);
        font: 12px/1.45 "Avenir Next", "Segoe UI", sans-serif;
      }

      button, input {
        font: inherit;
      }

      button {
        border: 1px solid var(--border);
        border-radius: 999px;
        background: color-mix(in srgb, var(--panel) 88%, transparent);
        color: inherit;
        padding: 6px 10px;
        cursor: pointer;
      }

      button:hover:not(:disabled) {
        border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
      }

      button:disabled,
      input:disabled {
        opacity: 0.55;
        cursor: default;
      }

      input {
        width: 100%;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: color-mix(in srgb, var(--vscode-input-background) 90%, transparent);
        color: inherit;
        padding: 6px 8px;
      }

      .shell {
        display: grid;
        grid-template-rows: auto auto minmax(0, 1fr) auto;
        gap: 10px;
        height: 100%;
        padding: 14px;
      }

      .hero,
      .toolbar,
      .footer,
      .empty,
      .grid-card {
        background: color-mix(in srgb, var(--panel) 94%, transparent);
        border: 1px solid var(--border);
        border-radius: 18px;
        box-shadow: var(--shadow);
      }

      .hero {
        display: flex;
        justify-content: space-between;
        gap: 16px;
        padding: 14px 16px;
      }

      .hero h1,
      .empty h1 {
        margin: 0;
        font-size: 15px;
        letter-spacing: 0.02em;
      }

      .hero p,
      .empty p {
        margin: 6px 0 0;
        color: var(--muted);
      }

      .hero-meta,
      .toolbar,
      .footer {
        display: flex;
        align-items: center;
        gap: 10px;
        flex-wrap: wrap;
      }

      .toolbar,
      .footer {
        padding: 10px 12px;
      }

      .toolbar .grow,
      .footer .grow {
        flex: 1 1 auto;
      }

      .pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        border-radius: 999px;
        padding: 5px 10px;
        background: var(--accent-soft);
      }

      .pill.streaming { color: var(--warn); }
      .pill.success { color: var(--good); }
      .pill.failed, .pill.cancelled { color: var(--danger); }

      .dim {
        color: var(--muted);
      }

      .grid-card {
        min-height: 0;
        overflow: hidden;
        display: grid;
        grid-template-rows: auto minmax(0, 1fr);
      }

      .grid-scroll {
        overflow: auto;
      }

      table {
        width: max-content;
        min-width: 100%;
        border-collapse: collapse;
      }

      thead {
        position: sticky;
        top: 0;
        z-index: 1;
        background: color-mix(in srgb, var(--panel) 96%, transparent);
      }

      th,
      td {
        border-bottom: 1px solid color-mix(in srgb, var(--border) 60%, transparent);
        border-right: 1px solid color-mix(in srgb, var(--border) 36%, transparent);
        vertical-align: top;
      }

      th {
        min-width: 120px;
        padding: 0;
        font-weight: 600;
      }

      .row-num {
        position: sticky;
        left: 0;
        z-index: 2;
        min-width: 56px;
        text-align: right;
        padding: 8px 10px;
        background: color-mix(in srgb, var(--panel) 96%, transparent);
        color: var(--muted);
      }

      .header-cell {
        position: relative;
        display: grid;
        gap: 2px;
        padding: 8px 22px 8px 10px;
        cursor: pointer;
      }

      .header-name {
        display: flex;
        align-items: center;
        gap: 8px;
      }

      .header-type {
        color: var(--muted);
        font-size: 11px;
        font-weight: 500;
      }

      .header-sort {
        color: var(--accent);
        font-size: 11px;
      }

      .resize-handle {
        position: absolute;
        top: 0;
        right: 0;
        width: 8px;
        height: 100%;
        cursor: col-resize;
      }

      .filter-row td {
        padding: 6px;
        background: color-mix(in srgb, var(--panel) 92%, transparent);
      }

      .cell-button {
        width: 100%;
        border: 0;
        border-radius: 0;
        text-align: left;
        padding: 8px 10px;
        background: transparent;
        color: inherit;
        white-space: nowrap;
      }

      .cell-button.selected {
        background: color-mix(in srgb, var(--accent) 18%, transparent);
        outline: 1px solid color-mix(in srgb, var(--accent) 50%, transparent);
      }

      .cell-null {
        color: color-mix(in srgb, var(--muted) 78%, transparent);
        font-style: italic;
      }

      .empty,
      .grid-empty {
        display: grid;
        place-items: center;
        text-align: center;
      }

      .empty {
        height: 100%;
        padding: 28px;
      }

      .grid-empty {
        padding: 26px;
        color: var(--muted);
      }

      .footer input.page-input {
        width: 72px;
      }

      .mono {
        font-family: "SF Mono", "Cascadia Code", monospace;
      }

      mark {
        background: color-mix(in srgb, #facc15 48%, transparent);
        color: inherit;
        border-radius: 4px;
        padding: 0 1px;
      }
    </style>
  `;
}

function renderEmpty(mainView: boolean): string {
  return `
    ${renderStyles()}
    <section class="empty">
      <div>
        <h1>${mainView ? 'Result surface follows the active SQL editor' : 'Detached results panel'}</h1>
        <p>${mainView ? 'Run a DBeagle query to materialize rows here. Switch editors and this view follows the matching result state.' : 'This panel will stay pinned to the detached result session.'}</p>
      </div>
    </section>
  `;
}

function renderSession(session: ResultSessionViewModel, mainView: boolean): string {
  const statusClass = escapeHtml(session.status);
  const searchSummary =
    session.searchQuery.length > 0
      ? `${session.searchMatchCount ?? session.visibleRows} matching row${(session.searchMatchCount ?? session.visibleRows) === 1 ? '' : 's'}`
      : `${session.visibleRows} visible row${session.visibleRows === 1 ? '' : 's'}`;

  const columns = session.columns
    .map(
      (_column, index) => `
        <col style="width: ${getColumnWidth(index)}px" />
      `,
    )
    .join('');

  const headerCells = session.columns
    .map((column, index) => {
      const sortIcon =
        session.sort?.columnIndex === index
          ? session.sort.direction === 'asc'
            ? '&uarr;'
            : '&darr;'
          : '';

      return `
        <th>
          <div class="header-cell" data-action="sort" data-column="${index}" ${session.canInteract ? '' : 'aria-disabled="true"'}>
            <div class="header-name">
              <span>${escapeHtml(column.name)}</span>
              ${sortIcon ? `<span class="header-sort">${sortIcon}</span>` : ''}
            </div>
            <div class="header-type">${escapeHtml(column.type ?? 'unknown')}</div>
            <span class="resize-handle" data-resize-column="${index}"></span>
          </div>
        </th>
      `;
    })
    .join('');

  const filterCells = session.columns
    .map(
      (column, index) => `
        <td>
          <input
            type="text"
            data-filter-column="${index}"
            value="${escapeHtml(getFilterValue(session, index))}"
            placeholder="Filter ${escapeHtml(column.name)}"
            ${session.canInteract ? '' : 'disabled'}
          />
        </td>
      `,
    )
    .join('');

  const rowCells =
    session.rows.length === 0
      ? `
        <tr>
          <td class="grid-empty" colspan="${session.columns.length + 1}">
            ${session.pageAvailable ? 'No rows on this page.' : 'Waiting for the first page to materialize...'}
          </td>
        </tr>
      `
      : session.rows
          .map((row, rowIndex) => {
            const absoluteRowNumber = session.pageIndex * session.pageSize + rowIndex + 1;
            const cells = row
              .map((value, columnIndex) => {
                const renderedValue = formatValue(value);
                const selected =
                  session.selectedCell?.rowIndex === rowIndex && session.selectedCell?.columnIndex === columnIndex;

                return `
                  <td>
                    <button
                      class="cell-button ${selected ? 'selected' : ''} ${value === null ? 'cell-null' : ''}"
                      data-row="${rowIndex}"
                      data-column="${columnIndex}"
                      title="${escapeHtml(renderedValue)}"
                    >
                      ${highlightMatch(renderedValue, session.searchQuery)}
                    </button>
                  </td>
                `;
              })
              .join('');

            return `
              <tr>
                <td class="row-num mono">${absoluteRowNumber}</td>
                ${cells}
              </tr>
            `;
          })
          .join('');

  return `
    ${renderStyles()}
    <section class="shell">
      <section class="hero">
        <div>
          <h1>${escapeHtml(session.documentLabel)} • ${escapeHtml(session.connectionName)}</h1>
          <p class="mono">${escapeHtml(session.sqlPreview)}</p>
        </div>
        <div class="hero-meta">
          <span class="pill ${statusClass}">${escapeHtml(session.statusMessage)}</span>
          <span class="dim">Statement ${session.statementIndex + 1}/${session.totalStatements} • ${escapeHtml(session.statementType)}</span>
          ${session.selectionUsed ? '<span class="dim">Selection</span>' : '<span class="dim">Whole editor</span>'}
        </div>
      </section>

      <section class="toolbar">
        <div class="grow hero-meta">
          <span><strong>${session.materializedRows}</strong> materialized</span>
          <span><strong>${searchSummary}</strong></span>
          <span><strong>${session.pageCountMaterialized}</strong> streamed pages</span>
          <span><strong>${formatDuration(session.executionTimeMs)}</strong></span>
          ${session.queryId ? `<span class="dim mono">Query ${escapeHtml(session.queryId)}</span>` : ''}
        </div>
        <input id="search-input" type="search" value="${escapeHtml(searchDraft || session.searchQuery)}" placeholder="Search current result" ${session.canInteract ? '' : 'disabled'} />
        <button id="copy-selection" ${session.selectedCell ? '' : 'disabled'}>Copy</button>
        <button id="export-csv" ${session.canInteract ? '' : 'disabled'}>CSV</button>
        <button id="export-json" ${session.canInteract ? '' : 'disabled'}>JSON</button>
        <button id="cancel-query" ${session.canCancel ? '' : 'disabled'}>Cancel</button>
        <button id="detach-results" ${mainView ? '' : 'disabled'}>${mainView ? 'Detach' : 'Pinned'}</button>
      </section>

      <section class="grid-card">
        <div class="toolbar">
          <span class="dim">${session.finalized ? 'Finalized result set' : 'Partial results until the stream finishes'}</span>
          ${session.errorMessage ? `<span class="pill ${statusClass}">${escapeHtml(session.errorMessage)}</span>` : ''}
        </div>
        <div class="grid-scroll" id="grid-scroll" tabindex="0">
          <table>
            <colgroup>
              <col style="width: 56px" />
              ${columns}
            </colgroup>
            <thead>
              <tr>
                <th class="row-num mono">#</th>
                ${headerCells}
              </tr>
              <tr class="filter-row">
                <td class="row-num"></td>
                ${filterCells}
              </tr>
            </thead>
            <tbody>
              ${rowCells}
            </tbody>
          </table>
        </div>
      </section>

      <section class="footer">
        <div class="grow hero-meta">
          <button id="prev-page" ${session.pageIndex === 0 ? 'disabled' : ''}>Previous</button>
          <span>Page</span>
          <input id="page-input" class="page-input" type="number" min="1" max="${session.pageCount}" value="${pageDraft}" />
          <span>of ${session.pageCount}</span>
          <button id="next-page" ${session.pageIndex >= session.pageCount - 1 ? 'disabled' : ''}>Next</button>
        </div>
        <span class="dim">${mainView ? 'Bottom-panel result surface' : 'Detached editor-adjacent panel'}</span>
      </section>
    </section>
  `;
}

function render(): void {
  if (!root) {
    return;
  }

  root.innerHTML = currentState.session ? renderSession(currentState.session, currentState.mainView) : renderEmpty(currentState.mainView);
  bindEvents();
}

function bindEvents(): void {
  const session = currentState.session;
  if (!root || !session) {
    return;
  }

  const searchInput = root.querySelector<HTMLInputElement>('#search-input');
  searchInput?.addEventListener('input', () => {
    searchDraft = searchInput.value;
    window.clearTimeout(filterTimers.get(-1));
    filterTimers.set(
      -1,
      window.setTimeout(() => {
        postMessage({ type: 'setSearch', query: searchInput.value });
      }, 180),
    );
  });

  root.querySelector<HTMLButtonElement>('#copy-selection')?.addEventListener('click', () => {
    postMessage({ type: 'copySelection' });
  });
  root.querySelector<HTMLButtonElement>('#export-csv')?.addEventListener('click', () => {
    postMessage({ type: 'export', format: 'csv' });
  });
  root.querySelector<HTMLButtonElement>('#export-json')?.addEventListener('click', () => {
    postMessage({ type: 'export', format: 'json' });
  });
  root.querySelector<HTMLButtonElement>('#cancel-query')?.addEventListener('click', () => {
    postMessage({ type: 'cancel' });
  });
  root.querySelector<HTMLButtonElement>('#detach-results')?.addEventListener('click', () => {
    postMessage({ type: 'detach' });
  });
  root.querySelector<HTMLButtonElement>('#prev-page')?.addEventListener('click', () => {
    postMessage({ type: 'requestPage', pageIndex: Math.max(session.pageIndex - 1, 0) });
  });
  root.querySelector<HTMLButtonElement>('#next-page')?.addEventListener('click', () => {
    postMessage({ type: 'requestPage', pageIndex: Math.min(session.pageIndex + 1, session.pageCount - 1) });
  });

  const pageInput = root.querySelector<HTMLInputElement>('#page-input');
  pageInput?.addEventListener('change', () => {
    const nextPage = Math.min(Math.max(Number(pageInput.value || '1'), 1), session.pageCount);
    pageDraft = String(nextPage);
    postMessage({ type: 'requestPage', pageIndex: nextPage - 1 });
  });

  root.querySelectorAll<HTMLElement>('[data-action="sort"]').forEach((element) => {
    element.addEventListener('click', (event) => {
      if (!session.canInteract) {
        return;
      }

      const target = event.currentTarget as HTMLElement;
      postMessage({ type: 'toggleSort', columnIndex: Number(target.dataset.column) });
    });
  });

  root.querySelectorAll<HTMLInputElement>('[data-filter-column]').forEach((input) => {
    const columnIndex = Number(input.dataset.filterColumn);
    input.addEventListener('input', () => {
      window.clearTimeout(filterTimers.get(columnIndex));
      filterTimers.set(
        columnIndex,
        window.setTimeout(() => {
          postMessage({ type: 'setFilter', columnIndex, value: input.value });
        }, 180),
      );
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-row][data-column]').forEach((button) => {
    button.addEventListener('click', () => {
      postMessage({
        type: 'selectCell',
        rowIndex: Number(button.dataset.row),
        columnIndex: Number(button.dataset.column),
      });
    });
  });

  const gridScroll = root.querySelector<HTMLElement>('#grid-scroll');
  gridScroll?.addEventListener('keydown', (event) => {
    if (!currentState.session || currentState.session.rows.length === 0) {
      return;
    }

    const selected = currentState.session.selectedCell ?? { rowIndex: 0, columnIndex: 0 };
    let rowIndex = selected.rowIndex;
    let columnIndex = selected.columnIndex;

    switch (event.key) {
      case 'ArrowUp':
        rowIndex = Math.max(rowIndex - 1, 0);
        break;
      case 'ArrowDown':
        rowIndex = Math.min(rowIndex + 1, currentState.session.rows.length - 1);
        break;
      case 'ArrowLeft':
        columnIndex = Math.max(columnIndex - 1, 0);
        break;
      case 'ArrowRight':
        columnIndex = Math.min(columnIndex + 1, currentState.session.columns.length - 1);
        break;
      default:
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c') {
          postMessage({ type: 'copySelection' });
          event.preventDefault();
        }
        return;
    }

    event.preventDefault();
    postMessage({ type: 'selectCell', rowIndex, columnIndex });
  });

  root.querySelectorAll<HTMLElement>('[data-resize-column]').forEach((handle) => {
    handle.addEventListener('mousedown', (event) => {
      const columnIndex = Number(handle.dataset.resizeColumn);
      const startX = event.clientX;
      const startWidth = getColumnWidth(columnIndex);

      const onMove = (moveEvent: MouseEvent) => {
        columnWidths.set(columnIndex, Math.max(96, startWidth + moveEvent.clientX - startX));
        render();
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      event.preventDefault();
      event.stopPropagation();
    });
  });
}

window.addEventListener('message', (event: MessageEvent<ExtensionStateMessage>) => {
  if (event.data?.type !== 'state') {
    return;
  }

  currentState = event.data;
  pageDraft = String((event.data.session?.pageIndex ?? 0) + 1);
  searchDraft = event.data.session?.searchQuery ?? '';
  render();
});

render();
postMessage({ type: 'ready' });

export {};
