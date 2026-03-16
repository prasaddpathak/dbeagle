import { createRequire } from 'node:module';
import path from 'node:path';
import { window } from 'vscode';

import type { NativeModule } from './types';

const nativeRequire = createRequire(__filename);
let cachedNativeModule: NativeModule | undefined;

function getNativeBinaryName(): string {
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    return 'index.darwin-arm64.node';
  }

  if (process.platform === 'darwin' && process.arch === 'x64') {
    return 'index.darwin-x64.node';
  }

  if (process.platform === 'linux' && process.arch === 'arm64') {
    return 'index.linux-arm64-gnu.node';
  }

  if (process.platform === 'linux' && process.arch === 'x64') {
    return 'index.linux-x64-gnu.node';
  }

  if (process.platform === 'win32' && process.arch === 'arm64') {
    return 'index.win32-arm64-msvc.node';
  }

  if (process.platform === 'win32' && process.arch === 'x64') {
    return 'index.win32-x64-msvc.node';
  }

  throw new Error(`Unsupported native target ${process.platform}-${process.arch}.`);
}

export function resolveNativeBinaryPath(): string {
  return path.resolve(__dirname, '..', 'native', getNativeBinaryName());
}

export function loadNativeModule(): NativeModule {
  if (cachedNativeModule) {
    return cachedNativeModule;
  }

  try {
    cachedNativeModule = nativeRequire(resolveNativeBinaryPath()) as NativeModule;
    return cachedNativeModule;
  } catch (error) {
    const message =
      `DBeagle: Failed to load native module for ${process.platform}-${process.arch}. ` +
      `Build the native addon before activating the extension. ${error instanceof Error ? error.message : String(error)}`;
    void window.showErrorMessage(message);
    throw new Error(message);
  }
}
