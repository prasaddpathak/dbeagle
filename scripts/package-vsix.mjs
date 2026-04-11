/* global console, process */

import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(scriptDirectory, '..');
const workspaceRequire = createRequire(import.meta.url);

const targetFlagIndex = process.argv.indexOf('--target');
const outputFlagIndex = process.argv.indexOf('--output');

if (targetFlagIndex === -1 || outputFlagIndex === -1) {
  console.error('Usage: node ./scripts/package-vsix.mjs --target <vsce-target> --output <path/to/file.vsix>');
  process.exit(1);
}

const target = process.argv[targetFlagIndex + 1];
const outputArgument = process.argv[outputFlagIndex + 1];

if (!target || !outputArgument || outputArgument.startsWith('--')) {
  console.error('Error: --target and --output both require values.');
  console.error('Usage: node ./scripts/package-vsix.mjs --target <vsce-target> --output <path/to/file.vsix>');
  process.exit(1);
}

const outputPath = path.resolve(workspaceRoot, outputArgument);

const nativeBinaryByTarget = {
  'darwin-arm64': 'index.darwin-arm64.node',
  'darwin-x64': 'index.darwin-x64.node',
  'linux-x64': 'index.linux-x64-gnu.node',
  'win32-x64': 'index.win32-x64-msvc.node',
};

const nativeBinaryName = nativeBinaryByTarget[target];
if (!nativeBinaryName) {
  console.error(`Unsupported VSIX target '${target}'.`);
  process.exit(1);
}

const requiredPaths = [
  path.join(workspaceRoot, 'package.json'),
  path.join(workspaceRoot, '.vscodeignore'),
  path.join(workspaceRoot, 'README.md'),
  path.join(workspaceRoot, 'CHANGELOG.md'),
  path.join(workspaceRoot, 'SUPPORT.md'),
  path.join(workspaceRoot, 'LICENSE'),
  path.join(workspaceRoot, 'dist', 'extension.js'),
  path.join(workspaceRoot, 'dist', 'webview'),
  path.join(workspaceRoot, 'dist', 'sql-parser'),
  path.join(workspaceRoot, 'native', nativeBinaryName),
  path.join(workspaceRoot, 'resources'),
];

const missingPath = requiredPaths.find((entry) => !existsSync(entry));
if (missingPath) {
  console.error(`Missing packaging input: ${missingPath}`);
  process.exit(1);
}

mkdirSync(path.dirname(outputPath), { recursive: true });

const stagingDirectory = mkdtempSync(path.join(os.tmpdir(), 'dbeagle-vsix-'));
const stagingNativeDirectory = path.join(stagingDirectory, 'native');

try {
  const packageJson = JSON.parse(readFileSync(path.join(workspaceRoot, 'package.json'), 'utf8'));
  if (packageJson.scripts && typeof packageJson.scripts === 'object') {
    delete packageJson.scripts['vscode:prepublish'];
  }
  writeFileSync(path.join(stagingDirectory, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`);
  cpSync(path.join(workspaceRoot, '.vscodeignore'), path.join(stagingDirectory, '.vscodeignore'));
  cpSync(path.join(workspaceRoot, 'README.md'), path.join(stagingDirectory, 'README.md'));
  cpSync(path.join(workspaceRoot, 'CHANGELOG.md'), path.join(stagingDirectory, 'CHANGELOG.md'));
  cpSync(path.join(workspaceRoot, 'SUPPORT.md'), path.join(stagingDirectory, 'SUPPORT.md'));
  cpSync(path.join(workspaceRoot, 'LICENSE'), path.join(stagingDirectory, 'LICENSE'));
  cpSync(path.join(workspaceRoot, 'dist'), path.join(stagingDirectory, 'dist'), { recursive: true });
  cpSync(path.join(workspaceRoot, 'resources'), path.join(stagingDirectory, 'resources'), { recursive: true });

  mkdirSync(stagingNativeDirectory, { recursive: true });
  cpSync(path.join(workspaceRoot, 'native', nativeBinaryName), path.join(stagingNativeDirectory, nativeBinaryName));

  const vsceEntrypoint = workspaceRequire.resolve('@vscode/vsce/vsce');
  const result = spawnSync(
    process.execPath,
    [
      vsceEntrypoint,
      'package',
      '--target',
      target,
      '--out',
      outputPath,
      '--no-dependencies',
      '--githubBranch',
      'master',
      '--skip-license',
    ],
    {
      cwd: stagingDirectory,
      stdio: 'inherit',
    },
  );

  if (result.error) {
    throw result.error;
  }

  process.exit(result.status ?? 1);
} finally {
  rmSync(stagingDirectory, { force: true, recursive: true });
}
