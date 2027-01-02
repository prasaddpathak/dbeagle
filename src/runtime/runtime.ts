import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { DriverRegistry } from '../drivers/registry';
import { PostgresDriver } from '../drivers/postgresDriver';
import { MySqlDriver } from '../drivers/mysqlDriver';
import { MssqlDriver } from '../drivers/mssqlDriver';
import { VerticaDriver } from '../drivers/verticaDriver';
import { TrinoDriver } from '../drivers/trinoDriver';
import type { ConnectionConfig, DatabaseConnection, DatabaseDriver } from '../drivers/interfaces';
import { isConnectionDriverId } from '../types/connections';
import type { NativeBinding, NativeResultStoreApi, NativeStorageLimits, NativeViewOptions } from '../native/types';
import { encodePage, trimEncodeBuffer } from '../native/pageEncoder';
import type { SqlDialect } from '../sql/types';
import { SuggestionService } from './suggestions';
import { checkReadOnly, completeSql, formatSql, loadRuntimeNative, loadRuntimeParser, splitSql, type RuntimeParser } from './bindings';
import { DEFAULT_MAX_ROWS, DEFAULT_PAGE_SIZE, RUNTIME_PROTOCOL_VERSION, type ConnectionProfile, type QueryStatus, type SecretProvider, type SecretReference } from './contracts';
import { SystemSecretProvider } from './secrets';
import { settlesWithin } from '../drivers/deadlines';
import { collectGarbage } from './memory';
import { MAX_RPC_BYTES } from './protocol';

/** How long query.cancel waits for the driver before answering; the cancel carries on behind it. */
const CANCEL_WAIT_MS = 1_000;
/** How long an aborted query waits for its driver before the runtime stops waiting. Longer than the drivers' own grace. */
const ABANDON_MS = 4_000;
/** Longest a query stores pages before it lets other requests run. */
const YIELD_MS = 10;
/**
 * JSON bytes of all results kept at once. Of these, the store holds about 128 MB in memory and the rest in
 * temporary files, as far as the disk has room.
 */
const MAX_RESULT_BYTES = 4 * 1024 * 1024 * 1024;
const AGENT_PAGE_BYTES = 2 * 1024 * 1024;
/** One part of a cell. JSON makes text at most six times longer, which still fits in a message. */
const CELL_PART_BYTES = 1024 * 1024;
/** JSON bytes of rows stored or released since the last trim that make another one worth its pause. */
const TRIM_AFTER_BYTES = 32 * 1024 * 1024;
/** How long no request or query may have run before a trim. */
const TRIM_IDLE_MS = 500;

export interface RuntimeOptions {
  root?: string; rootPath?: string; dataDir?: string; mode?: 'human' | 'agent'; registry?: DriverRegistry;
  native?: NativeBinding; parser?: RuntimeParser; secrets?: SecretProvider;
  resultTtlMs?: number; shutdownTimeoutMs?: number; maxConcurrentQueries?: number; maxRetainedResults?: number; maxResultBytes?: number;
  /** What the results of this process may take as they are stored. */
  resultStorage?: NativeStorageLimits;
  /** Frees memory the process no longer needs. Only called while idle. */
  trimMemory?: () => void;
}
interface QueryState {
  status: QueryStatus; store: NativeResultStoreApi; abort: AbortController;
  bytes: number; active: boolean; task?: Promise<void>; driverQueryId?: string; connection?: DatabaseConnection;
  accessedAt?: number; columnCount: number; finalized: boolean;
}
/**
 * `wait` settles like `work`, or rejects `ms` after `signal` aborts, so a driver that cannot notice cannot
 * keep a query running. Each wait is its own promise: racing every page against one long-lived promise
 * would keep all of them in memory until the query ends.
 */
