import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const workspaceRoot = path.resolve(__dirname, '..');

describe('workflow guards', () => {
  it('runs benchmark budgets in CI', () => {
    const workflow = readFileSync(path.join(workspaceRoot, '.github', 'workflows', 'ci.yml'), 'utf8');

    expect(workflow).toMatch(/Run Rust benchmark budgets/u);
    expect(workflow).toMatch(/npm run bench:rust/u);
  });

  it('validates releases before packaging VSIX artifacts', () => {
    const workflow = readFileSync(path.join(workspaceRoot, '.github', 'workflows', 'release.yml'), 'utf8');

    expect(workflow).toMatch(/validate:/u);
    expect(workflow).toMatch(/needs:\s*validate/u);
    expect(workflow).toMatch(/Run Rust benchmark budgets/u);
  });
});
