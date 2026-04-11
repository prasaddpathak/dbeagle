export const DETAILS_STYLES = `
  .result-note-state {
    display: grid;
    gap: 14px;
    align-content: start;
    min-height: 100%;
    padding: 18px;
    background: var(--bg);
  }

  .result-note-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .result-note-title {
    display: grid;
    gap: 8px;
    min-width: 0;
    max-width: 72ch;
  }

  .result-error-state {
    display: grid;
    gap: 14px;
    align-content: start;
    min-height: 100%;
    padding: 18px;
    background: var(--bg);
  }

  .result-error-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .result-error-title {
    display: grid;
    gap: 6px;
    min-width: 0;
  }

  .result-error-summary {
    margin: 0;
    color: var(--muted);
  }

  .result-error-copy {
    margin: 0;
    padding: 12px;
    overflow: auto;
    border: 1px solid color-mix(in srgb, var(--danger) 44%, var(--border));
    border-radius: 4px;
    background: color-mix(in srgb, var(--danger) 8%, var(--panel));
    color: var(--vscode-foreground);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    line-height: 1.55;
  }

  .details-menu {
    width: min(480px, calc(100vw - 24px));
    padding: 10px 12px;
    left: 0;
    right: auto;
    transform-origin: top left;
  }

  .details-grid {
    display: grid;
    gap: 10px;
  }

  .details-item {
    display: grid;
    gap: 3px;
  }

  .details-label {
    color: var(--muted);
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.02em;
  }

  .details-label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .details-label-row .icon-button {
    width: 26px;
    height: 26px;
    min-width: 26px;
    min-height: 26px;
  }

  .details-item-wide {
    min-width: 0;
  }

  .details-sql {
    white-space: normal;
    overflow-wrap: anywhere;
    color: var(--vscode-foreground);
  }

  @media (max-width: 900px) {
    .results-bar {
      align-items: stretch;
    }

    .results-primary,
    .pager-group,
    .results-actions {
      width: 100%;
    }

    .pager-group {
      margin-left: 0;
      justify-content: flex-start;
    }

    .search-wrap {
      min-width: 100%;
    }
  }
`;
