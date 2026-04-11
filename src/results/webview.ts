import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { ExtensionContext, Uri, Webview, workspace } from 'vscode';

import { isResultChartType, isResultViewMode } from './charting';
import type { QueryResultSession } from './session';
import type { ResultViewWebviewInboundMessage } from './types';

function createNonce(): string {
  return randomUUID().replace(/-/g, '');
}

export function sanitizeExportBaseName(value: string | undefined): string {
  const baseName = path.basename(value?.trim() || '');
  const sanitized = baseName
    .split('')
    .map((character) => character.charCodeAt(0) < 32 ? '-' : character)
    .join('')
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/-+/g, '-')
    .replace(/^[-. ]+|[-. ]+$/g, '');

  return sanitized.length > 0 ? sanitized : 'query-results';
}

export function isResultWebviewInboundMessage(value: unknown): value is ResultViewWebviewInboundMessage {
  if (!value || typeof value !== 'object' || !('type' in value)) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  const isFiniteNumber = (entry: unknown): entry is number =>
    typeof entry === 'number' && Number.isFinite(entry);

  switch (candidate.type) {
    case 'ready':
    case 'rerunQuery':
    case 'switchConnection':
    case 'copySelection':
    case 'copyError':
    case 'cancel':
    case 'detach':
      return true;
    case 'requestPage':
      return isFiniteNumber(candidate.pageIndex);
    case 'setPageSize':
      return isFiniteNumber(candidate.pageSize);
    case 'setViewMode':
      return typeof candidate.viewMode === 'string' && isResultViewMode(candidate.viewMode);
    case 'toggleSort':
      return isFiniteNumber(candidate.columnIndex);
    case 'setFilter':
      return isFiniteNumber(candidate.columnIndex) && typeof candidate.value === 'string';
    case 'setSearch':
      return typeof candidate.query === 'string';
    case 'setChartType':
      return typeof candidate.chartType === 'string' && isResultChartType(candidate.chartType);
    case 'setChartMapping':
      return (
        (candidate.xColumnIndex === undefined || isFiniteNumber(candidate.xColumnIndex)) &&
        (candidate.yColumnIndex === undefined || isFiniteNumber(candidate.yColumnIndex))
      );
    case 'selectCell':
      return isFiniteNumber(candidate.rowIndex) && isFiniteNumber(candidate.columnIndex);
    case 'copyText':
      return typeof candidate.text === 'string' && (candidate.label === undefined || typeof candidate.label === 'string');
    case 'export':
      return candidate.format === 'csv' || candidate.format === 'json';
    case 'exportChart':
      return typeof candidate.dataUrl === 'string';
    default:
      return false;
  }
}

export function buildDefaultExportUri(
  session: QueryResultSession,
  format: 'csv' | 'json' | 'png',
): Uri | undefined {
  const documentUri = session.getDocumentUri();
  const rawBaseName =
    documentUri?.scheme === 'file'
      ? session.getDocumentLabel().replace(/\.[^.]+$/, '') || 'query-results'
      : session.getDocumentLabel() || 'query-results';
  const baseName = sanitizeExportBaseName(rawBaseName);
  const parentDirectory =
    documentUri?.scheme === 'file'
      ? path.dirname(documentUri.fsPath)
      : workspace.workspaceFolders?.[0]?.uri.fsPath;

  if (!parentDirectory) {
    return undefined;
  }

  return Uri.file(path.join(parentDirectory, `${baseName}-${session.id.slice(0, 8)}.${format}`));
}

export function configureResultWebview(context: ExtensionContext, webview: Webview): void {
  webview.options = {
    enableScripts: true,
    localResourceRoots: [Uri.joinPath(context.extensionUri, 'dist', 'webview')],
  };
}

export function getResultWebviewHtml(context: ExtensionContext, webview: Webview, mainView: boolean): string {
  const nonce = createNonce();
  const scriptUri = webview.asWebviewUri(Uri.joinPath(context.extensionUri, 'dist', 'webview', 'results.js'));

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}'; object-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DBeagle Results</title>
  </head>
  <body data-main-view="${mainView ? 'true' : 'false'}">
    <div id="app"></div>
    <script nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
}
