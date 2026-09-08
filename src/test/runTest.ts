import path from 'node:path';
import { existsSync } from 'node:fs';

import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
  const extensionDevelopmentPath = path.resolve(__dirname, '../..');
  const extensionTestsPath = path.resolve(__dirname, './suite/index.js');

  let vscodeExecutablePath = process.env.VSCODE_EXECUTABLE_PATH ?? await downloadAndUnzipVSCode();
  // Recent macOS VS Code builds renamed Electron to Code; older test-electron
  // releases still resolve the former executable name.
  if (process.platform === 'darwin' && !existsSync(vscodeExecutablePath)) {
    const renamed = path.join(path.dirname(vscodeExecutablePath), 'Code');
    if (existsSync(renamed)) vscodeExecutablePath = renamed;
  }
  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath,
    extensionTestsPath,
    launchArgs: [extensionDevelopmentPath, '--disable-extensions'],
  });
}

main().catch((error) => {
  console.error('Failed to run VS Code extension tests.');
  console.error(error);
  process.exitCode = 1;
});
