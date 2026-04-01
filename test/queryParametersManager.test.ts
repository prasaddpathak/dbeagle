import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeState = vi.hoisted(() => ({
  activeTextEditor: undefined as import('vscode').TextEditor | undefined,
  activeEditorListeners: [] as Array<(editor: import('vscode').TextEditor | undefined) => void>,
  selectionListeners: [] as Array<(event: { textEditor: import('vscode').TextEditor }) => void>,
  changeDocumentListeners: [] as Array<(event: { document: { uri: { toString(): string } } }) => void>,
  renameFileListeners: [] as Array<(event: { files: readonly { oldUri: { toString(): string }; newUri: { toString(): string } }[] }) => void>,
  deleteFileListeners: [] as Array<(event: { files: readonly { toString(): string }[] }) => void>,
  closeDocumentListeners: [] as Array<(document: { uri: { toString(): string; scheme: string } }) => void>,
  configurationListeners: [] as Array<(event: { affectsConfiguration: (section: string) => boolean }) => void>,
  executeCommand: vi.fn(async (_command: string) => undefined),
  openTextDocument: vi.fn(async (uri: { scheme: string; path?: string; fsPath?: string; toString(): string }) => ({
    uri,
    languageId: 'sql',
    fileName: uri.fsPath ?? uri.path ?? uri.toString(),
    getText: () => '',
  })),
  showTextDocument: vi.fn(async (document: unknown) => document),
  setTextDocumentLanguage: vi.fn(async (document: { languageId?: string }, languageId: string) => ({
    ...document,
    languageId,
  })),
}));

vi.mock('vscode', () => ({
  Disposable: class Disposable {
    constructor(private readonly disposeCallback: () => void) {}

    dispose(): void {
      this.disposeCallback();
    }
  },
  Uri: {
    parse: (value: string) => {
      const match = value.match(/^([a-z0-9-]+):\/(.*)$/iu);
      const scheme = match?.[1] ?? 'file';
      const path = `/${match?.[2] ?? ''}`.replace(/\/+/gu, '/');
      return {
        scheme,
        path,
        fsPath: scheme === 'file' ? path : '',
        toString: () => `${scheme}:${path}`,
      };
    },
    joinPath: (...parts: Array<string | { path?: string; fsPath?: string }>) => {
      const path = parts
        .map((part) => (typeof part === 'string' ? part : part.path ?? part.fsPath ?? ''))
        .join('/')
        .replace(/\/+/gu, '/');
      return {
        scheme: 'file',
        path,
        fsPath: path,
        toString: () => `file://${path}`,
      };
    },
  },
  ViewColumn: {
    Beside: 2,
  },
  commands: {
    executeCommand: vscodeState.executeCommand,
  },
  window: {
    get activeTextEditor() {
      return vscodeState.activeTextEditor;
    },
    onDidChangeActiveTextEditor: vi.fn((listener: (editor: import('vscode').TextEditor | undefined) => void) => {
      vscodeState.activeEditorListeners.push(listener);
      return { dispose: vi.fn() };
    }),
    onDidChangeTextEditorSelection: vi.fn((listener: (event: { textEditor: import('vscode').TextEditor }) => void) => {
      vscodeState.selectionListeners.push(listener);
      return { dispose: vi.fn() };
    }),
    showTextDocument: vscodeState.showTextDocument,
  },
  workspace: {
    openTextDocument: vscodeState.openTextDocument,
    onDidChangeTextDocument: vi.fn((listener: (event: { document: { uri: { toString(): string } } }) => void) => {
      vscodeState.changeDocumentListeners.push(listener);
      return { dispose: vi.fn() };
    }),
    onDidRenameFiles: vi.fn((listener: (event: { files: readonly { oldUri: { toString(): string }; newUri: { toString(): string } }[] }) => void) => {
      vscodeState.renameFileListeners.push(listener);
      return { dispose: vi.fn() };
    }),
    onDidDeleteFiles: vi.fn((listener: (event: { files: readonly { toString(): string }[] }) => void) => {
      vscodeState.deleteFileListeners.push(listener);
      return { dispose: vi.fn() };
    }),
    onDidCloseTextDocument: vi.fn((listener: (document: { uri: { toString(): string; scheme: string } }) => void) => {
      vscodeState.closeDocumentListeners.push(listener);
      return { dispose: vi.fn() };
    }),
    onDidChangeConfiguration: vi.fn((listener: (event: { affectsConfiguration: (section: string) => boolean }) => void) => {
      vscodeState.configurationListeners.push(listener);
      return { dispose: vi.fn() };
    }),
  },
  languages: {
    setTextDocumentLanguage: vscodeState.setTextDocumentLanguage,
  },
}));

