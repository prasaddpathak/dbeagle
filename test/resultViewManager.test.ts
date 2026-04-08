import type { ExtensionContext, TextEditor } from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';

function createWebviewHarness() {
  const disposeListeners: Array<() => void> = [];
  let receiveMessage: ((message: unknown) => void) | undefined;

  const webview = {
    html: '',
    cspSource: 'vscode-resource:',
    options: undefined as Record<string, unknown> | undefined,
    asWebviewUri: vi.fn((value: { path?: string; fsPath?: string }) => `webview:${value.path ?? value.fsPath ?? ''}`),
    postMessage: vi.fn(async (_message: unknown) => true),
    onDidReceiveMessage: vi.fn((listener: (message: unknown) => void) => {
      receiveMessage = listener;
      return {
        dispose: vi.fn(),
      };
    }),
  };

  return {
    webview,
    onDidDispose: vi.fn((listener: () => void) => {
      disposeListeners.push(listener);
      return {
        dispose: vi.fn(),
      };
    }),
    dispose: vi.fn(() => {
      for (const listener of disposeListeners) {
        listener();
      }
    }),
    async sendMessage(message: unknown) {
      receiveMessage?.(message);
      await Promise.resolve();
    },
  };
}

function createPanelHarness() {
  const harness = createWebviewHarness();

  return {
    ...harness,
    panel: {
      webview: harness.webview,
      onDidDispose: harness.onDidDispose,
      dispose: harness.dispose,
      reveal: vi.fn(),
    },
  };
}

function createViewHarness() {
  const harness = createWebviewHarness();

  return {
    ...harness,
    view: {
      webview: harness.webview,
      onDidDispose: harness.onDidDispose,
    },
  };
}

const vscodeState = vi.hoisted(() => ({
  activeTextEditor: undefined as TextEditor | undefined,
  activeEditorListeners: [] as Array<(editor: TextEditor | undefined) => void>,
  closedDocumentListeners: [] as Array<(document: { uri: { toString(): string } }) => void>,
  createWebviewPanel: vi.fn(),
  executeCommand: vi.fn(),
  showErrorMessage: vi.fn(async (_message: string) => undefined),
  showInformationMessage: vi.fn(async (_message: string) => undefined),
  showSaveDialog: vi.fn(async () => undefined),
  showTextDocument: vi.fn(async (_document: unknown, _viewColumn: unknown) => undefined),
  clipboardWriteText: vi.fn(async (_value: string) => undefined),
  writeFile: vi.fn(async (_target: unknown, _contents: Uint8Array) => undefined),
}));

vi.mock('vscode', () => ({
  Disposable: class Disposable {
    constructor(private readonly disposeCallback: () => void) {}

    dispose(): void {
      this.disposeCallback();
    }
  },
  Uri: {
    file: (fsPath: string) => ({
      scheme: 'file',
      fsPath,
      path: fsPath,
      toString: () => `file://${fsPath}`,
    }),
    joinPath: (...parts: Array<string | { path?: string; fsPath?: string }>) => {
      const path = parts
        .map((part) => (typeof part === 'string' ? part : part.path ?? part.fsPath ?? ''))
        .join('/');
      return {
        path,
        fsPath: path,
        toString: () => path,
      };
    },
  },
  ViewColumn: {
    Active: 1,
    Beside: 2,
  },
  commands: {
    executeCommand: vscodeState.executeCommand,
  },
  env: {
    clipboard: {
      writeText: vscodeState.clipboardWriteText,
    },
  },
  window: {
    get activeTextEditor() {
      return vscodeState.activeTextEditor;
    },
    onDidChangeActiveTextEditor: vi.fn((listener: (editor: TextEditor | undefined) => void) => {
      vscodeState.activeEditorListeners.push(listener);
      return {
        dispose: vi.fn(),
      };
    }),
    createWebviewPanel: vscodeState.createWebviewPanel,
    showErrorMessage: vscodeState.showErrorMessage,
    showInformationMessage: vscodeState.showInformationMessage,
    showSaveDialog: vscodeState.showSaveDialog,
    showTextDocument: vscodeState.showTextDocument,
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/workspace', path: '/workspace' } }],
    onDidCloseTextDocument: vi.fn((listener: (document: { uri: { toString(): string } }) => void) => {
      vscodeState.closedDocumentListeners.push(listener);
      return {
        dispose: vi.fn(),
      };
    }),
    fs: {
      writeFile: vscodeState.writeFile,
    },
  },
}));

