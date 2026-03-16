export const BASE_STYLES = `
  :root {
    color-scheme: light dark;
    --bg: var(--vscode-editor-background);
    --panel: var(--vscode-editorWidget-background, var(--vscode-editor-background));
    --muted: var(--vscode-descriptionForeground);
    --border: var(--vscode-panel-border, var(--vscode-editorWidget-border));
    --accent: var(--vscode-textLink-foreground);
    --good: var(--vscode-testing-iconPassed, var(--vscode-textLink-foreground));
    --warn: var(--vscode-testing-iconQueued, var(--vscode-charts-yellow));
    --danger: var(--vscode-errorForeground);
    --header-bg: var(--vscode-sideBarSectionHeader-background, var(--panel));
    --input-bg: var(--vscode-input-background);
    --button-bg: var(--vscode-button-secondaryBackground, transparent);
    --button-fg: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    --button-hover: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground));
    --selected: var(--vscode-list-activeSelectionBackground, rgba(9, 71, 113, 0.35));
    --selected-border: var(--vscode-focusBorder);
    --row-alt: color-mix(in srgb, var(--vscode-list-hoverBackground, rgba(255, 255, 255, 0.03)) 42%, transparent);
    --row-header-width: 56px;
    --header-row-height: 48px;
  }

  * {
    box-sizing: border-box;
  }

  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: var(--bg);
    color: var(--vscode-foreground);
    font: 12px/1.45 var(--vscode-font-family, "Segoe UI"), sans-serif;
  }

  button, input, select {
    font: inherit;
  }

  button {
    border: 1px solid var(--border);
    border-radius: 2px;
    background: var(--button-bg);
    color: var(--button-fg);
    padding: 6px 10px;
    cursor: pointer;
  }

  button:hover:not(:disabled) {
    background: var(--button-hover);
  }

  button:disabled,
  input:disabled {
    opacity: 0.55;
    cursor: default;
  }

  input,
  select {
    width: 100%;
    border: 1px solid var(--border);
    border-radius: 2px;
    background: var(--input-bg);
    color: inherit;
    padding: 6px 8px;
  }

  .mono {
    font-family: "SF Mono", "Cascadia Code", monospace;
  }

  mark {
    background: var(--vscode-editor-findMatchHighlightBackground, rgba(250, 204, 21, 0.35));
    color: inherit;
    border-radius: 2px;
    padding: 0 1px;
  }
`;