const sqlParserMocks = vi.hoisted(() => ({
  extractNamedParameters: vi.fn(),
}));

vi.mock('../src/sql/sqlParser', () => ({
  getSqlParserBinding: () => sqlParserMocks,
}));

import type { ExtensionContext, TextEditor } from 'vscode';
import { QueryParametersManager } from '../src/query/queryParametersManager';

function createUri(scheme: 'file' | 'untitled', path: string) {
  return {
    scheme,
    fsPath: scheme === 'file' ? path : '',
    path,
    toString: () => `${scheme}://${path.replace(/^\//u, '')}`,
  };
}

function createEditor(uri: ReturnType<typeof createUri>, text: string): TextEditor {
  const lines = text.split('\n');
  const offsetAt = (position: { line: number; character: number }): number => {
    let offset = 0;
    for (let index = 0; index < position.line; index += 1) {
      offset += lines[index]?.length ?? 0;
      offset += 1;
    }

    return offset + position.character;
  };

  return {
    document: {
      uri,
      languageId: 'sql',
      version: 1,
      fileName: uri.path,
      getText: (range?: { start: { line: number; character: number }; end: { line: number; character: number } }) =>
        range ? text.slice(offsetAt(range.start), offsetAt(range.end)) : text,
      offsetAt,
    },
    selection: {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 0 },
    },
  } as unknown as TextEditor;
}

function createContext(initialState: Record<string, Record<string, { type: string; rawValue: string }>> = {}) {
  let storedState = JSON.parse(JSON.stringify(initialState));

  return {
    context: {
      extensionUri: {
        path: '/extension-root',
        fsPath: '/extension-root',
      },
      globalState: {
        get: vi.fn((_key: string, defaultValue: unknown) => (Object.keys(storedState).length > 0 ? storedState : defaultValue)),
        update: vi.fn(async (_key: string, value: unknown) => {
          storedState = JSON.parse(JSON.stringify(value ?? {}));
        }),
      },
    } as unknown as ExtensionContext,
    readState: () => JSON.parse(JSON.stringify(storedState)),
  };
}

function createWebviewHarness() {
  let receiveMessage: ((message: unknown) => void) | undefined;

  return {
    view: {
      webview: {
        html: '',
        cspSource: 'vscode-resource:',
        options: undefined as Record<string, unknown> | undefined,
        asWebviewUri: vi.fn((value: { path?: string; fsPath?: string }) => `webview:${value.path ?? value.fsPath ?? ''}`),
        postMessage: vi.fn(async (_message: unknown) => true),
        onDidReceiveMessage: vi.fn((listener: (message: unknown) => void) => {
          receiveMessage = listener;
          return { dispose: vi.fn() };
        }),
      },
      onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
    } as unknown as import('vscode').WebviewView,
    async sendMessage(message: unknown) {
      receiveMessage?.(message);
      await Promise.resolve();
    },
  };
}

function configuration() {
  return {
    resultGridPageSize: 100,
    resultGridMaxRows: 100000,
    resultGridDefaultView: 'grid' as const,
    resultGridDetachPosition: 'beside' as const,
    queryTimeoutSeconds: 300,
    executeOnSelection: true,
    blockMutations: true,
    chartDefaultType: 'bar' as const,
    chartRespectTheme: true,
    nativeThreads: 0,
  };
}

