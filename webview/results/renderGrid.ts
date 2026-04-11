import { renderActionButton } from './renderChrome';
import {
  escapeHtml,
  formatValue,
  highlightMatch,
  renderIcon,
  renderTypeGlyph,
} from './formatting';
import {
  getColumnWidth,
  getFilterValue,
  getOrderedColumns,
  getSelection,
  isSelectedCell,
  isSelectedColumn,
  isSelectedRow,
  isSelectionFocusCell,
} from './state';
import type { ResultSessionViewModel } from './types';

const NON_TABULAR_SUCCESS_TYPES = new Set([
  'insert',
  'update',
  'delete',
  'merge',
  'create',
  'alter',
  'drop',
  'truncate',
  'grant',
  'revoke',
  'comment',
  'analyze',
  'optimize',
  'vacuum',
  'call',
]);

export function renderGridCard(session: ResultSessionViewModel): string {
  if (!session.pageAvailable && (session.status === 'failed' || session.status === 'cancelled')) {
    const label = session.status === 'cancelled' ? 'Query cancelled' : 'Query failed';
    const errorText = session.errorMessage ?? session.statusMessage;
    const summary =
      errorText !== session.statusMessage
        ? `<p class="result-error-summary">${escapeHtml(session.statusMessage)}</p>`
        : '';

    return `
      <section class="grid-card">
        <div class="result-error-state">
          <div class="result-error-header">
            <div class="result-error-title">
              <span class="status-pill ${escapeHtml(session.status)}">
                <span class="icon icon-${escapeHtml(session.status === 'cancelled' ? 'cancelled' : 'failed')}">
                  ${renderIcon(session.status === 'cancelled' ? 'cancelled' : 'failed')}
                </span>
                <span>${escapeHtml(label)}</span>
              </span>
              ${summary}
            </div>
            ${renderActionButton('copy-error', 'copy', 'Copy full error', !errorText, false, 'Copy error')}
          </div>
          <pre class="result-error-copy mono">${escapeHtml(errorText)}</pre>
        </div>
      </section>
    `;
  }

  if (shouldRenderStatementCompletionCard(session)) {
    return renderStatementCompletionCard(session);
  }

  const orderedColumns = getOrderedColumns(session);
  const selection = getSelection(session);

  const columns = orderedColumns
    .map(
      ({ originalIndex }) => `
        <col data-col-index="${originalIndex}" style="width: ${getColumnWidth(session, originalIndex)}px" />
      `,
    )
    .join('');

  const headerCells = orderedColumns
    .map(({ column, originalIndex, visibleIndex }) => {
      const sortIcon =
        session.sort?.columnIndex === originalIndex
          ? session.sort.direction === 'asc'
            ? '↑'
            : '↓'
          : '↕';
      const selectedColumn = isSelectedColumn(selection, visibleIndex);

      return `
        <th class="sticky-header-cell">
          <div
            class="header-cell ${selectedColumn ? 'selection-fill' : ''}"
            data-select-column="${visibleIndex}"
            data-drag-column="${visibleIndex}"
            draggable="true"
            title="Select or drag column"
          >
            <div class="header-name">
              <span>${escapeHtml(column.name)}</span>
            </div>
            ${renderTypeGlyph(column.type)}
            <button
              type="button"
              class="header-sort-button"
              data-action="sort"
              data-column="${originalIndex}"
              title="Sort ${escapeHtml(column.name)}"
              ${session.canInteract ? '' : 'disabled'}
            >
              <span class="header-sort">${sortIcon}</span>
            </button>
            <span class="resize-handle" data-resize-column="${originalIndex}"></span>
          </div>
        </th>
      `;
    })
    .join('');

  const filterCells = orderedColumns
    .map(
      ({ column, originalIndex, visibleIndex }) => `
        <td class="sticky-filter-cell ${isSelectedColumn(selection, visibleIndex) ? 'selection-fill' : ''}">
          <input
            type="text"
            data-filter-column="${originalIndex}"
            value="${escapeHtml(getFilterValue(session, originalIndex))}"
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
            const rowSelected = isSelectedRow(selection, rowIndex);
            const cells = orderedColumns
              .map(({ originalIndex, visibleIndex }) => {
                const value = row[originalIndex];
                const renderedValue = formatValue(value);
                const selected = isSelectedCell(selection, rowIndex, visibleIndex);
                const focus = isSelectionFocusCell(selection, rowIndex, visibleIndex);

                return `
                  <td
                    class="result-cell ${selected ? 'selection-fill' : ''} ${focus ? 'selection-focus' : ''} ${value === null ? 'cell-null' : ''}"
                    data-row="${rowIndex}"
                    data-column-position="${visibleIndex}"
                    title="${escapeHtml(renderedValue)}"
                  >
                    ${highlightMatch(renderedValue, session.searchQuery)}
                  </td>
                `;
              })
              .join('');

            return `
              <tr class="result-row">
                <td class="row-num mono sticky-row-index ${rowSelected ? 'selection-fill selection-focus' : ''}" data-select-row="${rowIndex}">
                  ${absoluteRowNumber}
                </td>
                ${cells}
              </tr>
            `;
          })
          .join('');

  return `
    <section class="grid-card">
      <div class="grid-scroll" id="grid-scroll" tabindex="0">
        <table>
          <colgroup>
            <col style="width: var(--row-header-width)" />
            ${columns}
          </colgroup>
          <thead>
            <tr>
              <th class="row-num mono sticky-row-index sticky-header-cell sticky-corner" aria-label="Row numbers"></th>
              ${headerCells}
            </tr>
            <tr class="filter-row">
              <td class="row-num sticky-row-index sticky-filter-cell sticky-corner"></td>
              ${filterCells}
            </tr>
          </thead>
          <tbody>
            ${rowCells}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function shouldRenderStatementCompletionCard(session: ResultSessionViewModel): boolean {
  return (
    session.status === 'success' &&
    session.materializedRows === 0 &&
    session.rows.length === 0 &&
    NON_TABULAR_SUCCESS_TYPES.has(session.statementType.toLowerCase())
  );
}

function renderStatementCompletionCard(session: ResultSessionViewModel): string {
  const statementLabel = session.statementType.replace(/_/g, ' ').toUpperCase();

  return `
    <section class="grid-card">
      <div class="result-note-state">
        <div class="result-note-header">
          <div class="result-note-title">
            <span class="status-pill success">
              <span class="icon icon-success">${renderIcon('success')}</span>
              <span>${escapeHtml(`${statementLabel} completed`)}</span>
            </span>
          </div>
        </div>
      </div>
    </section>
  `;
}
