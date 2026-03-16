import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { ExtensionContext, Uri, Webview, workspace } from 'vscode';

import type { QueryResultSession } from './session';
import type { ResultViewWebviewInboundMessage } from './types';

function createNonce(): string {
  return randomUUID().replace(/-/g, '');
}

export function isResultWebviewInboundMessage(value: unknown): value is ResultViewWebviewInboundMessage {
  return !!value && typeof value === 'object' && 'type' in value;
}

export function buildDefaultExportUri(
  session: QueryResultSession,
  format: 'csv' | 'json' | 'png',
): Uri | undefined {
  const baseName = session.getDocumentLabel().replace(/\.[^.]+$/, '') || 'query-results';
  const documentUri = session.getDocumentUri();
  const parentDirectory =
    documentUri.scheme === 'file'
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
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DBeagle Results</title>
  </head>
  <body data-main-view="${mainView ? 'true' : 'false'}">
    <div id="app"></div>
    <script nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
}
