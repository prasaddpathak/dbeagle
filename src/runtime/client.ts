import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { MAX_RPC_BYTES, type RpcResponse } from './protocol';

export interface RuntimeClientOptions {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly onDiagnostic?: (message: string) => void;
}

export class RuntimeRpcError extends Error {
  constructor(message: string, readonly code: number) { super(message); }
}

/** Private process per host. A dead process never causes an automatic replay of SQL. */
export class RuntimeClient {
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  private buffer = '';
  private starting?: Promise<void>;
  private disposed = false;
  private readonly sessions = new Map<string, unknown>();
  constructor(private readonly options: RuntimeClientOptions) {}

  private async start(): Promise<void> {
    if (this.disposed) throw new Error('DBeagle runtime client has been disposed.');
    if (this.starting) return this.starting;
    if (this.child) return;
    this.starting = this.launch();
    try { await this.starting; } finally { this.starting = undefined; }
  }

  private async launch(): Promise<void> {
    const child = spawn(this.options.executable, [...this.options.args], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: this.options.env ?? process.env,
    });
    this.child = child;
    this.buffer = '';
    const failed = (error: Error) => {
      if (this.child !== child) return;
      this.child = undefined;
      for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
      this.pending.clear();
    };
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.on('exit', (code, signal) => failed(new Error(`DBeagle backend exited (${signal ?? code}). Active query outcomes may be unknown; they were not retried.`)));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (value: string) => this.options.onDiagnostic?.(value));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (value: string) => {
      if (this.child !== child) return;
      this.buffer += value;
      let newline: number;
      while ((newline = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, newline); this.buffer = this.buffer.slice(newline + 1);
        if (Buffer.byteLength(line) > MAX_RPC_BYTES) { child.kill(); failed(new Error('Backend response exceeds limit.')); return; }
        try {
          const response = JSON.parse(line) as RpcResponse;
          if (response.jsonrpc !== '2.0' || typeof response.id !== 'number') throw new Error('Invalid backend response.');
          const entry = this.pending.get(response.id);
          if (!entry) continue;
          clearTimeout(entry.timer); this.pending.delete(response.id);
          if (response.error) entry.reject(new RuntimeRpcError(response.error.message, response.error.code)); else entry.resolve(response.result);
        } catch { child.kill(); failed(new Error('DBeagle backend sent an invalid protocol message.')); return; }
      }
      if (Buffer.byteLength(this.buffer) > MAX_RPC_BYTES) { child.kill(); failed(new Error('Backend response exceeds limit.')); }
    });
    try {
      const info = await this.send('system.info', {}, 10_000) as { protocolVersion?: number };
      if (info.protocolVersion !== 1) throw new Error('DBeagle application protocol mismatch. Install a matching runtime.');
      // Only restore credentials/configuration. Never replay database operations.
      for (const session of this.sessions.values()) await this.send('connections.session', session);
    } catch (error) {
      child.kill();
      failed(error instanceof Error ? error : new Error('Backend initialization failed.'));
      throw error;
    }
  }

  private send(method: string, params: unknown, timeoutMs = 330_000): Promise<unknown> {
    const child = this.child;
    if (!child) return Promise.reject(new Error('DBeagle backend is unavailable.'));
    const id = this.nextId++;
    const text = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    if (Buffer.byteLength(text) > MAX_RPC_BYTES) return Promise.reject(new Error('Request exceeds transport limit.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`DBeagle ${method} timed out. The request was not retried.`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(text, error => {
        if (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
      });
    });
  }

  async invoke(method: string, params: unknown = {}): Promise<unknown> {
    await this.start();
    const result = await this.send(method, params);
    if (method === 'connections.session') {
      const session = params as { profile: { id: string } };
      this.sessions.set(session.profile.id, structuredClone(params));
    } else if (method === 'connections.disconnect' || method === 'connections.remove') {
      this.sessions.delete((params as { connectionId: string }).connectionId);
    }
    return result;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.sessions.clear();
    const child = this.child;
    if (!child) return;
    child.stdin.end();
    await new Promise<void>(resolve => {
      const timeout = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 6000);
      child.once('exit', () => { clearTimeout(timeout); resolve(); });
    });
  }
}
