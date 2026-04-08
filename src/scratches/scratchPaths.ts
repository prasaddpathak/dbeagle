import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { Uri } from 'vscode';

export const SCRATCH_FILE_EXTENSION = '.sql';

export function isScratchUriForRoot(scratchRootUri: Uri, uri: Uri): boolean {
  if (typeof uri.fsPath !== 'string' || uri.fsPath.length === 0) {
    return false;
  }

  const relativePath = path.relative(
    path.normalize(scratchRootUri.fsPath),
    path.normalize(uri.fsPath),
  );
  if (
    !relativePath ||
    relativePath === '..' ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  ) {
    return false;
  }

  return normalizeRelativePath(relativePath).toLowerCase().endsWith(SCRATCH_FILE_EXTENSION);
}

export async function ensureScratchRoot(scratchRootUri: Uri): Promise<void> {
  await mkdir(scratchRootUri.fsPath, { recursive: true });
}

export async function buildNextScratchPath(scratchRootUri: Uri): Promise<string> {
  const baseName = `scratch-${formatScratchFileTimestamp(new Date())}`;
  let fileName = `${baseName}${SCRATCH_FILE_EXTENSION}`;
  let filePath = path.join(scratchRootUri.fsPath, fileName);
  let counter = 2;

  while (await pathExists(filePath)) {
    fileName = `${baseName}-${counter}${SCRATCH_FILE_EXTENSION}`;
    filePath = path.join(scratchRootUri.fsPath, fileName);
    counter += 1;
  }

  return filePath;
}

export function toScratchMetadataKey(scratchRootUri: Uri, uri: Uri): string {
  return normalizeRelativePath(path.relative(scratchRootUri.fsPath, uri.fsPath));
}

export function normalizeScratchFileName(value: string): string {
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

function normalizeRelativePath(value: string): string {
  return value.split(path.sep).join('/');
}

function formatScratchFileTimestamp(date: Date): string {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function pad(value: number): string {
  return value.toString().padStart(2, '0');
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}
