import { formatCount, formatDuration, renderIcon, escapeHtml } from './formatting';
import { hasCopyableSelection } from './state';
import type { ResultsRenderOptions } from './renderTypes';
import type { ResultSessionViewModel } from './types';

export function renderEmpty(mainView: boolean, styles: string): string {
  return `
    ${styles}
    <section class="empty">
      <div>
        <h1>${mainView ? 'No query results yet' : 'Detached results panel'}</h1>
        <p>${mainView ? 'Run a DBeagle query from the active SQL editor to display rows here.' : 'This panel stays pinned to the detached result session.'}</p>
      </div>
    </section>
  `;
}

export function renderResultsBar(
  session: ResultSessionViewModel,
  mainView: boolean,
  options: ResultsRenderOptions,
): string {
  return `
    <section class="results-bar">
      <div class="results-primary">
        ${renderStatusSummary(session)}
        ${renderDetailsMenu(session, options.detailsMenuOpen)}
      </div>
      <div class="search-wrap compact">
        <input id="search-input" type="search" value="${escapeHtml(options.searchDraft || session.searchQuery)}" placeholder="Search rows" ${session.canInteract ? '' : 'disabled'} />
      </div>
      ${renderPager(session, options.pageDraft)}
      <div class="results-actions">
        ${renderActionButton('view-grid', 'grid', 'Grid view', false, session.chart.viewMode === 'grid')}
        ${renderActionButton('view-chart', 'chart', 'Chart view', !session.chart.available, session.chart.viewMode === 'chart')}
        ${renderActionButton('copy-selection', 'copy', 'Copy selection', !(session.chart.viewMode === 'grid' && hasCopyableSelection(session)))}
        ${renderExportMenu(session, options.exportMenuOpen)}
        ${renderActionButton('cancel-query', 'cancel', 'Cancel query', !session.canCancel)}
        ${renderActionButton('detach-results', 'detach', mainView ? 'Detach results' : 'Pinned result view', !mainView)}
      </div>
    </section>
  `;
}

export function renderActionButton(
  id: string,
  icon: Parameters<typeof renderIcon>[0],
  label: string,
  disabled = false,
  pressed = false,
  text = '',
): string {
  return `
    <button
      id="${id}"
      class="icon-button ${text ? 'with-text' : ''}"
      title="${escapeHtml(label)}"
      aria-label="${escapeHtml(label)}"
      ${pressed ? 'aria-pressed="true"' : ''}
      ${disabled ? 'disabled' : ''}
    >
      <span class="icon">${renderIcon(icon)}</span>
      ${text ? `<span class="button-text">${escapeHtml(text)}</span>` : ''}
    </button>
  `;
}

function renderStatusSummary(session: ResultSessionViewModel): string {
  const icon =
    session.status === 'success'
      ? 'success'
      : session.status === 'failed'
        ? 'failed'
        : session.status === 'cancelled'
          ? 'cancelled'
          : 'streaming';
  const label =
    session.status === 'success'
      ? 'Completed'
      : session.status === 'failed'
        ? 'Failed'
        : session.status === 'cancelled'
          ? 'Cancelled'
          : 'Running';
  const title = session.errorMessage ?? session.statusMessage;
  const duration = formatDuration(session.executionTimeMs);

  if (session.status === 'failed' || session.status === 'cancelled') {
    return `
      <span class="status-pill ${escapeHtml(session.status)} icon-only" title="${escapeHtml(title)}" aria-label="${escapeHtml(label)}">
        <span class="icon icon-${icon}">${renderIcon(icon)}</span>
      </span>
    `;
  }

  return `
    <span class="status-pill ${escapeHtml(session.status)}" title="${escapeHtml(title)}">
      <span class="icon icon-${icon}">${renderIcon(icon)}</span>
      <span>${escapeHtml(label)}</span>
      ${duration ? `<span class="dim">${escapeHtml(duration)}</span>` : ''}
    </span>
  `;
}