function abandonment(signal: AbortSignal, ms: number): { wait<T>(work: Promise<T>): Promise<T>; dispose(): void } {
  let timer: NodeJS.Timeout | undefined;
  let expired: Error | undefined;
  let waiting: ((error: Error) => void) | undefined;
  const expire = () => { expired = new Error('The database did not respond.'); waiting?.(expired); };
  const start = () => { timer = setTimeout(expire, ms); };
  if (signal.aborted) start(); else signal.addEventListener('abort', start, { once: true });
  return {
    wait<T>(work: Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        waiting = reject;
        work.then(value => { waiting = undefined; resolve(value); }, (error: unknown) => { waiting = undefined; reject(error); });
        if (expired) reject(expired);
      });
    },
    dispose: () => { signal.removeEventListener('abort', start); clearTimeout(timer); },
  };
}
async function waitBriefly(work: PromiseLike<unknown> | undefined, ms: number): Promise<void> {
  if (work && await settlesWithin(work, ms)) await work;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object.');
  return value as Record<string, unknown>;
}
function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required.`);
  return value;
}
function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Expected an integer between ${min} and ${max}.`);
  return value;
}
function sizeText(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${Number((bytes / 1024 ** 3).toFixed(1))} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}
/** `DBEAGLE_RESULT_MEMORY_MB` and `DBEAGLE_RESULT_DISK_MB` change what results may take. */
export function storageFromEnvironment(environment: NodeJS.ProcessEnv): NativeStorageLimits | undefined {
  const megabytes = (name: string) => {
    const text = environment[name]?.trim();
    if (!text) return undefined;
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < 0 || value > 1024 * 1024) throw new Error(`${name} must be a whole number of megabytes.`);
    return value * 1024 * 1024;
  };
  const memoryBytes = megabytes('DBEAGLE_RESULT_MEMORY_MB'); const diskBytes = megabytes('DBEAGLE_RESULT_DISK_MB');
  return memoryBytes === undefined && diskBytes === undefined ? undefined : { memoryBytes, diskBytes };
}
function secretRef(value: unknown): SecretReference | undefined {
  if (value === undefined) return undefined;
  const ref = object(value);
  if (ref.kind !== 'env' && ref.kind !== 'keychain') throw new Error('Invalid secret reference kind.');
  return { kind: ref.kind, name: string(ref.name, 'Secret reference name') };
}
/** A process-local session. Persisted profiles are shared; live connections and results are not. */
export class DBeagleRuntime {
  private readonly registry: DriverRegistry;
  private readonly secrets: SecretProvider;
  private readonly root: string;
  private readonly dataDir: string;
  private readonly queries = new Map<string, QueryState>();
  private readonly connectionSignatures = new Map<string, string>();
  private readonly sessions = new Map<string, { profile: ConnectionProfile; password?: string; headers?: Record<string, string> }>();
  private readonly connections = new Map<string, Promise<DatabaseConnection>>();
  private readonly suggestions = new SuggestionService({
    parser: () => this.getParser(), driver: profile => this.driver(profile), connect: (profile, wanted) => this.connect(profile, wanted),
    runningQueries: id => [...this.queries.values()].filter(q => q.active && q.status.connectionId === id).map(q => q.task!),
  });
  private profiles: ConnectionProfile[] | undefined;
  private mutation: Promise<unknown> = Promise.resolve();
  private native?: NativeBinding;
  private parser?: RuntimeParser;
  private disposed = false;
  private expiryTimer?: NodeJS.Timeout;
  private trimTimer?: NodeJS.Timeout;
  private untrimmedBytes = 0;
  private requests = 0;
  constructor(private readonly options: RuntimeOptions = {}) {
    this.root = options.root ?? options.rootPath ?? path.resolve(__dirname, '../..');
    this.dataDir = options.dataDir ?? process.env.DBEAGLE_DATA_DIR ?? process.env.DBEAGLE_HOME ?? path.join(homedir(), '.dbeagle');
    this.registry = options.registry ?? new DriverRegistry([new PostgresDriver(), new MySqlDriver(), new MssqlDriver(), new VerticaDriver(), new TrinoDriver()]);
    this.secrets = options.secrets ?? new SystemSecretProvider();
    this.native = options.native; this.parser = options.parser;
  }
  private getParser(): RuntimeParser { return this.parser ??= loadRuntimeParser(this.root); }
  private getNative(): NativeBinding {
    if (!this.native) {
      this.native = loadRuntimeNative(this.root);
      const limits = this.storageLimits;
      if (limits) this.native.configureResultStorage?.(limits);
    }
    return this.native;
  }
  private get storageLimits(): NativeStorageLimits | undefined { return this.options.resultStorage ?? storageFromEnvironment(process.env); }
  private get maxResultBytes(): number { return this.options.maxResultBytes ?? MAX_RESULT_BYTES; }
  private async loadProfiles(): Promise<ConnectionProfile[]> {
    try {
      const raw: unknown = JSON.parse(await readFile(path.join(this.dataDir, 'connections.json'), 'utf8'));
      if (!Array.isArray(raw)) throw new Error('Invalid connections file.');
      this.profiles = raw.map(value => this.validateProfile(value));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.profiles = [];
    }
    return this.profiles;
  }
  private async withProfileLock<T>(work: () => Promise<T>): Promise<T> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(this.dataDir, 'connections.lock');
    const deadline = Date.now() + 10000;
    let lock: Awaited<ReturnType<typeof open>>;
    while (true) {
      try { lock = await open(lockPath, 'wx', 0o600); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (Date.now() >= deadline) throw new Error('Another process is updating connections. Retry shortly. If no DBeagle process remains, remove connections.lock.');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    try { return await work(); }
    finally { await lock.close(); await unlink(lockPath); }
  }
  private validateProfile(value: unknown): ConnectionProfile {
    const p = object(value); const settings = object(p.settings);
    if (!isConnectionDriverId(p.driver)) throw new Error('Unsupported database driver.');
    const allowed = ['host', 'port', 'user', 'ssl', 'timeoutSeconds', 'database', 'catalog', 'schema', 'properties', 'verifyServerCertificate', 'maxPoolSize', 'trustServerCertificate'];
    if (Object.keys(settings).some(key => !allowed.includes(key))) throw new Error('Unsupported setting; store credentials using secret references.');
    string(settings.host, 'Host'); integer(settings.port, 0, 1, 65535);
    if (settings.port === undefined || typeof settings.ssl !== 'boolean') throw new Error('Port and ssl are required.');
    for (const key of ['user', 'database', 'catalog', 'schema']) if (settings[key] !== undefined && typeof settings[key] !== 'string') throw new Error(`Invalid ${key}.`);
    for (const key of ['verifyServerCertificate', 'trustServerCertificate']) if (settings[key] !== undefined && typeof settings[key] !== 'boolean') throw new Error(`Invalid ${key}.`);
    if (settings.timeoutSeconds !== undefined) integer(settings.timeoutSeconds, 30, 0, Number.MAX_SAFE_INTEGER);
    if (settings.maxPoolSize !== undefined) integer(settings.maxPoolSize, 6, 1, Number.MAX_SAFE_INTEGER);
    if (settings.properties !== undefined) {
      const props = object(settings.properties);
      if (Object.entries(props).some(([key, val]) => /password|secret|token|credential|authorization/i.test(key) || typeof val !== 'string')) throw new Error('Properties must be strings and cannot contain credentials.');
    }
    let activeSchemas: { catalog: string; schema: string }[] | undefined;
    if (p.activeSchemas !== undefined) {
      if (!Array.isArray(p.activeSchemas)) throw new Error('activeSchemas must be an array.');
      activeSchemas = p.activeSchemas.map(value => { const item = object(value); return { catalog: string(item.catalog, 'catalog'), schema: string(item.schema, 'schema') }; });
    }
    if (p.mcpEnabled !== undefined && typeof p.mcpEnabled !== 'boolean') throw new Error('mcpEnabled must be a boolean.');
    if (p.allowWrites !== undefined && typeof p.allowWrites !== 'boolean') throw new Error('allowWrites must be a boolean.');
    return { activeSchemas, id: string(p.id, 'Connection ID'), name: string(p.name, 'Connection name'), driver: p.driver, settings,
      mcpEnabled: p.mcpEnabled === true, allowWrites: p.allowWrites === true, secretRef: secretRef(p.secretRef), headersSecretRef: secretRef(p.headersSecretRef) } as unknown as ConnectionProfile;
  }
  private async profile(id: unknown): Promise<ConnectionProfile> {
    const profile = this.sessions.get(string(id, 'connectionId'))?.profile ?? (await this.loadProfiles()).find(p => p.id === id);
    if (!profile) throw new Error('Connection not found.');
    if (this.options.mode === 'agent' && !profile.mcpEnabled) throw new Error('This connection has not opted in to MCP access.');
    return profile;
  }
  private driver(profile: ConnectionProfile): DatabaseDriver {
    const driver = this.registry.get(profile.driver);
    if (!driver) throw new Error(`Driver ${profile.driver} unavailable.`);
    return driver;
  }
  private async config(profile: ConnectionProfile, passwordOverride?: string): Promise<ConnectionConfig> {
    const session = this.sessions.get(profile.id);
    const password = passwordOverride !== undefined ? passwordOverride : session?.password !== undefined ? session.password : profile.secretRef ? await this.secrets.get(profile.secretRef) : undefined;
    if (profile.secretRef && password === undefined) throw new Error('Connection credential is unavailable.');
    let settings = profile.settings;
    if (session?.headers) settings = { ...settings, headers: session.headers };
    if (!session?.headers && profile.headersSecretRef) {
      const raw = await this.secrets.get(profile.headersSecretRef);
      if (raw === undefined) throw new Error('Connection headers credential is unavailable.');
      const headers = object(JSON.parse(raw));
      if (Object.values(headers).some(v => typeof v !== 'string')) throw new Error('Headers must be strings.');
      settings = { ...settings, headers: headers as Record<string, string> };
    }
    return { ...profile, settings, password } as ConnectionConfig;
  }
  private async connect(profile: ConnectionProfile, wanted?: () => boolean): Promise<DatabaseConnection> {
    const config = await this.config(profile);
    const checkNeeded = () => {
      if (this.disposed || (wanted && !wanted())) throw new Error('The connection is no longer needed.');
    };
    checkNeeded();
    const signature = JSON.stringify(config);
    let pending = this.connections.get(profile.id);
    if (pending && this.connectionSignatures.get(profile.id) !== signature) {
      const previous = await pending;
      checkNeeded();
      const active = [...this.queries.values()].filter(q => q.status.connectionId === profile.id && q.active && q.connection);
      if (active.length) throw new Error('Connection settings changed. Finish active queries before reconnecting.');
      if (this.connections.get(profile.id) === pending) {
        this.connections.delete(profile.id);
        await this.suggestions.closeConnection(profile.id, Promise.resolve(this.registry.get(previous.driver)?.disconnect(previous)));
      }
      checkNeeded();
      pending = this.connections.get(profile.id);
      if (pending && this.connectionSignatures.get(profile.id) !== signature) {
        throw new Error('Connection settings changed while reconnecting. Try again.');
      }
    }
    if (!pending) {
      pending = this.driver(profile).connect(config);
      this.connections.set(profile.id, pending);
      this.connectionSignatures.set(profile.id, signature);
      pending.catch(() => { if (this.connections.get(profile.id) === pending) this.connections.delete(profile.id); });
    }
    return pending;
  }
  /** Closes and forgets the open connection, if any. Suggestion loads are dropped and never hold this up for long. */
  private async close(id: string): Promise<void> {
    const pending = this.connections.get(id);
    await this.suggestions.release(id, async () => {
      if (!pending) return;
      const connection = await pending;
      // A newer connect for this id owns the driver's pool now; closing by id would take that one down.
      const current = this.connections.get(id);
      if (!current || current === pending) await this.registry.get(connection.driver)?.disconnect(connection);
    });
    if (this.connections.get(id) === pending) this.connections.delete(id);
  }
  private query(id: unknown): QueryState {
    const state = this.queries.get(string(id, 'queryId'));
    if (!state) throw new Error('Query not found or released.');
    return state;
  }
  /** A query whose rows the client is reading; this restarts its expiry period. */
  private read(id: unknown): QueryState {
    const state = this.query(id);
    state.accessedAt = Date.now();
    return state;
  }
  /** Forgets a query and frees its rows, once it has stopped writing them. */
  private discard(state: QueryState): void {
    // Release, expiry and shutdown may all resume with the same completed result.
    if (!this.queries.delete(state.status.queryId)) return;
    if (!this.queries.size) this.stopExpiryTimer();
    const free = () => {
      state.store.dispose?.();
      this.untrimmedBytes += state.bytes;
      this.scheduleTrim();
    };
    if (state.active) void state.task?.then(free, free); else free();
  }
  private get resultTtlMs(): number { return this.options.resultTtlMs ?? 30 * 60 * 1000; }
  private expireResults(): void {
    for (const state of this.queries.values()) {
      if (state.active || !state.status.completedAt) continue;
      if (Date.now() - Math.max(Date.parse(state.status.completedAt), state.accessedAt ?? 0) > this.resultTtlMs) this.discard(state);
    }
    if (!this.queries.size) this.stopExpiryTimer();
  }
  /** Frees expired rows even when no further request arrives. */
  private startExpiryTimer(): void {
    this.expiryTimer ??= setInterval(() => this.expireResults(), Math.min(Math.max(this.resultTtlMs, 1000), 60_000));
    this.expiryTimer.unref();
  }
  private stopExpiryTimer(): void {
    clearInterval(this.expiryTimer);
    this.expiryTimer = undefined;
  }
  private async cancel(state: QueryState, reason: 'user' | 'timeout' = 'user'): Promise<void> {
    if (state.status.status !== 'running') return;
    state.status = { ...state.status, cancellationRequested: true, cancelReason: state.status.cancelReason ?? reason };
    state.abort.abort();
    if (state.driverQueryId && state.connection) await waitBriefly(this.registry.get(state.connection.driver)?.cancel(state.connection, state.driverQueryId), CANCEL_WAIT_MS);
  }
  /** (Re)starts the idle period before a trim, if enough has piled up to be worth one. */
  private scheduleTrim(): void {
    clearTimeout(this.trimTimer);
    if (this.disposed || this.untrimmedBytes < TRIM_AFTER_BYTES) return;
    this.trimTimer = setTimeout(() => {
      // Whatever is still running schedules the trim again when it ends.
      if (this.requests || [...this.queries.values()].some(q => q.active)) return;
      this.untrimmedBytes = 0;
      (this.options.trimMemory ?? (() => { collectGarbage(); this.native?.trimMemory?.(); }))();
    }, TRIM_IDLE_MS);
    this.trimTimer.unref();
  }
  async invoke(method: string, params: unknown = {}): Promise<unknown> {
    this.requests += 1;
    clearTimeout(this.trimTimer);
    try { return await this.handle(method, params); }
    finally { this.requests -= 1; this.scheduleTrim(); }
  }
  private async handle(method: string, params: unknown): Promise<unknown> {
    if (this.disposed) throw new Error('Runtime disposed.');
    this.expireResults();
    const p = object(params);
    if (this.options.mode === 'agent' && (method.startsWith('result.') || method.startsWith('query.') && method !== 'query.start')) {
      const query = this.query(p.queryId);
      try { await this.profile(query.status.connectionId); }
      catch (error) { void this.cancel(query).catch(() => undefined); throw error; }
    }
    if (this.options.mode === 'agent' && ['connections.save', 'connections.remove', 'connections.session', 'connections.disconnect', 'result.export'].includes(method)) throw new Error('This operation requires a human session.');
    if (this.options.mode === 'agent' && (method === 'sql.suggest' || method === 'metadata.invalidate')) throw new Error('This operation requires a human session.');
    switch (method) {
      case 'system.info': return { protocolVersion: RUNTIME_PROTOCOL_VERSION, mode: this.options.mode ?? 'human', drivers: this.registry.list().map(d => d.id), defaultPageSize: DEFAULT_PAGE_SIZE, maxRows: DEFAULT_MAX_ROWS, capabilities: ['filter.in', 'result.columnProfile', 'result.boundedPages', ...(this.options.mode !== 'agent' && this.suggestions.supported() ? ['sql.suggest'] : [])] };
      case 'connections.session': {
        const profile = this.validateProfile(p.profile);
        if (p.password !== undefined && typeof p.password !== 'string') throw new Error('Password must be a string.');
        const headers = p.headers === undefined ? undefined : object(p.headers);
        if (headers && Object.values(headers).some(v => typeof v !== 'string')) throw new Error('Headers must be strings.');
        await this.close(profile.id);
        this.sessions.set(profile.id, { profile, password: p.password as string | undefined, headers: headers as Record<string, string> | undefined });
        return { ready: true };
      }
      case 'connections.connect': {
        const profile = await this.profile(p.connectionId);
        try { await this.connect(profile); }
        catch { throw new Error('Could not connect to the database. Check connection settings and credentials.'); }
        return { connected: true };
      }
      case 'connections.disconnect': {
        const id = string(p.connectionId, 'connectionId');
        await Promise.allSettled([...this.queries.values()].filter(q => q.status.connectionId === id).map(q => this.cancel(q)));
        await this.close(id);
        this.sessions.delete(id); return { disconnected: true };
      }
      case 'connections.list': return (await this.loadProfiles()).filter(profile => this.options.mode !== 'agent' || profile.mcpEnabled);
      case 'connections.save':
      case 'connections.remove': {
        const task = this.mutation.then(() => this.withProfileLock(async () => {
          const profiles = await this.loadProfiles();
          const saved = method === 'connections.save' ? this.validateProfile(p.profile) : undefined;
          const id = saved?.id ?? string(p.connectionId, 'connectionId');
          if ([...this.queries.values()].some(q => q.status.connectionId === id && q.status.status === 'running')) throw new Error('Cancel running queries before changing a connection.');
          await this.close(id);
          if (saved && p.password !== undefined) {
            if (typeof p.password !== 'string') throw new Error('Password must be a string.');
            const ref = saved.secretRef ?? { kind: 'keychain' as const, name: `${id}:password` };
            await this.secrets.set(ref, p.password); Object.assign(saved, { secretRef: ref });
          }
          if (saved && p.headers !== undefined) {
            const headers = object(p.headers);
            if (saved.driver !== 'trino' || Object.values(headers).some(v => typeof v !== 'string')) throw new Error('Headers are supported only for Trino and must be strings.');
            const ref = saved.headersSecretRef ?? { kind: 'keychain' as const, name: `${id}:headers` };
            await this.secrets.set(ref, JSON.stringify(headers)); Object.assign(saved, { headersSecretRef: ref });
          }
          const next = profiles.filter(profile => profile.id !== id); if (saved) next.push(saved);
          await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
          const temporary = path.join(this.dataDir, `connections.${randomUUID()}.tmp`);
          await writeFile(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
          await rename(temporary, path.join(this.dataDir, 'connections.json'));
          this.profiles = next;
          this.suggestions.drop(id);
          return saved ?? { removed: true };
        }));
        this.mutation = task.catch(() => undefined); return task;
      }
      case 'connections.test': {
        if (p.profile !== undefined && this.options.mode === 'agent') throw new Error('Testing draft connection settings requires a human session.');
        const profile = p.profile === undefined ? await this.profile(p.connectionId) : this.validateProfile(p.profile);
        if (p.password !== undefined && typeof p.password !== 'string') throw new Error('Password must be a string.');
        const config = await this.config(profile, p.password as string | undefined);
        try { const result = await this.driver(profile).testConnection(config); return { ok: result.ok, message: result.ok ? 'Connection succeeded.' : 'Connection failed. Check settings and credentials.' }; }
        catch { return { ok: false, message: 'Connection failed. Check settings and credentials.' }; }
      }
      case 'query.start': {
        const profile = await this.profile(p.connectionId);
        if (this.disposed) throw new Error('Runtime disposed.');
        const sql = string(p.sql, 'SQL');
        if (sql.length > 1_000_000) throw new Error('SQL exceeds the 1 MB limit.');
        if (this.options.mode === 'agent' || p.allowWrites !== true) {
          const check = checkReadOnly(this.getParser(), sql, profile.driver);
          if (!check.readOnly || check.statements.length === 0 || (this.options.mode === 'agent' && check.statements.length !== 1)) throw new Error('Read-only policy rejected this SQL. Human writes require allowWrites: true.');
        }
        if ([...this.queries.values()].filter(q => q.active).length >= (this.options.maxConcurrentQueries ?? 4)) throw new Error('Concurrent query quota reached.');
        if (this.queries.size >= (this.options.maxRetainedResults ?? 16)) throw new Error('Result quota reached. Release a previous result.');
        const pageSize = integer(p.pageSize, DEFAULT_PAGE_SIZE, 1, this.options.mode === 'agent' ? 1000 : 10000);
        const maxRows = integer(p.maxRows, this.options.mode === 'agent' ? 100 : DEFAULT_MAX_ROWS, 1, this.options.mode === 'agent' ? 1000 : 1_000_000);
        const timeoutSeconds = integer(p.timeoutSeconds, this.options.mode === 'agent' ? 30 : (profile.settings.timeoutSeconds ?? 300), this.options.mode === 'agent' ? 1 : 0, this.options.mode === 'agent' ? 60 : Number.MAX_SAFE_INTEGER);
        const state: QueryState = { status: { queryId: randomUUID(), connectionId: profile.id, status: 'running', rowCount: 0, truncated: false, startedAt: new Date().toISOString() }, store: this.getNative().createResultStore(), abort: new AbortController(), bytes: 0, active: true, columnCount: 0, finalized: false };
        this.queries.set(state.status.queryId, state);
        this.startExpiryTimer();
        state.task = this.runQuery(state, profile, sql, pageSize, maxRows, timeoutSeconds);
        return { ...state.status };
      }
      case 'query.status': return { ...this.query(p.queryId).status };
      case 'query.cancel': { const q = this.query(p.queryId); await this.cancel(q); return { ...q.status }; }
      case 'result.page': {
        const q = this.read(p.queryId);
        const offset = integer(p.offset, 0, 0, 1_000_000);
        const limit = integer(p.limit, DEFAULT_PAGE_SIZE, 1, this.options.mode === 'agent' ? 1000 : 10000);
        const options = p.options as NativeViewOptions | undefined;
        if (p.maxBytes !== undefined && q.store.boundedPage) return q.store.boundedPage(offset, limit, integer(p.maxBytes, 0, 1, this.options.mode === 'agent' ? AGENT_PAGE_BYTES : MAX_RPC_BYTES), options);
        const page = q.store.getPage(offset, limit, options);
        if (this.options.mode === 'agent' && Buffer.byteLength(JSON.stringify(page)) > AGENT_PAGE_BYTES) throw new Error('Page exceeds agent response limit. Request fewer rows.');
        return page;
      }
      case 'result.cell': {
        const q = this.read(p.queryId);
        if (!q.store.cellText) throw new Error('This runtime cannot read a cell in parts.');
        const index = (value: unknown, label: string) => { if (value === undefined) throw new Error(`${label} is required.`); return integer(value, 0, 0, 0xffffffff); };
        return q.store.cellText(index(p.column, 'column'), index(p.row, 'row'), integer(p.start, 0, 0, 0xffffffff), this.options.mode === 'agent' ? CELL_PART_BYTES / 16 : CELL_PART_BYTES);
      }
      case 'result.stats': {
        const q = this.read(p.queryId);
        const usage = q.store.usage?.();
        const completedAt = q.status.completedAt ? Date.parse(q.status.completedAt) : Date.now();
        return {
          queryId: q.status.queryId,
          elapsedMs: Math.max(0, completedAt - Date.parse(q.status.startedAt)),
          rowCount: q.status.rowCount,
          columnCount: q.columnCount,
          retainedBytes: q.bytes,
          memoryBytes: usage?.memoryBytes ?? q.bytes,
          diskBytes: usage?.diskBytes ?? 0,
          storage: usage?.diskBytes ? 'disk' : 'memory',
          finalized: q.store.isFinalized(),
        };
      }
      case 'result.chart': return this.read(p.queryId).store.chart(p.request as import('../native/types').NativeChartRequest);
      case 'result.columnProfile': {
        const { store } = this.read(p.queryId);
        const request = p.request as import('../native/types').NativeColumnProfileRequest;
        return store.columnProfileAsync ? store.columnProfileAsync(request) : store.columnProfile(request);
      }
      case 'result.release': { const q = this.query(p.queryId); await this.cancel(q); await q.task; this.discard(q); return { released: true }; }
      case 'result.export': {
        const q = this.read(p.queryId); if (q.status.status === 'running') throw new Error('Wait for query completion before exporting.');
        const output = path.resolve(string(p.path, 'Export path'));
        if (p.format !== 'csv' && p.format !== 'json') throw new Error('Export format must be csv or json.');
        const options = p.options as NativeViewOptions;
        const rows = q.store.exportAsync ? await q.store.exportAsync(output, p.format, options) : p.format === 'csv' ? q.store.exportCsv(output, options) : q.store.exportJson(output, options);
        return { path: output, rowCount: rows };
      }
      case 'sql.format': return formatSql(this.getParser(), string(p.sql, 'SQL'), (p.dialect ?? 'ansi') as SqlDialect);
      case 'sql.statements': return splitSql(this.getParser(), string(p.sql, 'SQL'));
      case 'sql.suggest': {
        this.suggestions.requireSupport();
        const profile = await this.profile(p.connectionId);
        return this.suggestions.suggest(profile, JSON.stringify([profile, this.sessions.get(profile.id)]), p);
      }
      case 'metadata.invalidate': this.suggestions.invalidate((await this.profile(p.connectionId)).id); return { invalidated: true };
      case 'sql.complete': {
        const profile = await this.profile(p.connectionId);
        if (typeof p.catalog === 'string' && typeof p.schema === 'string') {
          const driver = this.driver(profile); const connection = await this.connect(profile);
          const [tables, columns] = await Promise.all([driver.getTables(connection, p.catalog, p.schema), driver.getSchemaColumns(connection, p.catalog, p.schema)]);
          this.getParser().replace_completion_metadata?.(profile.id, JSON.stringify({ catalogs: [{ name: p.catalog }], schemas: [{ catalog: p.catalog, name: p.schema }], tables, columns }));
        }
        return completeSql(this.getParser(), profile.id, typeof p.sql === 'string' ? p.sql : '', integer(p.offset, typeof p.sql === 'string' ? p.sql.length : 0, 0, 1_000_000), profile.driver); }
      default: {
        if (!['metadata.catalogs', 'metadata.schemas', 'metadata.tables', 'metadata.columns', 'metadata.schemaColumns', 'metadata.search'].includes(method)) throw new Error(`Unknown runtime method: ${method}`);
        const profile = await this.profile(p.connectionId); const driver = this.driver(profile); const connection = await this.connect(profile);
        if (method === 'metadata.catalogs') return driver.getCatalogs(connection);
        const catalog = string(p.catalog, 'catalog');
        if (method === 'metadata.schemas') return driver.getSchemas(connection, catalog);
        if (method === 'metadata.search' && p.schema === undefined) {
          const search = string(p.search ?? p.query, 'search').toLocaleLowerCase();
          const limit = integer(p.limit, 100, 1, 1000);
          const matches: import('../drivers/interfaces').TableInfo[] = [];
          for (const schema of (await driver.getSchemas(connection, catalog)).slice(0, 100)) {
            matches.push(...(await driver.getTables(connection, catalog, schema.name)).filter(t => t.name.toLocaleLowerCase().includes(search)).slice(0, limit - matches.length));
            if (matches.length >= limit) break;
          }
          return matches;
        }
        const schema = typeof p.schema === 'string' ? p.schema : string(p.schema, 'schema');
        if (method === 'metadata.tables') return driver.getTables(connection, catalog, schema);
        if (method === 'metadata.schemaColumns') return driver.getSchemaColumns(connection, catalog, schema);
        if (method === 'metadata.columns') return driver.getColumns(connection, catalog, schema, string(p.table, 'table'));
        const search = string(p.search ?? p.query, 'search').toLocaleLowerCase();
        return (await driver.getTables(connection, catalog, schema)).filter(t => t.name.toLocaleLowerCase().includes(search)).slice(0, integer(p.limit, 100, 1, 1000));
      }
    }
  }
  private async runQuery(state: QueryState, profile: ConnectionProfile, sql: string, pageSize: number, maxRows: number, timeoutSeconds: number): Promise<void> {
    const timer = timeoutSeconds > 0 ? setTimeout(() => { void this.cancel(state, 'timeout').catch(() => undefined); }, timeoutSeconds * 1000) : undefined;
    // Nothing runs on the server while connecting, so a cancel then ends the query at once.
    const connecting = abandonment(state.abort.signal, 0);
    const stalled = abandonment(state.abort.signal, ABANDON_MS);
    try {
      state.connection = await connecting.wait(this.connect(profile));
      connecting.dispose();
      if (state.abort.signal.aborted) return;
      const maxBytes = this.maxResultBytes;
      const pages = this.driver(profile).stream(state.connection, { kind: 'stream', sql, pageSize, timeoutSeconds, abortSignal: state.abort.signal, maxRows, maxBytes })[Symbol.asyncIterator]();
      let pending = false;
      let yieldedAt = performance.now();
      try {
        while (true) {
          pending = true;
          const next = await stalled.wait(pages.next());
          pending = false;
          if (next.done) break;
          const page = next.value;
          state.driverQueryId = page.queryId ?? state.driverQueryId;
          if (state.abort.signal.aborted) break;
          const rows = page.rows.slice(0, maxRows - state.store.rowCount());
          const input = { columns: page.columns, rows };
          const prepared = state.store.preparePage?.(input)
            ?? { jsonBytes: encodePage(input).jsonBytes, append: () => state.store.appendPage(input) };
          const bytes = prepared.jsonBytes;
          const totalBytes = [...this.queries.values()].reduce((sum, q) => sum + q.bytes, 0);
          if (totalBytes + bytes > maxBytes) throw new Error(`Result size limit reached: results are limited to ${sizeText(maxBytes)} together. Release other results, or select fewer rows or columns.`);
          if (page.columns.length > 0 || rows.length > 0) prepared.append();
          state.bytes += bytes;
          state.columnCount ||= page.columns.length;
          this.untrimmedBytes += bytes;
          state.status = { ...state.status, rowCount: state.store.rowCount(), stats: page.stats ?? state.status.stats };
          if (rows.length < page.rows.length || (state.store.rowCount() >= maxRows && !page.isLast)) {
            state.status = { ...state.status, truncated: true };
            state.abort.abort();
            if (state.driverQueryId) await waitBriefly(this.driver(profile).cancel(state.connection, state.driverQueryId), CANCEL_WAIT_MS);
            break;
          }
          // Rows a driver has already buffered arrive without a turn of the event loop, stalling other tabs.
          if (performance.now() - yieldedAt >= YIELD_MS) {
            await new Promise<void>(resolve => setImmediate(resolve));
            yieldedAt = performance.now();
          }
        }
      } finally {
        // Lets the driver release its connection. An unresponsive one finishes (or not) on its own.
        const closing = Promise.resolve(pages.return?.());
        if (pending) closing.catch(() => undefined); else await waitBriefly(closing, ABANDON_MS);
      }
      // The last rows may still have to go to disk, and a result without them must not look complete.
      state.finalized = true;
      state.store.finalize();
      if (state.status.status === 'running') state.status = { ...state.status, status: state.status.cancellationRequested ? 'cancelled' : 'completed', completedAt: new Date().toISOString() };
    } catch (error) {
      let message = state.connection && error instanceof Error ? error.message : 'Could not connect to the database. Check connection settings and credentials.';
      const config = state.connection?.config;
      const headers = config?.driver === 'trino' ? config.settings.headers : undefined;
      const secretValues = [config?.password, ...Object.values(headers ?? {})].filter((value): value is string => typeof value === 'string' && value.length > 0);
      for (const value of secretValues) {
        message = message.split(value).join('[redacted]').split(encodeURIComponent(value)).join('[redacted]');
      }
      // Also redact common credential assignments in driver diagnostics/URLs.
      message = message.replace(/(password|passwd|pwd|token|authorization)\s*[=:]\s*[^\s;,&]+/gi, '$1=[redacted]').replace(/(\w+:\/\/[^:/\s]+:)[^@\s]+@/g, '$1[redacted]@').slice(0, 4096);
      if (state.status.status === 'running') state.status = { ...state.status, status: state.status.cancellationRequested ? 'cancelled' : 'failed', error: message, completedAt: new Date().toISOString() };
    } finally {
      if (state.status.cancellationRequested) state.status = { ...state.status, status: 'cancelled', completedAt: new Date().toISOString(), error: state.status.cancelReason === 'timeout' ? 'Query timed out. Cancellation was requested; transaction rollback is not guaranteed.' : 'Query cancelled. Transaction rollback is not guaranteed.' };
      state.active = false; clearTimeout(timer); connecting.dispose(); stalled.dispose();
      if (!state.finalized) { try { state.store.finalize(); } catch { /* The error that ended the query is the one to report. */ } }
      trimEncodeBuffer(); this.scheduleTrim();
    }
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    this.suggestions.dispose();
    const cleanup = (async () => {
      await Promise.allSettled([...this.queries.values()].map(q => this.cancel(q)));
      await Promise.allSettled([...this.queries.values()].map(q => q.task));
      await Promise.allSettled([...this.connections.values()].map(async pending => { const c = await pending; await this.registry.get(c.driver)?.disconnect(c); }));
    })();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([cleanup, new Promise<void>(resolve => { timer = setTimeout(resolve, this.options.shutdownTimeoutMs ?? 5000); })]);
    if (timer) clearTimeout(timer);
    this.stopExpiryTimer();
    clearTimeout(this.trimTimer);
    for (const state of this.queries.values()) this.discard(state);
    this.connections.clear(); this.connectionSignatures.clear(); this.sessions.clear();
  }
}
