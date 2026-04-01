import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeState = vi.hoisted(() => ({
  openedDocumentListeners: [] as Array<(document: { uri: { fsPath: string } }) => void>,
  savedDocumentListeners: [] as Array<(document: { uri: { fsPath: string } }) => void>,
  renamedFileListeners: [] as Array<(event: { files: readonly { oldUri: { fsPath: string }; newUri: { fsPath: string } }[] }) => void>,
  deletedFileListeners: [] as Array<(event: { files: readonly { fsPath: string }[] }) => void>,
  executeCommand: vi.fn(async (_command: string, _uri: unknown) => undefined),
  openTextDocument: vi.fn(async (uri: { fsPath: string }) => {
    const document = { uri };
    for (const listener of vscodeState.openedDocumentListeners) {
      listener(document);
    }
    return document;
  }),
  showTextDocument: vi.fn(async (_document: unknown) => undefined),
}));

vi.mock('vscode', () => ({
  Disposable: class Disposable {
    constructor(private readonly disposeCallback: () => void) {}

    dispose(): void {
      this.disposeCallback();
    }
  },
  EventEmitter: class EventEmitter<T> {
    private readonly listeners = new Set<(event: T) => void>();

    readonly event = (listener: (event: T) => void) => {
      this.listeners.add(listener);
      return {
        dispose: () => {
          this.listeners.delete(listener);
        },
      };
    };

    fire(event: T): void {
      for (const listener of this.listeners) {
        listener(event);
      }
    }

    dispose(): void {
      this.listeners.clear();
    }
  },
  Uri: {
    file: (fsPath: string) => ({
      scheme: 'file',
      fsPath,
      path: fsPath,
      toString: () => `file://${fsPath}`,
    }),
    joinPath: (base: { fsPath: string }, ...parts: string[]) => {
      const fsPath = [base.fsPath, ...parts].join('/').replace(/\/+/gu, '/');
      return {
        scheme: 'file',
        fsPath,
        path: fsPath,
        toString: () => `file://${fsPath}`,
      };
    },
  },
  commands: {
    executeCommand: vscodeState.executeCommand,
  },
  window: {
    showTextDocument: vscodeState.showTextDocument,
  },
  workspace: {
    openTextDocument: vscodeState.openTextDocument,
    onDidOpenTextDocument: vi.fn((listener: (document: { uri: { fsPath: string } }) => void) => {
      vscodeState.openedDocumentListeners.push(listener);
      return {
        dispose: vi.fn(),
      };
    }),
    onDidSaveTextDocument: vi.fn((listener: (document: { uri: { fsPath: string } }) => void) => {
      vscodeState.savedDocumentListeners.push(listener);
      return {
        dispose: vi.fn(),
      };
    }),
    onDidRenameFiles: vi.fn((listener: (event: { files: readonly { oldUri: { fsPath: string }; newUri: { fsPath: string } }[] }) => void) => {
      vscodeState.renamedFileListeners.push(listener);
      return {
        dispose: vi.fn(),
      };
    }),
    onDidDeleteFiles: vi.fn((listener: (event: { files: readonly { fsPath: string }[] }) => void) => {
      vscodeState.deletedFileListeners.push(listener);
      return {
        dispose: vi.fn(),
      };
    }),
  },
}));

import { ScratchService } from '../src/scratches/scratchService';

function createContext(globalStoragePath: string, initialMetadata: Record<string, string> = {}) {
  let metadata = { ...initialMetadata };

  return {
    context: {
      globalStorageUri: {
        scheme: 'file',
        fsPath: globalStoragePath,
        path: globalStoragePath,
        toString: () => `file://${globalStoragePath}`,
      },
      globalState: {
        get: vi.fn((_key: string, _defaultValue: unknown) => ({ ...metadata })),
        update: vi.fn(async (_key: string, value: unknown) => {
          metadata =
            value && typeof value === 'object' && !Array.isArray(value)
              ? { ...(value as Record<string, string>) }
              : {};
        }),
      },
    } as unknown as import('vscode').ExtensionContext,
    readMetadata: () => ({ ...metadata }),
  };
}