function renderExportMenu(session: ResultSessionViewModel, exportMenuOpen: boolean): string {
  const items =
    session.chart.viewMode === 'chart'
      ? [{ id: 'png', label: 'Export PNG', icon: 'png' as const }]
      : [
          { id: 'csv', label: 'Export CSV', icon: 'csv' as const },
          { id: 'json', label: 'Export JSON', icon: 'json' as const },
        ];

  return `
    <div class="menu-wrap">
      <button
        id="export-toggle"
        class="icon-button menu-toggle"
        title="Export"
        aria-label="Export"
        aria-expanded="${exportMenuOpen ? 'true' : 'false'}"
      >
        <span class="icon">${renderIcon('download')}</span>
        <span class="icon chevron">${renderIcon('chevron')}</span>
      </button>
      <div class="menu ${exportMenuOpen ? 'open' : ''}" id="export-menu" role="menu">
        ${items
          .map(
            (item) => `
              <button class="menu-item" data-export-format="${item.id}" role="menuitem">
                <span class="icon">${renderIcon(item.icon)}</span>
                <span>${escapeHtml(item.label)}</span>
              </button>
            `,
          )
          .join('')}
      </div>
    </div>
  `;
}

function renderPageSizeOptions(session: ResultSessionViewModel): string {
  return session.pageSizeOptions
    .map(
      (pageSize) => `
        <option value="${pageSize}" ${pageSize === session.pageSize ? 'selected' : ''}>
          ${formatCount(pageSize)}
        </option>
      `,
    )
    .join('');
}

function renderPageSummary(session: ResultSessionViewModel): string {
  if (session.rows.length === 0) {
    return `0 of ${formatCount(session.visibleRows)}`;
  }

  const start = session.pageIndex * session.pageSize + 1;
  const end = start + session.rows.length - 1;
  return `${formatCount(start)}-${formatCount(end)} of ${formatCount(session.visibleRows)}`;
}

function renderDetailsMenu(session: ResultSessionViewModel, detailsMenuOpen: boolean): string {
  const statementLabel =
    session.totalStatements > 1
      ? `${session.statementType} ${session.statementIndex + 1}/${session.totalStatements}`
      : session.statementType;
  const resultLabel = `${session.documentLabel} • ${session.connectionName}`;

  return `
    <div class="menu-wrap">
      <button
        id="toggle-details"
        class="icon-button"
        title="Query details"
        aria-label="Query details"
        aria-expanded="${detailsMenuOpen ? 'true' : 'false'}"
      >
        <span class="icon">${renderIcon('info')}</span>
      </button>
      <div class="menu details-menu ${detailsMenuOpen ? 'open' : ''}" id="details-menu" role="dialog" aria-label="Query details">
        <div class="details-grid">
          <div class="details-item">
            <span class="details-label">Result</span>
            <span>${escapeHtml(resultLabel)}</span>
          </div>
          <div class="details-item">
            <span class="details-label">Query</span>
            <span class="mono">${escapeHtml(session.queryId ?? 'Pending')}</span>
          </div>
          <div class="details-item">
            <span class="details-label">Statement</span>
            <span>${escapeHtml(statementLabel)}${session.selectionUsed ? ' from selection' : ''}</span>
          </div>
          <div class="details-item">
            <span class="details-label">Status</span>
            <span>${escapeHtml(session.errorMessage ?? session.statusMessage)}</span>
          </div>
          <div class="details-item details-item-wide">
            <div class="details-label-row">
              <span class="details-label">SQL</span>
              ${renderActionButton('copy-sql', 'copy', 'Copy rendered SQL', !session.sql, false)}
            </div>
            <code class="details-sql mono">${escapeHtml(session.sqlPreview)}</code>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderPager(session: ResultSessionViewModel, pageDraft: string): string {
  if (session.chart.viewMode !== 'grid') {
    return '';
  }

  return `
    <div class="pager-group" aria-label="Pagination controls">
      <span class="dim pager-summary">${renderPageSummary(session)}</span>
      <select id="page-size-select" class="compact-select" title="Page size" aria-label="Page size">
        ${renderPageSizeOptions(session)}
      </select>
      ${renderActionButton('prev-page', 'chevronLeft', 'Previous page', session.pageIndex === 0)}
      <span class="pager-index">
        <input id="page-input" class="page-input" type="number" min="1" max="${session.pageCount}" value="${pageDraft}" title="Page number" aria-label="Page number" />
        <span class="dim">/ ${formatCount(session.pageCount)}</span>
      </span>
      ${renderActionButton('next-page', 'chevronRight', 'Next page', session.pageIndex >= session.pageCount - 1)}
    </div>
  `;
}
