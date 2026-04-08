import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const workspaceRoot = path.resolve(__dirname, '..');

function extractReleaseTargets(workflow: string): string[] {
  return [...workflow.matchAll(/target:\s*([A-Za-z0-9-]+)/g)].map((match) => match[1] ?? '');
}

function extractPackagedTargets(script: string): string[] {
  const mappingMatch = script.match(/const nativeBinaryByTarget = \{([\s\S]*?)\n\};/u);
  if (!mappingMatch) {
    throw new Error('Could not locate nativeBinaryByTarget in scripts/package-vsix.mjs.');
  }

  return [...mappingMatch[1].matchAll(/'([A-Za-z0-9-]+)':/g)].map((match) => match[1] ?? '');
}

describe('release packaging targets', () => {
  it('keeps the release workflow and VSIX packaging script aligned', () => {
    const workflow = readFileSync(path.join(workspaceRoot, '.github', 'workflows', 'release.yml'), 'utf8');
    const packageScript = readFileSync(path.join(workspaceRoot, 'scripts', 'package-vsix.mjs'), 'utf8');

    expect(extractReleaseTargets(workflow).sort()).toEqual(extractPackagedTargets(packageScript).sort());
  });
});