describe('QueryParametersManager', () => {
  beforeEach(() => {
    vscodeState.activeTextEditor = undefined;
    vscodeState.activeEditorListeners.length = 0;
    vscodeState.selectionListeners.length = 0;
    vscodeState.changeDocumentListeners.length = 0;
    vscodeState.renameFileListeners.length = 0;
    vscodeState.deleteFileListeners.length = 0;
    vscodeState.closeDocumentListeners.length = 0;
    vscodeState.configurationListeners.length = 0;
    vscodeState.executeCommand.mockReset();
    vscodeState.openTextDocument.mockReset();
    vscodeState.showTextDocument.mockReset();
    vscodeState.setTextDocumentLanguage.mockReset();
    sqlParserMocks.extractNamedParameters.mockReset();
    vi.useRealTimers();
  });

  it('reuses the cached extraction result for the same document version and scope', async () => {
    const editor = createEditor(createUri('file', '/workspace/query.sql'), 'SELECT * FROM demo WHERE id = $customer_id');
    vscodeState.activeTextEditor = editor;
    sqlParserMocks.extractNamedParameters.mockReturnValue([
      {
        name: 'customer_id',
        placeholder: '$customer_id',
        occurrences: [{ start: 30, end: 42 }],
      },
    ]);
    const { context } = createContext();
    const manager = new QueryParametersManager(context, configuration);

    await manager.resolveExecutableInput(editor, configuration());
    await manager.resolveExecutableInput(editor, configuration());

    expect(sqlParserMocks.extractNamedParameters).toHaveBeenCalledTimes(1);
  });

  it('restores persisted values for a file-scoped parameterized query', async () => {
    const sql = 'SELECT $limit';
    const editor = createEditor(createUri('file', '/workspace/query.sql'), sql);
    vscodeState.activeTextEditor = editor;
    sqlParserMocks.extractNamedParameters.mockReturnValue([
      {
        name: 'limit',
        placeholder: '$limit',
        occurrences: [{ start: sql.indexOf('$limit'), end: sql.indexOf('$limit') + '$limit'.length }],
      },
    ]);
    const { context } = createContext({
      'file://workspace/query.sql': {
        limit: { type: 'number', rawValue: '25' },
      },
    });
    const manager = new QueryParametersManager(context, configuration);

    const resolution = await manager.resolveExecutableInput(editor, configuration());

    expect(resolution.kind).toBe('resolved');
    if (resolution.kind === 'resolved') {
      expect(resolution.input.sql).toBe('SELECT 25');
    }
  });

  it('resolves parameters when the parser returns startOffset and endOffset', async () => {
    const sql = 'SELECT $multiplier';
    const editor = createEditor(createUri('file', '/workspace/query.sql'), sql);
    vscodeState.activeTextEditor = editor;
    sqlParserMocks.extractNamedParameters.mockReturnValue([
      {
        name: 'multiplier',
        placeholder: '$multiplier',
        occurrences: [
          {
            startOffset: sql.indexOf('$multiplier'),
            endOffset: sql.indexOf('$multiplier') + '$multiplier'.length,
          },
        ],
      },
    ]);
    const { context } = createContext({
      'file://workspace/query.sql': {
        multiplier: { type: 'number', rawValue: '1.5' },
      },
    });
    const manager = new QueryParametersManager(context, configuration);

    const resolution = await manager.resolveExecutableInput(editor, configuration());

    expect(resolution.kind).toBe('resolved');
    if (resolution.kind === 'resolved') {
      expect(resolution.input.sql).toBe('SELECT 1.5');
    }
  });

  it('blocks unresolved parameter runs and focuses the parameters view', async () => {
    const sql = 'SELECT $limit';
    const editor = createEditor(createUri('file', '/workspace/query.sql'), sql);
    vscodeState.activeTextEditor = editor;
    sqlParserMocks.extractNamedParameters.mockReturnValue([
      {
        name: 'limit',
        placeholder: '$limit',
        occurrences: [{ start: sql.indexOf('$limit'), end: sql.indexOf('$limit') + '$limit'.length }],
      },
    ]);
    const { context } = createContext();
    const manager = new QueryParametersManager(context, configuration);

    const resolution = await manager.resolveExecutableInput(editor, configuration());

    expect(resolution.kind).toBe('blocked');
    expect(vscodeState.executeCommand).toHaveBeenCalledWith('dbeagle.parameters.focus');
  });

  it('keeps untitled values in memory without writing them to global state', async () => {
    const sql = 'SELECT $limit';
    const editor = createEditor(createUri('untitled', '/scratch/query.sql'), sql);
    vscodeState.activeTextEditor = editor;
    sqlParserMocks.extractNamedParameters.mockReturnValue([
      {
        name: 'limit',
        placeholder: '$limit',
        occurrences: [{ start: sql.indexOf('$limit'), end: sql.indexOf('$limit') + '$limit'.length }],
      },
    ]);
    const { context } = createContext();
    const manager = new QueryParametersManager(context, configuration);
    const harness = createWebviewHarness();

    manager.resolveWebviewView(harness.view);
    await harness.sendMessage({ type: 'ready' });
    await harness.sendMessage({ type: 'updateParameter', name: 'limit', valueType: 'number' });
    await harness.sendMessage({ type: 'updateParameter', name: 'limit', rawValue: '7' });

    const resolution = await manager.resolveExecutableInput(editor, configuration());

    expect(resolution.kind).toBe('resolved');
    if (resolution.kind === 'resolved') {
      expect(resolution.input.sql).toBe('SELECT 7');
    }
    expect(context.globalState.update).not.toHaveBeenCalled();
  });

  it('migrates persisted parameter values when files are renamed', async () => {
    const oldUri = createUri('file', '/workspace/old.sql');
    const newUri = createUri('file', '/workspace/new.sql');
    const sql = 'SELECT $limit';
    const oldEditor = createEditor(oldUri, sql);
    vscodeState.activeTextEditor = oldEditor;
    sqlParserMocks.extractNamedParameters.mockReturnValue([
      {
        name: 'limit',
        placeholder: '$limit',
        occurrences: [{ start: sql.indexOf('$limit'), end: sql.indexOf('$limit') + '$limit'.length }],
      },
    ]);
    const { context, readState } = createContext({
      'file://workspace/old.sql': {
        limit: { type: 'number', rawValue: '12' },
      },
    });
    const manager = new QueryParametersManager(context, configuration);

    for (const listener of vscodeState.renameFileListeners) {
      await listener({
        files: [{ oldUri, newUri }],
      });
    }

    const newEditor = createEditor(newUri, sql);
    vscodeState.activeTextEditor = newEditor;
    for (const listener of vscodeState.activeEditorListeners) {
      listener(newEditor);
    }

    const resolution = await manager.resolveExecutableInput(newEditor, configuration());

    expect(readState()).toEqual({
      'file://workspace/new.sql': {
        limit: { type: 'number', rawValue: '12' },
      },
    });
    expect(resolution.kind).toBe('resolved');
    if (resolution.kind === 'resolved') {
      expect(resolution.input.sql).toBe('SELECT 12');
    }
  });

  it('clears the visible parameters and flushes the persisted state', async () => {
    const sql = 'SELECT $limit';
    const editor = createEditor(createUri('file', '/workspace/query.sql'), sql);
    vscodeState.activeTextEditor = editor;
    sqlParserMocks.extractNamedParameters.mockReturnValue([
      {
        name: 'limit',
        placeholder: '$limit',
        occurrences: [{ start: sql.indexOf('$limit'), end: sql.indexOf('$limit') + '$limit'.length }],
      },
    ]);
    const { context, readState } = createContext({
      'file://workspace/query.sql': {
        limit: { type: 'number', rawValue: '10' },
      },
    });
    const manager = new QueryParametersManager(context, configuration);

    await manager.clearVisibleParameters(editor);
    const resolution = await manager.resolveExecutableInput(editor, configuration());

    expect(readState()).toEqual({});
    expect(context.globalState.update).toHaveBeenCalledWith('dbeagle.queryParameters', {});
    expect(resolution.kind).toBe('blocked');
  });
});
