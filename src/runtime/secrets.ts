import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { SecretProvider, SecretReference } from './contracts';
const run = promisify(execFile);

/** Secrets never fall back to a plaintext file. Environment references are explicitly named. */
export class SystemSecretProvider implements SecretProvider {
  async get(ref: SecretReference): Promise<string | undefined> {
    if (ref.kind === 'env') return process.env[ref.name];
    this.requireMac();
    try {
      const result = await run('/usr/bin/security', ['find-generic-password', '-s', 'DBeagle', '-a', ref.name, '-w']);
      return result.stdout.replace(/\r?\n$/, '');
    } catch (error) {
      if ((error as { code?: number }).code === 44) return undefined;
      throw new Error('Could not read DBeagle credential from macOS Keychain.');
    }
  }
  async set(ref: SecretReference, value: string): Promise<void> {
    if (ref.kind === 'env') throw new Error('Environment secrets must be configured outside DBeagle.');
    this.requireMac();
    try {
      // Feed the interactive command through stdin so credentials never appear in argv.
      const quote = (text: string): string => {
        if (/[\r\n\0]/.test(text)) throw new Error('Keychain values cannot contain line breaks.');
        return '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
      };
      const command = `add-generic-password -U -s DBeagle -a ${quote(ref.name)} -w ${quote(value)}\n`;
      await new Promise<void>((resolve, reject) => {
        const child = spawn('/usr/bin/security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
        let failed = false;
        child.stderr.on('data', (chunk: Buffer) => { if (/error|failed|SecKeychain/i.test(chunk.toString())) failed = true; });
        child.once('error', reject);
        child.once('close', code => code === 0 && !failed ? resolve() : reject(new Error('Keychain write failed.')));
        child.stdin.on('error', reject);
        child.stdin.end(command);
      });
    }
    catch { throw new Error('Could not save DBeagle credential to macOS Keychain.'); }
  }
  async delete(ref: SecretReference): Promise<void> {
    if (ref.kind === 'env') return;
    this.requireMac();
    try { await run('/usr/bin/security', ['delete-generic-password', '-s', 'DBeagle', '-a', ref.name]); }
    catch (error) { if ((error as {code?: number}).code !== 44) throw new Error('Could not delete DBeagle credential.'); }
  }
  private requireMac(): void {
    if (process.platform !== 'darwin') throw new Error('Use an explicit environment secret reference on this platform.');
  }
}
