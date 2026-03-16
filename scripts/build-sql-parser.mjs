/* global console, process */

import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(scriptDirectory, '..');
const crateDirectory = path.join(workspaceRoot, 'crates', 'sql-parser');
const outDirectory = path.join(workspaceRoot, 'dist', 'sql-parser');
const legacyOutDirectory = path.join(crateDirectory, 'dist');
const releaseBuild = process.argv.includes('--release');

const args = [
  'build',
  crateDirectory,
  '--target',
  'nodejs',
  '--out-dir',
  outDirectory,
  '--out-name',
  'sql_parser',
  releaseBuild ? '--release' : '--dev',
];

function resolveRustupToolchainBinPath() {
  const result = spawnSync('rustup', ['which', 'rustc'], {
    cwd: workspaceRoot,
    encoding: 'utf8',
  });

  if (result.status !== 0) {
    return undefined;
  }

  const rustcPath = result.stdout.trim();
  return rustcPath.length > 0 ? path.dirname(rustcPath) : undefined;
}

const rustupToolchainBinPath = resolveRustupToolchainBinPath();
const env = { ...process.env };

if (rustupToolchainBinPath) {
  env.PATH = env.PATH
    ? `${rustupToolchainBinPath}${path.delimiter}${env.PATH}`
    : rustupToolchainBinPath;
}

function cleanGeneratedDirectory(directoryPath) {
  rmSync(directoryPath, { recursive: true, force: true });
}

cleanGeneratedDirectory(outDirectory);
cleanGeneratedDirectory(legacyOutDirectory);

const result = spawnSync('wasm-pack', args, {
  cwd: workspaceRoot,
  env,
  stdio: 'inherit',
});

if (result.error) {
  if (result.error.code === 'ENOENT') {
    console.error(
      'DBeagle: wasm-pack is required to build the SQL parser. Install it from https://rustwasm.github.io/wasm-pack/installer/ and rerun the build.',
    );
  } else {
    console.error(`DBeagle: failed to start wasm-pack. ${result.error.message}`);
  }
  process.exit(1);
}

process.exit(result.status ?? 1);
