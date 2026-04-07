export const LAYOUT_STYLES = `
  .shell {
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    gap: 0;
    height: 100%;
    min-height: 0;
    padding: 0;
  }

  .results-bar,
  .toolbar,
  .empty,
  .grid-card,
  .chart-shell {
    background: var(--panel);
    border-bottom: 1px solid var(--border);
  }

  .results-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding: 6px 10px;
    min-height: 44px;
  }

  .toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding: 6px 12px;
  }

  .segmented {
    display: inline-flex;
    align-items: center;
    border: 1px solid var(--border);
    border-radius: 2px;
    overflow: hidden;
    background: var(--panel);
  }

  .segmented button {
    border: 0;
    background: transparent;
    padding: 5px 10px;
    border-right: 1px solid var(--border);
  }

  .segmented button:last-child {
    border-right: 0;
  }

  .segmented button.active {
    background: var(--selected);
    color: var(--vscode-foreground);
  }

  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--muted);
    white-space: nowrap;
  }

  .status-pill.icon-only {
    gap: 0;
  }

  .status-pill.streaming { color: var(--warn); }
  .status-pill.success { color: var(--good); }
  .status-pill.failed, .status-pill.cancelled { color: var(--danger); }

  .icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    flex: 0 0 auto;
  }

  .icon svg {
    width: 14px;
    height: 14px;
    display: block;
  }

  .icon-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    min-width: 32px;
    height: 32px;
    padding: 0 8px;
  }

  .icon-button.with-text {
    justify-content: flex-start;
  }

  .button-text {
    max-width: 160px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .menu-wrap {
    position: relative;
  }

  .menu-toggle .chevron {
    width: 10px;
    height: 10px;
  }

  .menu-toggle .chevron svg {
    width: 10px;
    height: 10px;
  }

  .menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    min-width: 140px;
    display: none;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 2px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.2);
    z-index: 10;
  }

  .menu.open {
    display: grid;
  }

  .menu-item {
    width: 100%;
    border: 0;
    border-bottom: 1px solid var(--border);
    border-radius: 0;
    background: transparent;
    justify-content: flex-start;
    padding: 7px 10px;
  }

  .menu-item:last-child {
    border-bottom: 0;
  }

  .dim {
    color: var(--muted);
  }

  .grid-card {
    min-height: 0;
    overflow: hidden;
    display: grid;
    grid-template-rows: minmax(0, 1fr);
  }

  .grid-scroll {
    overflow: auto;
    min-height: 0;
    height: 100%;
  }

  .chart-shell {
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    min-height: 0;
  }

  .chart-controls {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 10px;
    align-items: end;
  }

  .chart-field {
    display: grid;
    gap: 4px;
  }

  .chart-field label {
    color: var(--muted);
    font-size: 11px;
    letter-spacing: 0.02em;
    text-transform: uppercase;
  }

  .chart-stage {
    position: relative;
    min-height: 360px;
    padding: 12px;
  }

  .chart-canvas {
    width: 100%;
    height: 100%;
  }

  .chart-empty {
    display: grid;
    place-items: center;
    min-height: 280px;
    padding: 24px;
    text-align: center;
    color: var(--muted);
  }

  .results-primary,
  .results-actions,
  .pager-group {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
  }

  .results-primary {
    flex: 0 1 auto;
  }

  .result-title,
  .pager-summary {
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .result-title {
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 12px;
    font-weight: 600;
  }

  .search-wrap {
    min-width: 180px;
    flex: 1 1 220px;
  }

  .search-wrap.compact input {
    height: 32px;
  }

  .pager-group {
    margin-left: auto;
    gap: 6px;
  }

  .pager-index {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .results-bar .page-input {
    width: 54px;
    text-align: right;
  }

  .results-bar .compact-select {
    width: 76px;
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
    border: 0;
  }

  .grid-empty {
    padding: 26px;
    color: var(--muted);
  }

  .empty h1 {
    margin: 0;
    font-size: 12px;
    font-weight: 600;
  }

  .empty p {
    margin: 3px 0 0;
    color: var(--muted);
  }
`;