async function flushScratchEvents(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('ScratchService', () => {
  const tempDirectories: string[] = [];

  beforeEach(() => {
    vscodeState.openedDocumentListeners.length = 0;
    vscodeState.savedDocumentListeners.length = 0;
    vscodeState.renamedFileListeners.length = 0;
    vscodeState.deletedFileListeners.length = 0;
    vscodeState.executeCommand.mockReset();
    vscodeState.openTextDocument.mockClear();
    vscodeState.showTextDocument.mockReset();
    vi.useRealTimers();
  });

  afterEach(async () => {
    for (const directory of tempDirectories.splice(0)) {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('creates the scratch root, creates a .sql scratch file, and records recency on open', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-31T10:15:30.000Z'));

    const globalStoragePath = await mkdtemp(path.join(os.tmpdir(), 'dbeagle-scratch-service-'));
    tempDirectories.push(globalStoragePath);
    const { context, readMetadata } = createContext(globalStoragePath);
    const service = new ScratchService(context);

    const scratchUri = await service.createScratch();
    await flushScratchEvents();

    expect(path.basename(scratchUri.fsPath)).toMatch(/^scratch-\d{8}-\d{6}\.sql$/u);
    expect(scratchUri.fsPath).toContain(`${path.sep}scratches${path.sep}`);
    expect((await stat(path.join(globalStoragePath, 'scratches'))).isDirectory()).toBe(true);
    expect((await stat(scratchUri.fsPath)).isFile()).toBe(true);
    expect(vscodeState.openTextDocument).toHaveBeenCalledWith(scratchUri);
    expect(vscodeState.showTextDocument).toHaveBeenCalled();
    expect(readMetadata()).toHaveProperty(path.basename(scratchUri.fsPath));
  });

  it('discovers all scratch sql files and sorts by recency before modified time', async () => {
    const globalStoragePath = await mkdtemp(path.join(os.tmpdir(), 'dbeagle-scratch-service-'));
    tempDirectories.push(globalStoragePath);
    const scratchRoot = path.join(globalStoragePath, 'scratches');
    await mkdir(scratchRoot, { recursive: true });
    await writeFile(path.join(globalStoragePath, 'scratches/alpha.sql'), 'select 1');
    await writeFile(path.join(globalStoragePath, 'scratches/zeta.sql'), 'select 2');
    await writeFile(path.join(globalStoragePath, 'scratches/notes.txt'), 'ignore me');

    const olderModifiedAt = new Date('2026-03-30T09:00:00.000Z');
    const newerModifiedAt = new Date('2026-03-31T09:00:00.000Z');
    await utimes(path.join(globalStoragePath, 'scratches/alpha.sql'), olderModifiedAt, olderModifiedAt);
    await utimes(path.join(globalStoragePath, 'scratches/zeta.sql'), newerModifiedAt, newerModifiedAt);

    const { context } = createContext(globalStoragePath, {
      'alpha.sql': '2026-03-31T10:00:00.000Z',
    });
    const service = new ScratchService(context);

    const scratches = await service.listScratches();

    expect(scratches.map((scratch) => scratch.fileName)).toEqual([
      'alpha.sql',
      'zeta.sql',
    ]);
    expect(scratches.map((scratch) => scratch.relativePath)).toEqual([
      'alpha.sql',
      'zeta.sql',
    ]);
  });

  it('reconciles stale recency metadata when missing scratch files are gone', async () => {
    const globalStoragePath = await mkdtemp(path.join(os.tmpdir(), 'dbeagle-scratch-service-'));
    tempDirectories.push(globalStoragePath);
    await mkdir(path.join(globalStoragePath, 'scratches'), { recursive: true });
    await writeFile(path.join(globalStoragePath, 'scratches/live.sql'), 'select 1');

    const { context, readMetadata } = createContext(globalStoragePath, {
      'ghost.sql': '2026-03-29T10:00:00.000Z',
      'live.sql': '2026-03-31T08:00:00.000Z',
    });
    const service = new ScratchService(context);

    const scratches = await service.listScratches();

    expect(scratches.map((scratch) => scratch.fileName)).toEqual(['live.sql']);
    expect(readMetadata()).toEqual({
      'live.sql': '2026-03-31T08:00:00.000Z',
    });
    expect(context.globalState.update).toHaveBeenCalledWith('dbeagle.scratchRecency', {
      'live.sql': '2026-03-31T08:00:00.000Z',
    });
  });

  it('deletes a scratch file and clears its recency metadata', async () => {
    const globalStoragePath = await mkdtemp(path.join(os.tmpdir(), 'dbeagle-scratch-service-'));
    tempDirectories.push(globalStoragePath);
    await mkdir(path.join(globalStoragePath, 'scratches'), { recursive: true });
    const scratchPath = path.join(globalStoragePath, 'scratches', 'delete-me.sql');
    await writeFile(scratchPath, 'select 1');

    const { context, readMetadata } = createContext(globalStoragePath, {
      'delete-me.sql': '2026-03-31T08:00:00.000Z',
    });
    const service = new ScratchService(context);

    await service.deleteScratch({
      scheme: 'file',
      fsPath: scratchPath,
      path: scratchPath,
      toString: () => `file://${scratchPath}`,
    } as import('vscode').Uri);

    await expect(stat(scratchPath)).rejects.toThrow();
    expect(readMetadata()).toEqual({});
    expect(context.globalState.update).toHaveBeenCalledWith('dbeagle.scratchRecency', {});
  });

  it('renames a scratch file, preserves recency metadata, and appends .sql when omitted', async () => {
    const globalStoragePath = await mkdtemp(path.join(os.tmpdir(), 'dbeagle-scratch-service-'));
    tempDirectories.push(globalStoragePath);
    await mkdir(path.join(globalStoragePath, 'scratches'), { recursive: true });
    const scratchPath = path.join(globalStoragePath, 'scratches', 'old-name.sql');
    await writeFile(scratchPath, 'select 1');

    const { context, readMetadata } = createContext(globalStoragePath, {
      'old-name.sql': '2026-03-31T08:00:00.000Z',
    });
    const service = new ScratchService(context);

    const renamedUri = await service.renameScratch(
      {
        scheme: 'file',
        fsPath: scratchPath,
        path: scratchPath,
        toString: () => `file://${scratchPath}`,
      } as import('vscode').Uri,
      'weekly-check',
    );

    expect(renamedUri.fsPath).toBe(path.join(globalStoragePath, 'scratches', 'weekly-check.sql'));
    await expect(stat(scratchPath)).rejects.toThrow();
    expect((await stat(renamedUri.fsPath)).isFile()).toBe(true);
    expect(readMetadata()).toEqual({
      'weekly-check.sql': '2026-03-31T08:00:00.000Z',
    });
  });

  it('renaming a scratch to the same name is a no-op', async () => {
    const globalStoragePath = await mkdtemp(path.join(os.tmpdir(), 'dbeagle-scratch-service-'));
    tempDirectories.push(globalStoragePath);
    await mkdir(path.join(globalStoragePath, 'scratches'), { recursive: true });
    const scratchPath = path.join(globalStoragePath, 'scratches', 'same-name.sql');
    await writeFile(scratchPath, 'select 1');

    const { context, readMetadata } = createContext(globalStoragePath, {
      'same-name.sql': '2026-03-31T08:00:00.000Z',
    });
    const service = new ScratchService(context);

    const renamedUri = await service.renameScratch(
      {
        scheme: 'file',
        fsPath: scratchPath,
        path: scratchPath,
        toString: () => `file://${scratchPath}`,
      } as import('vscode').Uri,
      'same-name',
    );

    expect(renamedUri.fsPath).toBe(scratchPath);
    expect((await stat(scratchPath)).isFile()).toBe(true);
    expect(readMetadata()).toEqual({
      'same-name.sql': '2026-03-31T08:00:00.000Z',
    });
  });
});
