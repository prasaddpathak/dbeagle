import { readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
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
export {
  describeScratchActivity,
  formatScratchTimestamp,
} from './scratchPresentation';
import {
  compareScratchEntries,
} from './scratchPresentation';
import {
  SCRATCH_FILE_EXTENSION,
  buildNextScratchPath,
  ensureScratchRoot,
  isScratchUriForRoot,
  normalizeScratchFileName,
  pathExists,
  toScratchMetadataKey,
} from './scratchPaths';

type ScratchRecencyMap = Record<string, string>;

export interface ScratchEntry {
  readonly uri: Uri;
  readonly fileName: string;
  readonly relativePath: string;
  readonly modifiedAt: string;
  readonly lastOpenedAt?: string;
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
    return isScratchUriForRoot(this.scratchRootUri, uri);
  }

  async createScratch(): Promise<Uri> {
    await ensureScratchRoot(this.scratchRootUri);
    const scratchUri = Uri.file(await buildNextScratchPath(this.scratchRootUri));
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
    await ensureScratchRoot(this.scratchRootUri);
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
    const key = toScratchMetadataKey(this.scratchRootUri, uri);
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
    const oldKey = toScratchMetadataKey(this.scratchRootUri, uri);
    const newKey = toScratchMetadataKey(this.scratchRootUri, nextUri);
    if (metadata[oldKey]) {
      metadata[newKey] = metadata[oldKey];
      delete metadata[oldKey];
      await this.context.globalState.update(SCRATCH_RECENCY_KEY, metadata);
    }

    this.onDidChangeScratchesEmitter.fire();
    return nextUri;
  }

  async listScratches(): Promise<ScratchEntry[]> {
    await ensureScratchRoot(this.scratchRootUri);
    const metadata = await this.loadRecencyMetadata();
    const entries = await readdir(this.scratchRootUri.fsPath, { withFileTypes: true });
    const scratchFiles = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(SCRATCH_FILE_EXTENSION))
      .map((entry) => entry.name);

    const scratches = await Promise.all(
      scratchFiles.map(async (fileName) => {
        const uri = Uri.file(path.join(this.scratchRootUri.fsPath, fileName));
        const fileStat = await stat(uri.fsPath);
        const relativePath = toScratchMetadataKey(this.scratchRootUri, uri);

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
      const oldKey = oldIsScratch ? toScratchMetadataKey(this.scratchRootUri, file.oldUri) : undefined;
      const newKey = newIsScratch ? toScratchMetadataKey(this.scratchRootUri, file.newUri) : undefined;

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

      const key = toScratchMetadataKey(this.scratchRootUri, file);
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
    metadata[toScratchMetadataKey(this.scratchRootUri, uri)] = new Date().toISOString();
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
}
