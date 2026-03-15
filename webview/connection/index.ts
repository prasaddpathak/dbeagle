declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void };
  }
}

const vscode = window.acquireVsCodeApi?.();

function renderPlaceholder(): void {
  const root = document.getElementById('app');
  if (!root) {
    return;
  }

  root.innerHTML = [
    '<section>',
    '<h1>DBeagle Connection</h1>',
    '<p>The connection form webview bundle is scaffolded and waiting for the Phase 1 form flow.</p>',
    '</section>',
  ].join('');
}

window.addEventListener('message', (event) => {
  if (event.data?.type === 'ping') {
    vscode?.postMessage({ type: 'pong' });
  }
});

renderPlaceholder();

export {};
