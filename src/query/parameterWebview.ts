import { randomUUID } from 'node:crypto';

import { ExtensionContext, Uri, Webview } from 'vscode';

import type { QueryParametersInboundMessage } from './parameterProtocol';
import { isQueryParameterValueType } from './parameters';

function createNonce(): string {
  return randomUUID().replace(/-/g, '');
}

export function isQueryParametersInboundMessage(value: unknown): value is QueryParametersInboundMessage {
  if (!value || typeof value !== 'object' || !('type' in value)) {
    return false;
  }

  const candidate = value as {
    readonly type?: unknown;
    readonly name?: unknown;
    readonly valueType?: unknown;
    readonly rawValue?: unknown;
  };

  if (candidate.type === 'ready') {
    return true;
  }

  return (
    candidate.type === 'updateParameter' &&
    typeof candidate.name === 'string' &&
    (candidate.valueType === undefined || isQueryParameterValueType(candidate.valueType)) &&
    (candidate.rawValue === undefined || typeof candidate.rawValue === 'string')
  );
}

export function configureQueryParametersWebview(context: ExtensionContext, webview: Webview): void {
  webview.options = {
    enableScripts: true,
    localResourceRoots: [Uri.joinPath(context.extensionUri, 'dist', 'webview')],
  };
}

export function getQueryParametersWebviewHtml(context: ExtensionContext, webview: Webview): string {
  const nonce = createNonce();
  const scriptUri = webview.asWebviewUri(Uri.joinPath(context.extensionUri, 'dist', 'webview', 'parameters.js'));

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}'; object-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DBeagle Parameters</title>
  </head>
  <body>
    <div id="app"></div>
    <script nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
}
