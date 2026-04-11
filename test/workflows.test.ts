import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const workspaceRoot = path.resolve(__dirname, '..');

describe('workflow guards', () => {
  it('keeps benchmark budgets out of GitHub workflows', () => {
    const workflow = readFileSync(path.join(workspaceRoot, '.github', 'workflows', 'ci.yml'), 'utf8');

    expect(workflow).not.toMatch(/Run Rust benchmark budgets/u);
    expect(workflow).not.toMatch(/npm run bench:rust/u);
  });

  it('validates releases before packaging VSIX artifacts', () => {
    const workflow = readFileSync(path.join(workspaceRoot, '.github', 'workflows', 'release.yml'), 'utf8');

    expect(workflow).toMatch(/validate:/u);
    expect(workflow).toMatch(/needs:\s*validate/u);
    expect(workflow).not.toMatch(/npm run bench:rust/u);
  });
});
