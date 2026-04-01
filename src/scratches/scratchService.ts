import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  commands,
  Disposable,
  Event,
  EventEmitter,
  ExtensionContext,
  TextDocument,
  Uri,
  window,
  workspace,
} from 'vscode';

const SCRATCH_DIRECTORY_NAME = 'scratches';
const SCRATCH_RECENCY_KEY = 'dbeagle.scratchRecency';
const SCRATCH_FILE_EXTENSION = '.sql';

type ScratchRecencyMap = Record<string, string>;

export interface ScratchEntry {
  readonly uri: Uri;
  readonly fileName: string;
  readonly relativePath: string;
  readonly modifiedAt: string;
  readonly lastOpenedAt?: string;
}

export function compareScratchEntries(left: ScratchEntry, right: ScratchEntry): number {
  const leftOpenedAt = parseTimestamp(left.lastOpenedAt);
  const rightOpenedAt = parseTimestamp(right.lastOpenedAt);
  if (leftOpenedAt !== rightOpenedAt) {
    return rightOpenedAt - leftOpenedAt;
  }

  const leftModifiedAt = parseTimestamp(left.modifiedAt);
  const rightModifiedAt = parseTimestamp(right.modifiedAt);
  if (leftModifiedAt !== rightModifiedAt) {
    return rightModifiedAt - leftModifiedAt;
  }

  return left.fileName.localeCompare(right.fileName);
}

