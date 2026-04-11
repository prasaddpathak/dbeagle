import { randomUUID } from 'node:crypto';

import { Uri, type ExtensionContext, type Webview } from 'vscode';

function createConnectionFormNonce(): string {
  return randomUUID().replace(/-/g, '');
}

export function getConnectionFormHtml(context: ExtensionContext, webview: Webview): string {
  const nonce = createConnectionFormNonce();
  const scriptUri = webview.asWebviewUri(Uri.joinPath(context.extensionUri, 'dist', 'webview', 'connection.js'));

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}'; object-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DBeagle Connection</title>
  </head>
  <body>
    <div id="app"></div>
    <script nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
}