import type { DBeagleConfiguration } from '../src/config';
import { ResultViewManager } from '../src/results/resultViewManager';

function createContext(): ExtensionContext {
  return {
    extensionUri: {
      path: '/extension-root',
      fsPath: '/extension-root',
    },
  } as unknown as ExtensionContext;
}

function createConfiguration(): DBeagleConfiguration {
  return {
    resultGridPageSize: 100,
    resultGridMaxRows: 100000,
    resultGridDefaultView: 'grid',
    resultGridDetachPosition: 'beside',
    queryTimeoutSeconds: 300,
    executeOnSelection: true,
    blockMutations: true,
    chartDefaultType: 'bar',
    chartRespectTheme: true,
    nativeThreads: 0,
  };
}

function createEditor(filePath = '/workspace/query.sql'): TextEditor {
  return {
    document: {
      uri: {
        scheme: 'file',
        fsPath: filePath,
        path: filePath,
        toString: () => `file://${filePath}`,
      },
      fileName: filePath,
    },
    viewColumn: 1,
  } as unknown as TextEditor;
}

function createNativeBinding() {
  const state: {
    columns: readonly { readonly name: string; readonly type?: string }[];
    rows: readonly unknown[][];
    finalized: boolean;
  } = {
    columns: [],
    rows: [],
    finalized: false,
  };

  const store = {
    appendPage: vi.fn((page: { columns: readonly { readonly name: string; readonly type?: string }[]; rows: readonly unknown[][] }) => {
      state.columns = page.columns;
      state.rows = [...state.rows, ...page.rows];
      return state.rows.length;
    }),
    finalize: vi.fn(() => {
      state.finalized = true;
    }),
    isFinalized: vi.fn(() => state.finalized),
    rowCount: vi.fn(() => state.rows.length),
    countRows: vi.fn(() => state.rows.length),
    getPage: vi.fn((offset: number, limit: number) => ({
      columns: state.columns,
      rows: state.rows.slice(offset, offset + limit),
      offset,
      limit,
      totalRows: state.rows.length,
      visibleRows: state.rows.length,
      finalized: state.finalized,
    })),
    chart: vi.fn(() => ({
      chartType: 'bar',
      totalRows: state.rows.length,
      visibleRows: state.rows.length,
      xColumnIndex: 0,
      source: 'sampled',
      truncated: false,
      categories: [],
      points: [],
    })),
    exportCsv: vi.fn(() => state.rows.length),
    exportJson: vi.fn(() => state.rows.length),
  };

  return {
    binding: {
      createResultStore: () => store,
    },
    store,
  } as const;
}

function createDescriptor(editor: TextEditor) {
  return {
    editor,
    connectionName: 'Warehouse',
    sql: 'SELECT * FROM sales.orders',
    pageSize: 100,
    statementIndex: 0,
    totalStatements: 1,
    statementType: 'query',
    selectionUsed: false,
    cancel: vi.fn(),
  };
}

function emitClosedDocument(document: { uri: { toString(): string } }): void {
  for (const listener of vscodeState.closedDocumentListeners) {
    listener(document);
  }
}

function emitActiveEditorChange(editor: TextEditor | undefined): void {
  vscodeState.activeTextEditor = editor;
  for (const listener of vscodeState.activeEditorListeners) {
    listener(editor);
  }
}