export function formatScratchTimestamp(value: string | undefined): string {
  const date = value ? new Date(value) : undefined;
  if (!date || Number.isNaN(date.getTime())) {
    return 'unknown';
  }

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function describeScratchActivity(entry: Pick<ScratchEntry, 'lastOpenedAt' | 'modifiedAt'>): string {
  if (entry.lastOpenedAt) {
    return `Opened ${formatScratchTimestamp(entry.lastOpenedAt)}`;
  }

  return `Modified ${formatScratchTimestamp(entry.modifiedAt)}`;
}

export class ScratchService extends Disposable {
  private readonly onDidChangeScratchesEmitter = new EventEmitter<void>();
  private readonly scratchRootUri: Uri;

  readonly onDidChangeScratches: Event<void> = this.onDidChangeScratchesEmitter.event;

  constructor(private readonly context: ExtensionContext) {
    const subscriptions: Disposable[] = [];
    const scratchRootUri = Uri.joinPath(context.globalStorageUri, SCRATCH_DIRECTORY_NAME);
    super(() => {
      this.onDidChangeScratchesEmitter.dispose();
      for (const subscription of subscriptions) {
        subscription.dispose();
      }
    });

    this.scratchRootUri = scratchRootUri;

    subscriptions.push(
      workspace.onDidOpenTextDocument((document) => {
        void this.handleDocumentOpened(document);
      }),
      workspace.onDidSaveTextDocument((document) => {
        if (this.isScratchUri(document.uri)) {
          this.onDidChangeScratchesEmitter.fire();
        }
      }),
      workspace.onDidRenameFiles((event) => {
        void this.handleFilesRenamed(event.files);
      }),
      workspace.onDidDeleteFiles((event) => {
        void this.handleFilesDeleted(event.files);
      }),
    );
  }

  getScratchRootUri(): Uri {
    return this.scratchRootUri;
  }

  isScratchUri(uri: Uri): boolean {
    if (typeof uri.fsPath !== 'string' || uri.fsPath.length === 0) {
      return false;
    }

    const relativePath = path.relative(
      path.normalize(this.scratchRootUri.fsPath),
      path.normalize(uri.fsPath),
    );
    if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      return false;
    }

    return normalizeRelativePath(relativePath).toLowerCase().endsWith(SCRATCH_FILE_EXTENSION);
  }

  async createScratch(): Promise<Uri> {
    await this.ensureScratchRoot();
    const scratchUri = Uri.file(await this.buildNextScratchPath());
    await writeFile(scratchUri.fsPath, '', 'utf8');
    this.onDidChangeScratchesEmitter.fire();
    await this.openScratch(scratchUri);
    return scratchUri;
  }

  async openScratch(uri: Uri): Promise<void> {
    const document = await workspace.openTextDocument(uri);
    await window.showTextDocument(document);
  }

  async revealScratchFolder(): Promise<void> {
    await this.ensureScratchRoot();
    await commands.executeCommand('revealFileInOS', this.scratchRootUri);
  }

  async deleteScratch(uri: Uri): Promise<void> {
    if (!this.isScratchUri(uri)) {
      throw new Error(
        `The selected file is not a DBeagle scratch. ` +
        `scratchRoot=${this.scratchRootUri.fsPath} target=${uri.fsPath}`,
      );
    }

    await unlink(uri.fsPath);

    const metadata = await this.loadRecencyMetadata();
    const key = this.toMetadataKey(uri);
    if (metadata[key]) {
      delete metadata[key];
      await this.context.globalState.update(SCRATCH_RECENCY_KEY, metadata);
    }

    this.onDidChangeScratchesEmitter.fire();
  }

  async renameScratch(uri: Uri, requestedFileName: string): Promise<Uri> {
    if (!this.isScratchUri(uri)) {
      throw new Error(
        `The selected file is not a DBeagle scratch. ` +
        `scratchRoot=${this.scratchRootUri.fsPath} target=${uri.fsPath}`,
      );
    }

    const nextFileName = normalizeScratchFileName(requestedFileName);
    const nextUri = Uri.file(path.join(this.scratchRootUri.fsPath, nextFileName));

    if (nextUri.fsPath === uri.fsPath) {
      return nextUri;
    }

    if (await pathExists(nextUri.fsPath)) {
      throw new Error(`A scratch named ${nextFileName} already exists.`);
    }

    await rename(uri.fsPath, nextUri.fsPath);

    const metadata = await this.loadRecencyMetadata();
    const oldKey = this.toMetadataKey(uri);
    const newKey = this.toMetadataKey(nextUri);
    if (metadata[oldKey]) {
      metadata[newKey] = metadata[oldKey];
      delete metadata[oldKey];
      await this.context.globalState.update(SCRATCH_RECENCY_KEY, metadata);
    }

    this.onDidChangeScratchesEmitter.fire();
    return nextUri;
  }

  async listScratches(): Promise<ScratchEntry[]> {
    await this.ensureScratchRoot();
    const metadata = await this.loadRecencyMetadata();
    const entries = await readdir(this.scratchRootUri.fsPath, { withFileTypes: true });
    const scratchFiles = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(SCRATCH_FILE_EXTENSION))
      .map((entry) => entry.name);

    const scratches = await Promise.all(
      scratchFiles.map(async (fileName) => {
        const uri = Uri.file(path.join(this.scratchRootUri.fsPath, fileName));
        const fileStat = await stat(uri.fsPath);
        const relativePath = this.toMetadataKey(uri);

        return {
          uri,
          fileName,
          relativePath,
          modifiedAt: new Date(fileStat.mtimeMs).toISOString(),
          lastOpenedAt: metadata[relativePath],
        } satisfies ScratchEntry;
      }),
    );

    await this.pruneStaleMetadata(
      new Set(scratches.map((scratch) => scratch.relativePath)),
      metadata,
    );

    return scratches.sort(compareScratchEntries);
  }

  private async handleDocumentOpened(document: TextDocument): Promise<void> {
    if (!this.isScratchUri(document.uri)) {
      return;
    }

    await this.recordScratchOpened(document.uri);
    this.onDidChangeScratchesEmitter.fire();
  }

  private async handleFilesRenamed(files: readonly { oldUri: Uri; newUri: Uri }[]): Promise<void> {
    if (files.length === 0) {
      return;
    }

    const metadata = await this.loadRecencyMetadata();
    let changed = false;

    for (const file of files) {
      const oldIsScratch = this.isScratchUri(file.oldUri);
      const newIsScratch = this.isScratchUri(file.newUri);
      const oldKey = oldIsScratch ? this.toMetadataKey(file.oldUri) : undefined;
      const newKey = newIsScratch ? this.toMetadataKey(file.newUri) : undefined;

      if (oldKey && newKey && oldKey !== newKey && metadata[oldKey]) {
        metadata[newKey] = metadata[oldKey];
        delete metadata[oldKey];
        changed = true;
        continue;
      }

      if (oldKey && !newKey && metadata[oldKey]) {
        delete metadata[oldKey];
        changed = true;
        continue;
      }

      if (oldKey && newKey && oldKey === newKey) {
        continue;
      }
    }

    if (changed) {
      await this.context.globalState.update(SCRATCH_RECENCY_KEY, metadata);
    }

    if (files.some((file) => this.isScratchUri(file.oldUri) || this.isScratchUri(file.newUri))) {
      this.onDidChangeScratchesEmitter.fire();
    }
  }

  private async handleFilesDeleted(files: readonly Uri[]): Promise<void> {
    if (files.length === 0) {
      return;
    }

    const metadata = await this.loadRecencyMetadata();
    let changed = false;

    for (const file of files) {
      if (!this.isScratchUri(file)) {
        continue;
      }

      const key = this.toMetadataKey(file);
      if (metadata[key]) {
        delete metadata[key];
        changed = true;
      }
    }

    if (changed) {
      await this.context.globalState.update(SCRATCH_RECENCY_KEY, metadata);
    }

    if (files.some((file) => this.isScratchUri(file))) {
      this.onDidChangeScratchesEmitter.fire();
    }
  }

  private async recordScratchOpened(uri: Uri): Promise<void> {
    const metadata = await this.loadRecencyMetadata();
    metadata[this.toMetadataKey(uri)] = new Date().toISOString();
    await this.context.globalState.update(SCRATCH_RECENCY_KEY, metadata);
  }

  private async pruneStaleMetadata(existingKeys: ReadonlySet<string>, metadata: ScratchRecencyMap): Promise<void> {
    const nextMetadata = Object.fromEntries(
      Object.entries(metadata).filter(([key]) => existingKeys.has(key)),
    );

    if (Object.keys(nextMetadata).length === Object.keys(metadata).length) {
      return;
    }

    await this.context.globalState.update(SCRATCH_RECENCY_KEY, nextMetadata);
  }

  private async loadRecencyMetadata(): Promise<ScratchRecencyMap> {
    const stored = this.context.globalState.get<unknown>(SCRATCH_RECENCY_KEY, {});
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      return {};
    }

    return Object.fromEntries(
      Object.entries(stored).flatMap(([key, value]) =>
        typeof value === 'string' ? [[key, value]] : [],
      ),
    );
  }

  private async ensureScratchRoot(): Promise<void> {
    await mkdir(this.scratchRootUri.fsPath, { recursive: true });
  }

  private async buildNextScratchPath(): Promise<string> {
    const baseName = `scratch-${formatScratchFileTimestamp(new Date())}`;
    let fileName = `${baseName}${SCRATCH_FILE_EXTENSION}`;
    let filePath = path.join(this.scratchRootUri.fsPath, fileName);
    let counter = 2;

    while (await pathExists(filePath)) {
      fileName = `${baseName}-${counter}${SCRATCH_FILE_EXTENSION}`;
      filePath = path.join(this.scratchRootUri.fsPath, fileName);
      counter += 1;
    }

    return filePath;
  }

  private toMetadataKey(uri: Uri): string {
    return normalizeRelativePath(path.relative(this.scratchRootUri.fsPath, uri.fsPath));
  }
}

function pad(value: number): string {
  return value.toString().padStart(2, '0');
}

function parseTimestamp(value: string | undefined): number {
  if (!value) {
    return 0;
  }

  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function normalizeRelativePath(value: string): string {
  return value.split(path.sep).join('/');
}

function normalizeScratchFileName(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error('Scratch names cannot be empty.');
  }

  if (trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error('Scratch names cannot include folder separators.');
  }

  return trimmed.toLowerCase().endsWith(SCRATCH_FILE_EXTENSION)
    ? trimmed
    : `${trimmed}${SCRATCH_FILE_EXTENSION}`;
}

function formatScratchFileTimestamp(date: Date): string {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}
