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
    '<h1>DBeagle Results</h1>',
    '<p>The result grid webview bundle is wired and ready for the query pipeline.</p>',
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
