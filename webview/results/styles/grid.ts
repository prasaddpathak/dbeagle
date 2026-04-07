export const GRID_STYLES = `
  table {
    width: max-content;
    min-width: 100%;
    border-collapse: separate;
    border-spacing: 0;
    table-layout: fixed;
    background: var(--bg);
  }

  th,
  td {
    border-bottom: 1px solid var(--border);
    border-right: 1px solid var(--border);
    vertical-align: top;
    user-select: none;
    -webkit-user-select: none;
    overflow: hidden;
    background-clip: padding-box;
  }

  th {
    min-width: 120px;
    padding: 0;
    font-weight: 600;
    background: var(--header-bg);
  }

  .row-num {
    width: var(--row-header-width);
    min-width: var(--row-header-width);
    max-width: var(--row-header-width);
    text-align: right;
    padding: 8px 10px;
    color: var(--muted);
    cursor: pointer;
  }

  thead .row-num {
    background-color: var(--header-bg);
  }

  tbody .row-num {
    background-color: var(--row-background, var(--bg));
  }

  .sticky-header-cell {
    position: sticky;
    top: 0;
    z-index: 4;
    background-color: var(--header-bg);
  }

  .sticky-filter-cell {
    position: sticky;
    top: var(--header-row-height);
    z-index: 3;
    background-color: var(--header-bg);
  }

  .sticky-row-index {
    position: sticky;
    left: 0;
    z-index: 2;
    box-shadow: 1px 0 0 var(--border);
  }

  .sticky-header-cell.sticky-row-index {
    z-index: 6;
  }

  .sticky-filter-cell.sticky-row-index {
    z-index: 5;
  }

  tbody .sticky-row-index {
    background-color: var(--row-background, var(--bg));
  }

  .header-cell {
    position: relative;
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: var(--header-row-height);
    padding: 8px 44px 8px 10px;
    cursor: grab;
  }

  .header-cell:active {
    cursor: grabbing;
  }

  .header-name {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex: 1 1 auto;
  }

  .header-sort {
    color: var(--muted);
    font-size: 11px;
  }

  .header-sort-button {
    width: 20px;
    min-width: 20px;
    height: 20px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--muted);
  }

  .header-sort-button:hover:not(:disabled) {
    background: var(--button-hover);
    color: var(--vscode-foreground);
  }

  .type-glyph {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 16px;
    color: var(--muted);
    opacity: 0.95;
    flex: 0 0 auto;
  }

  .type-glyph svg {
    width: 14px;
    height: 14px;
    display: block;
  }

  .type-glyph.type-text {
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.02em;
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
    padding: 4px;
    background-color: var(--header-bg);
  }

  .sticky-corner {
    background-color: var(--header-bg);
  }

  .result-cell {
    padding: 8px 10px;
    color: inherit;
    white-space: nowrap;
    text-overflow: ellipsis;
    cursor: cell;
  }

  .result-row {
    --row-background: var(--bg);
  }

  .result-row td {
    background-color: var(--row-background);
  }

  .result-row:nth-child(even) {
    --row-background: var(--row-alt);
  }

  .result-cell.selected {
    background: var(--selected);
    outline: 1px solid var(--selected-border);
    outline-offset: -1px;
  }

  .selection-fill {
    background-image: linear-gradient(var(--selected), var(--selected));
  }

  .selection-focus {
    box-shadow: inset 0 0 0 1px var(--selected-border);
  }

  .cell-null {
    color: color-mix(in srgb, var(--muted) 78%, transparent);
    font-style: italic;
  }
`;
