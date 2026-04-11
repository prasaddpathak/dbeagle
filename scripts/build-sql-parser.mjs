/* global console, process */

import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(scriptDirectory, '..');
const crateDirectory = path.join(workspaceRoot, 'crates', 'sql-parser');
const outDirectory = path.join(workspaceRoot, 'dist', 'sql-parser');
const releaseBuild = process.argv.includes('--release');
const buildProfile = releaseBuild ? 'release' : 'debug';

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

const wasmPackLineTransforms = [
  {
    pattern: /Checking for the Wasm target/u,
    message: 'Verifying that the Rust WebAssembly target is available.',
  },
  {
    pattern: /Compiling to Wasm/u,
    message: 'Compiling the SQL parser crate to WebAssembly for the Node.js runtime.',
  },
  {
    pattern: /Installing wasm-bindgen/u,
    message: 'Ensuring the wasm-bindgen tooling is available for this build.',
  },
  {
    pattern: /Optional fields missing from Cargo\.toml/u,
    message:
      "Packaging metadata note: crates/sql-parser/Cargo.toml is missing 'description', 'repository', and 'license' fields.",
  },
];

function logBuildLine(message) {
  console.log(`[INFO]: ${message}`);
}

function logBuildWarning(message) {
  console.log(`[WARN]: ${message}`);
}

function formatDuration(durationMs) {
  if (durationMs < 1000) {
    return `${durationMs}ms`;
  }

  return `${(durationMs / 1000).toFixed(2)}s`;
}

function normalizeBuildLine(line) {
  const trimmed = line.trim();
  if (!trimmed) {
    return undefined;
  }

  if (/Your wasm pkg is ready to publish at /u.test(trimmed)) {
    return undefined;
  }

  if (/Done in /u.test(trimmed)) {
    return undefined;
  }

  if (
    /\[WARN\s+wasm_pack::install\]\s+could not download pre-built `wasm-bindgen`/u.test(trimmed)
  ) {
    return {
      level: 'warn',
      message:
        'Toolchain note: no prebuilt wasm-bindgen binary is available for this platform, so Cargo will build it locally.',
    };
  }

  const mappedLine = wasmPackLineTransforms.find(({ pattern }) => pattern.test(trimmed));
  if (mappedLine) {
    return {
      level: 'info',
      message: mappedLine.message,
    };
  }

  return {
    level: 'info',
    message: trimmed.replace(/^\[(?:INFO|WARN[^\]]*)\]:?\s*/u, ''),
  };
}

function collectBuildOutput(result) {
  return [result.stdout, result.stderr]
    .filter((value) => typeof value === 'string' && value.length > 0)
    .flatMap((value) => value.split(/\r?\n/u))
    .map((line) => normalizeBuildLine(line))
    .filter((line) => line !== undefined);
}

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

function resolveCargoBinPath() {
  if (process.env.CARGO_HOME) {
    return path.join(process.env.CARGO_HOME, 'bin');
  }

  return path.join(os.homedir(), '.cargo', 'bin');
}

function resolveExecutablePath(command, preferredDirectory) {
  const commandWithExtension =
    process.platform === 'win32' && !command.endsWith('.exe') ? `${command}.exe` : command;

  if (preferredDirectory) {
    const preferredPath = path.join(preferredDirectory, commandWithExtension);
    if (existsSync(preferredPath)) {
      return preferredPath;
    }
  }

  const locator = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(locator, [command], {
    cwd: workspaceRoot,
    encoding: 'utf8',
  });

  if (result.status !== 0) {
    return undefined;
  }

  const resolvedPath = result.stdout
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);

  return resolvedPath && existsSync(resolvedPath) ? resolvedPath : undefined;
}

const rustupToolchainBinPath = resolveRustupToolchainBinPath();
const cargoBinPath = resolveCargoBinPath();
const cargoExecutablePath = resolveExecutablePath('cargo', cargoBinPath);
const env = { ...process.env };

const pathEntries = [cargoBinPath, rustupToolchainBinPath].filter(
  (entry) => typeof entry === 'string' && entry.length > 0,
);

if (pathEntries.length > 0) {
  env.PATH = env.PATH
    ? `${pathEntries.join(path.delimiter)}${path.delimiter}${env.PATH}`
    : pathEntries.join(path.delimiter);
}

if (cargoExecutablePath && !env.CARGO) {
  env.CARGO = cargoExecutablePath;
}

function cleanGeneratedDirectory(directoryPath) {
  rmSync(directoryPath, { recursive: true, force: true });
}

cleanGeneratedDirectory(outDirectory);

logBuildLine('DBeagle SQL parser build');
logBuildLine(`Profile: ${buildProfile}`);
logBuildLine('Target runtime: nodejs');
logBuildLine(`Output directory: ${outDirectory}`);
logBuildLine('Preparing build directories.');

const buildStartedAt = Date.now();
const result = spawnSync('wasm-pack', args, {
  cwd: workspaceRoot,
  env,
  encoding: 'utf8',
  maxBuffer: 10 * 1024 * 1024,
});
const buildDurationMs = Date.now() - buildStartedAt;

for (const line of collectBuildOutput(result)) {
  if (line.level === 'warn') {
    logBuildWarning(line.message);
  } else {
    logBuildLine(line.message);
  }
}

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

if (result.status === 0) {
  logBuildLine(`SQL parser build completed successfully in ${formatDuration(buildDurationMs)}.`);
  logBuildLine(`Artifacts written to ${outDirectory}.`);
} else {
  console.error(`SQL parser build failed after ${formatDuration(buildDurationMs)}.`);
}

process.exit(result.status ?? 1);
