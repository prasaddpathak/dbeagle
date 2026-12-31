import { access, chmod, copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const target = `${process.platform}-${process.arch}`;
const output = path.join(root, 'artifacts', `dbeagle-${target}`);
const suffix = process.platform === 'linux' ? '-gnu' : process.platform === 'win32' ? '-msvc' : '';
const nativeName = `index.${target}${suffix}.node`;
await access(path.join(root, 'dist/cli.js'));
await access(path.join(root, 'native', nativeName));
await access(path.join(root, 'dist/sql-parser/sql_parser.js'));
await rm(output, { recursive: true, force: true });
await mkdir(path.join(output, 'dist'), { recursive: true });
await mkdir(path.join(output, 'native'), { recursive: true });
await copyFile(path.join(root, 'dist/cli.js'), path.join(output, 'dist/cli.js'));
await cp(path.join(root, 'dist/sql-parser'), path.join(output, 'dist/sql-parser'), { recursive: true });
await copyFile(path.join(root, 'native', nativeName), path.join(output, 'native', nativeName));
await copyFile(process.execPath, path.join(output, process.platform === 'win32' ? 'node.exe' : 'node'));
await copyFile(path.join(root, 'LICENSE'), path.join(output, 'LICENSE'));
await mkdir(path.join(output, 'licenses'));
// Preserve third-party license notices for code incorporated into the JS bundle.
const dependencies = spawnSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' });
for (const folder of dependencies.stdout.trim().split(/\r?\n/).filter(p => p.includes('node_modules'))) {
  const label = path.relative(path.join(root, 'node_modules'), folder).replaceAll(path.sep, '_');
  for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'NOTICE', 'NOTICE.txt']) {
    try { await copyFile(path.join(folder, name), path.join(output, 'licenses', `${label}_${name}`)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
// Node embeds its complete third-party license text in the release LICENSE.
const license = await fetch(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`);
if (!license.ok) throw new Error('Unable to obtain bundled Node license.');
await writeFile(path.join(output, 'licenses/NODE-LICENSE'), await license.text());
await writeFile(path.join(output, 'package.json'), JSON.stringify({ name: 'dbeagle-runtime', version: manifest.version, license: 'MIT', private: true }, null, 2));
if (process.platform === 'win32') {
  await writeFile(path.join(output, 'dbeagle.cmd'), '@echo off\r\n"%~dp0node.exe" "%~dp0dist\\cli.js" %*\r\n');
} else {
  await writeFile(path.join(output, 'dbeagle'), '#!/bin/sh\nDBEAGLE_INSTALL_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$DBEAGLE_INSTALL_DIR/node" "$DBEAGLE_INSTALL_DIR/dist/cli.js" "$@"\n');
  await chmod(path.join(output, 'dbeagle'), 0o755);
  await chmod(path.join(output, 'node'), 0o755);
}
const check = spawnSync(path.join(output, process.platform === 'win32' ? 'node.exe' : 'node'), [path.join(output, 'dist/cli.js'), 'doctor', '--json'], { encoding: 'utf8' });
if (check.status !== 0) throw new Error(`Packaged runtime failed doctor: ${check.stderr || check.stdout}`);
const doctor = JSON.parse(check.stdout);
// The build host's absolute path is private and becomes invalid after extraction.
delete doctor.root;
await writeFile(path.join(output, 'BUILD.json'), JSON.stringify({ version: manifest.version, node: process.version, target, bundledAt: new Date().toISOString(), doctor }, null, 2));
const archive = `${output}.tar.gz`;
const tar = spawnSync('tar', ['-czf', archive, '-C', path.dirname(output), path.basename(output)], { stdio: 'inherit' });
if (tar.status !== 0) throw new Error('Failed to archive runtime.');
const digest = createHash('sha256').update(await readFile(archive)).digest('hex');
await writeFile(`${archive}.sha256`, `${digest}  ${path.basename(archive)}\n`);
console.log(`Packaged ${archive}`);
