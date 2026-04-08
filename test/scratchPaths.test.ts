import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isScratchUriForRoot } from '../src/scratches/scratchPaths';

function createUri(fsPath: string): import('vscode').Uri {
  return {
    fsPath,
    path: fsPath,
    toString: () => `file://${fsPath}`,
  } as import('vscode').Uri;
}

describe('scratchPaths', () => {
  it('accepts scratch files inside the root even when the file name starts with two dots', () => {
    const scratchRoot = createUri(path.join('/workspace', 'scratches'));
    const scratchFile = createUri(path.join('/workspace', 'scratches', '..hidden.sql'));

    expect(isScratchUriForRoot(scratchRoot, scratchFile)).toBe(true);
  });

  it('rejects scratch files outside the root', () => {
    const scratchRoot = createUri(path.join('/workspace', 'scratches'));
    const outsideFile = createUri(path.join('/workspace', 'outside.sql'));

    expect(isScratchUriForRoot(scratchRoot, outsideFile)).toBe(false);
  });
});