describe('ResultViewManager', () => {
  beforeEach(() => {
    vscodeState.activeTextEditor = undefined;
    vscodeState.activeEditorListeners.length = 0;
    vscodeState.closedDocumentListeners.length = 0;
    vscodeState.createWebviewPanel.mockReset();
    vscodeState.executeCommand.mockReset();
    vscodeState.showErrorMessage.mockReset();
    vscodeState.showInformationMessage.mockReset();
    vscodeState.showSaveDialog.mockReset();
    vscodeState.showTextDocument.mockReset();
    vscodeState.clipboardWriteText.mockReset();
    vscodeState.writeFile.mockReset();
  });

  it('does not shift focus to the results view when a session starts', () => {
    const manager = new ResultViewManager(createContext(), createNativeBinding().binding, createConfiguration);

    manager.createSession(createDescriptor(createEditor()));

    expect(vscodeState.executeCommand).not.toHaveBeenCalled();
    manager.dispose();
  });

  it('shows a revealed preview session in the main results view', () => {
    const manager = new ResultViewManager(createContext(), createNativeBinding().binding, createConfiguration);
    const viewHarness = createViewHarness();

    manager.resolveWebviewView(viewHarness.view as never);
    const session = manager.createSession(
      {
        documentLabel: 'sales.analytics.orders',
        connectionName: 'Warehouse',
        sql: 'SELECT * FROM "sales"."analytics"."orders" LIMIT 100',
        pageSize: 100,
        statementIndex: 0,
        totalStatements: 1,
        statementType: 'preview',
        selectionUsed: false,
        cancel: vi.fn(),
      },
      {
        revealInMainView: true,
      },
    );
    session.appendPage({
      columns: [{ name: 'order_id' }],
      rows: [[101]],
      pageNumber: 0,
      isLast: true,
    });
    session.complete();

    const lastMessage = viewHarness.webview.postMessage.mock.calls.at(-1)?.[0] as {
      session?: { documentLabel?: string; rows?: readonly unknown[][] };
    };

    expect(lastMessage?.session?.documentLabel).toBe('sales.analytics.orders');
    expect(lastMessage?.session?.rows).toEqual([[101]]);
    manager.dispose();
  });

  it('clears a revealed preview session after the active editor changes', () => {
    const manager = new ResultViewManager(createContext(), createNativeBinding().binding, createConfiguration);

    manager.createSession(
      {
        documentLabel: 'sales.analytics.orders',
        connectionName: 'Warehouse',
        sql: 'SELECT * FROM "sales"."analytics"."orders" LIMIT 100',
        pageSize: 100,
        statementIndex: 0,
        totalStatements: 1,
        statementType: 'preview',
        selectionUsed: false,
        cancel: vi.fn(),
      },
      {
        revealInMainView: true,
      },
    );

    expect((manager as { sessions: Map<string, unknown> }).sessions.size).toBe(1);

    emitActiveEditorChange(createEditor('/workspace/notes.sql'));

    expect((manager as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
    manager.dispose();
  });

  it('preserves editor-backed sessions when clearing a revealed preview session', () => {
    const manager = new ResultViewManager(createContext(), createNativeBinding().binding, createConfiguration);
    const editor = createEditor('/workspace/query.sql');

    manager.createSession(createDescriptor(editor));
    manager.createSession(
      {
        documentLabel: 'sales.analytics.orders',
        connectionName: 'Warehouse',
        sql: 'SELECT * FROM "sales"."analytics"."orders" LIMIT 100',
        pageSize: 100,
        statementIndex: 0,
        totalStatements: 1,
        statementType: 'preview',
        selectionUsed: false,
        cancel: vi.fn(),
      },
      {
        revealInMainView: true,
      },
    );

    expect((manager as { sessions: Map<string, unknown> }).sessions.size).toBe(2);

    emitActiveEditorChange(editor);

    expect((manager as { sessions: Map<string, unknown> }).sessions.size).toBe(1);
    expect((manager as { documentSessions: Map<string, string> }).documentSessions.size).toBe(1);
    manager.dispose();
  });

  it('disposes non-detached sessions when the backing document closes', () => {
    const manager = new ResultViewManager(createContext(), createNativeBinding().binding, createConfiguration);
    const editor = createEditor('/workspace/cleanup.sql');

    manager.createSession(createDescriptor(editor));
    expect((manager as { sessions: Map<string, unknown> }).sessions.size).toBe(1);

    emitClosedDocument(editor.document);

    expect((manager as { documentSessions: Map<string, string> }).documentSessions.size).toBe(0);
    expect((manager as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
    manager.dispose();
  });

  it('keeps detached sessions alive until the detached panel closes', async () => {
    const harness = createPanelHarness();
    vscodeState.createWebviewPanel.mockReturnValue(harness.panel);

    const manager = new ResultViewManager(createContext(), createNativeBinding().binding, createConfiguration);
    const editor = createEditor('/workspace/detached.sql');
    vscodeState.activeTextEditor = editor;

    manager.createSession(createDescriptor(editor));
    await manager.detachActiveSession(createConfiguration());

    emitClosedDocument(editor.document);

    expect(vscodeState.createWebviewPanel).toHaveBeenCalledTimes(1);
    expect((manager as { documentSessions: Map<string, string> }).documentSessions.size).toBe(0);
    expect((manager as { detachedPanels: Map<string, unknown> }).detachedPanels.size).toBe(1);
    expect((manager as { sessions: Map<string, unknown> }).sessions.size).toBe(1);

    harness.panel.dispose();

    expect((manager as { detachedPanels: Map<string, unknown> }).detachedPanels.size).toBe(0);
    expect((manager as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
    manager.dispose();
  });

  it('detaches the session currently shown in the main results view', async () => {
    const harness = createPanelHarness();
    vscodeState.createWebviewPanel.mockReturnValue(harness.panel);

    const manager = new ResultViewManager(createContext(), createNativeBinding().binding, createConfiguration);
    const editor = createEditor('/workspace/query.sql');
    emitActiveEditorChange(editor);

    manager.createSession(createDescriptor(editor));
    manager.createSession(
      {
        documentLabel: 'sales.analytics.orders',
        connectionName: 'Warehouse',
        sql: 'SELECT * FROM "sales"."analytics"."orders" LIMIT 100',
        pageSize: 100,
        statementIndex: 0,
        totalStatements: 1,
        statementType: 'preview',
        selectionUsed: false,
        cancel: vi.fn(),
      },
      {
        revealInMainView: true,
      },
    );

    await manager.detachActiveSession(createConfiguration());

    expect(vscodeState.createWebviewPanel).toHaveBeenCalledWith(
      'dbeagle.results.panel',
      'DBeagle Results: sales.analytics.orders',
      2,
      expect.any(Object),
    );
    manager.dispose();
  });

  it('exports finalized result rows from the active session', async () => {
    const native = createNativeBinding();
    const manager = new ResultViewManager(createContext(), native.binding, createConfiguration);
    const viewHarness = createViewHarness();
    const editor = createEditor('/workspace/export.sql');
    vscodeState.activeTextEditor = editor;
    vscodeState.showSaveDialog.mockResolvedValue({
      fsPath: '/workspace/results.csv',
      path: '/workspace/results.csv',
      toString: () => 'file:///workspace/results.csv',
    });

    manager.resolveWebviewView(viewHarness.view as never);
    const session = manager.createSession(createDescriptor(editor));
    session.appendPage({
      columns: [{ name: 'value' }],
      rows: [[1]],
      pageNumber: 0,
      isLast: true,
    });
    session.complete();

    await viewHarness.sendMessage({ type: 'export', format: 'csv' });

    expect(native.store.exportCsv).toHaveBeenCalledWith('/workspace/results.csv', undefined);
    expect(vscodeState.showInformationMessage).toHaveBeenCalledWith('Exported 1 row to /workspace/results.csv.');
    manager.dispose();
  });

  it('blocks export until the active session finishes streaming', async () => {
    const native = createNativeBinding();
    const manager = new ResultViewManager(createContext(), native.binding, createConfiguration);
    const viewHarness = createViewHarness();
    const editor = createEditor('/workspace/streaming.sql');
    vscodeState.activeTextEditor = editor;

    manager.resolveWebviewView(viewHarness.view as never);
    manager.createSession(createDescriptor(editor));

    await viewHarness.sendMessage({ type: 'export', format: 'json' });

    expect(vscodeState.showSaveDialog).not.toHaveBeenCalled();
    expect(native.store.exportJson).not.toHaveBeenCalled();
    expect(vscodeState.showInformationMessage).toHaveBeenCalledWith(
      'Wait for the query to finish before exporting results.',
    );
    manager.dispose();
  });

  it('writes chart png exports through the VS Code workspace file system', async () => {
    const native = createNativeBinding();
    const manager = new ResultViewManager(createContext(), native.binding, createConfiguration);
    const viewHarness = createViewHarness();
    const editor = createEditor('/workspace/chart.sql');
    vscodeState.activeTextEditor = editor;
    vscodeState.showSaveDialog.mockResolvedValue({
      fsPath: '/workspace/results.png',
      path: '/workspace/results.png',
      toString: () => 'file:///workspace/results.png',
    });

    manager.resolveWebviewView(viewHarness.view as never);
    const session = manager.createSession(createDescriptor(editor));
    session.appendPage({
      columns: [{ name: 'label', type: 'varchar' }, { name: 'value', type: 'bigint' }],
      rows: [['A', 10]],
      pageNumber: 0,
      isLast: true,
    });
    session.complete();

    await viewHarness.sendMessage({
      type: 'exportChart',
      dataUrl: `data:image/png;base64,${Buffer.from('png').toString('base64')}`,
    });

    expect(vscodeState.writeFile).toHaveBeenCalledTimes(1);
    const writeArgs = vscodeState.writeFile.mock.calls[0];
    expect(writeArgs?.[0]).toMatchObject({ fsPath: '/workspace/results.png' });
    expect(Buffer.from(writeArgs?.[1] as Uint8Array).toString()).toBe('png');
    expect(vscodeState.showInformationMessage).toHaveBeenCalledWith('Exported chart PNG to /workspace/results.png.');
    manager.dispose();
  });
});
