/**
 * `sql.suggest`: the SQL engine decides what fits at the cursor and which metadata it lacks; this module loads that
 * metadata in the background and caches it. A request answers from the cache and never waits unless `waitMs` asks.
 */
import { getDriverSqlDialect } from '../drivers/descriptors';
import type { DatabaseConnection, DatabaseDriver } from '../drivers/interfaces';
import { DEFAULT_MSSQL_MAX_POOL_SIZE, DEFAULT_MYSQL_MAX_POOL_SIZE, DEFAULT_VERTICA_MAX_POOL_SIZE } from '../types/connections';
import type { RuntimeParser } from './bindings';
import type { ConnectionProfile } from './contracts';

const FRESH_MS = 5 * 60_000;
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 5 * 60_000;
/** After this a load counts as failed. It keeps its slot until the driver settles: its pool connection is still busy. */
const LOAD_TIMEOUT_MS = 30_000;
const MAX_LOADS = 2;
/** Drivers cap each metadata query here, so a list this long was probably cut. */
const METADATA_ROW_LIMIT = 10_000;
/** The stdio server stops reading at 32 unanswered requests, so only a few may be held for `waitMs`. */
const MAX_HELD_REQUESTS = 8;
const CLOSE_WAIT_MS = 1_000;
const MAX_SQL_LENGTH = 1_000_000;
const DEFAULT_POOL_SIZE: Partial<Record<ConnectionProfile['driver'], number>> = {
  postgres: 10, // the `pg` pool default
  mysql: DEFAULT_MYSQL_MAX_POOL_SIZE, mssql: DEFAULT_MSSQL_MAX_POOL_SIZE, vertica: DEFAULT_VERTICA_MAX_POOL_SIZE,
};

export type MetadataScope =
  | { kind: 'catalogs' }
  | { kind: 'schemas'; catalog: string }
  | { kind: 'tables'; catalog: string; schema: string }
  | { kind: 'columns'; catalog: string; schema: string; table: string };
/** `connect` only opens the connection, to learn the default catalog and schema before asking for metadata. */
type Need = MetadataScope | { kind: 'connect' };

interface EngineResponse {
  replaceStart: number; replaceEnd: number; context: string; items: unknown[]; truncated: boolean; missing: MetadataScope[];
}
export type SuggestResult = Omit<EngineResponse, 'missing'> & { pending: boolean };

export interface SuggestionHost {
  parser(): RuntimeParser;
  driver(profile: ConnectionProfile): DatabaseDriver;
  /** Must not connect once `wanted` turns false. */
  connect(profile: ConnectionProfile, wanted: () => boolean): Promise<DatabaseConnection>;
  /** The connection's running user queries, one promise each. */
  runningQueries(connectionId: string): Promise<unknown>[];
}

interface Backoff { failures: number; retryAt: number }
interface Entry { scope: MetadataScope; loadedAt?: number; cut?: boolean; backoff?: Backoff }
/** What is known about one version of one connection. Replaced, never edited, when the connection changes. */
interface Cache {
  profile: ConnectionProfile; signature: string; entries: Map<string, Entry>; connect?: Backoff;
  /** A load has connected, so whatever the driver resolved is known. */
  opened: boolean;
  /** The engine holds metadata from this cache. */
  applied: boolean;
  /** The engine has been told the one database of a PostgreSQL or Vertica connection. */
  onlyCatalog?: boolean;
}
interface Load {
  readonly key: string; readonly need: Need; readonly cache: Cache; readonly done: Promise<void>;
  started: boolean; stuck: boolean; connected: boolean; finished: boolean; finish(): void;
}
interface Request { readonly seq: number; loads: Load[]; release?: () => void; released?: boolean }
interface State {
  readonly id: string; cache: Cache;
  /** Loads the drivers are working on, including ones for replaced caches: each holds a pool connection. */
  running: Set<Load>;
  queue: Load[]; latest?: Request; held: Set<Request>; blocked: boolean;
}
interface Input { sql: string; offset: number; explicit: boolean; limit: number; waitMs: number }

function keyOf(need: Need): string {
  return JSON.stringify([need.kind, 'catalog' in need ? need.catalog : '', 'schema' in need ? need.schema : '', 'table' in need ? need.table : '']);
}
function backOff(previous: Backoff | undefined): Backoff {
  const failures = (previous?.failures ?? 0) + 1;
  return { failures, retryAt: Date.now() + Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1)) };
}
const waiting = (backoff: Backoff | undefined): boolean => backoff !== undefined && Date.now() < backoff.retryAt;
function number(value: unknown, fallback: number | undefined, min: number, max: number, label: string): number {
  const result = value ?? fallback;
  if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < min || result > max) throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  return result;
}
function parseInput(params: Record<string, unknown>): Input {
  const { sql, explicit = false } = params;
  if (typeof sql !== 'string') throw new Error('SQL is required.');
  if (sql.length > MAX_SQL_LENGTH) throw new Error('SQL exceeds the 1 MB limit.');
  if (typeof explicit !== 'boolean') throw new Error('explicit must be a boolean.');
  return { sql, explicit, offset: number(params.offset, undefined, 0, sql.length, 'offset'),
    limit: number(params.limit, 50, 1, 200, 'limit'), waitMs: number(params.waitMs, 0, 0, 2000, 'waitMs') };
}
/** Whether the SQL text could be using a cached scope. Only picks which stale scopes to reload and which cut lists to report. */
function relevance(sql: string, defaults: { catalog?: string; schema?: string }): (scope: MetadataScope) => boolean {
  let text: string | undefined; let words: Set<string> | undefined;
  const mentions = (name: string): boolean => {
    text ??= sql.toLowerCase(); words ??= new Set(text.match(/[\p{L}\p{N}_$]+/gu));
    const lower = name.toLowerCase();
    return words.has(lower) || (/[^\p{L}\p{N}_$]/u.test(lower) && text.includes(lower));
  };
  return scope => {
    switch (scope.kind) {
      case 'catalogs': return true;
      case 'schemas': return scope.catalog === defaults.catalog || mentions(scope.catalog);
      case 'tables': return (scope.catalog === defaults.catalog && scope.schema === defaults.schema) || mentions(scope.schema);
      case 'columns': return mentions(scope.table);
    }
  };
}

export class SuggestionService {
  private readonly states = new Map<string, State>();
  private readonly closing = new Map<string, number>();
  private readonly held = new Set<Request>();
  private sequence = 0;
  private disposed = false;
  constructor(private readonly host: SuggestionHost) {}

  /** False with a parser bundle that predates suggestions. */
  supported(): boolean {
    try { const parser = this.host.parser(); return typeof parser.suggest === 'function' && typeof parser.suggest_apply_metadata === 'function'; }
    catch { return false; }
  }

  requireSupport(): void {
    if (!this.supported()) throw new Error('SQL suggestions are unsupported by this SQL parser. Reinstall the matching runtime.');
  }

  /** `signature` must change whenever the connection would connect differently. */
  async suggest(profile: ConnectionProfile, signature: string, params: Record<string, unknown>): Promise<SuggestResult> {
    this.requireSupport();
    const input = parseInput(params);
    const request: Request = { seq: ++this.sequence, loads: [] };
    const state = this.state(profile, signature);
    if (input.waitMs === 0) return this.answer(state, profile, input, request);
    const released = new Promise<void>(resolve => { request.release = () => { request.released = true; resolve(); }; });
    this.held.add(request); state?.held.add(request);
    if (this.held.size > MAX_HELD_REQUESTS) this.unhold(this.held.values().next().value as Request);
    try {
      const deadline = Date.now() + input.waitMs;
      let result = this.answer(state, profile, input, request);
      while (result.pending && !request.released && Date.now() < deadline) {
        const loads = request.loads.filter(load => !load.finished);
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([released, ...loads.map(load => load.done), new Promise<void>(resolve => { timer = setTimeout(resolve, deadline - Date.now()); })]);
        clearTimeout(timer);
        // A waiter belongs to the original profile, even when its id has been reused.
        if (state && (this.states.get(profile.id) !== state || state.cache.signature !== signature)) {
          return { replaceStart: input.offset, replaceEnd: input.offset, context: 'none', items: [], truncated: false, pending: false };
        }
        const loaded = loads.some(load => load.finished && load.need.kind !== 'connect');
        result = this.answer(state, profile, input, request);
        if (loaded) break;
      }
      return result;
    } finally { this.held.delete(request); state?.held.delete(request); }
  }

  /** Forgets everything cached and all failures. Loads the drivers are still running keep their slots. */
  invalidate(id: string): void {
    const state = this.states.get(id);
    if (!state) return;
    for (const load of state.running) if (load.stuck) state.running.delete(load); // Refresh is the way out of a dead connection.
    this.replace(state, state.cache.profile, state.cache.signature);
    this.pump(state);
  }

  /** Drops the cache, then runs `close`. While loads are running, a close that waits for them is left to finish on its own. */
  async release(id: string, close: () => Promise<unknown>): Promise<void> {
    const busy = (this.states.get(id)?.running.size ?? 0) > 0;
    this.drop(id);
    this.closing.set(id, (this.closing.get(id) ?? 0) + 1);
    try { await (busy ? this.bounded(close()) : close()); }
    finally {
      const remaining = (this.closing.get(id) ?? 1) - 1;
      if (remaining) this.closing.set(id, remaining); else this.closing.delete(id);
    }
  }

  /** For a reconnect: bounds the close of the old connection while loads may still be holding it. */
  async closeConnection(id: string, close: Promise<unknown>): Promise<void> {
    await ((this.states.get(id)?.running.size ?? 0) > 0 ? this.bounded(close) : close);
  }

  drop(id: string): void {
    const state = this.states.get(id);
    if (!state) return;
    this.states.delete(id);
    this.forget(state);
  }

  dispose(): void {
    this.disposed = true;
    for (const id of [...this.states.keys()]) this.drop(id);
    for (const request of this.held) this.unhold(request);
  }

  private async bounded(work: Promise<unknown>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, CLOSE_WAIT_MS); })]); }
    finally { clearTimeout(timer); }
  }

  private unhold(request: Request): void { this.held.delete(request); request.release?.(); }

  private state(profile: ConnectionProfile, signature: string): State | undefined {
    if (this.disposed || this.closing.has(profile.id)) return undefined;
    let state = this.states.get(profile.id);
    if (!state) {
      state = { id: profile.id, cache: { profile, signature, entries: new Map(), opened: false, applied: false }, running: new Set(), queue: [], held: new Set(), blocked: false };
      this.states.set(profile.id, state);
    } else if (state.cache.signature !== signature) this.replace(state, profile, signature);
    return state;
  }

  private forget(state: State): void {
    for (const load of [...state.queue, ...state.running]) load.finish();
    state.queue = [];
    if (state.cache.applied) {
      try { this.host.parser().suggest_apply_metadata?.(state.id, JSON.stringify([{ op: 'reset' }])); }
      catch { /* The parser is gone or broken; there is nothing to clear. */ }
    }
  }

  private replace(state: State, profile: ConnectionProfile, signature: string): void {
    this.forget(state);
    state.cache = { profile, signature, entries: new Map(), opened: false, applied: false };
    state.latest = undefined;
  }

  private defaults(profile: ConnectionProfile): { catalog?: string; schema?: string; unresolved: boolean; database?: string } {
    const driver = this.host.driver(profile);
    const session = driver.getSessionDefaults?.(profile.id);
    const settings = profile.settings as { database?: string; catalog?: string; schema?: string };
    const database = settings.database?.trim() || undefined;
    const schema = settings.schema?.trim() || undefined;
    const unresolved = driver.getSessionDefaults !== undefined && !session;
    switch (profile.driver) {
      case 'mysql': {
        const name = session?.catalog ?? database;
        return { catalog: name, schema: name, unresolved: unresolved && !database };
      }
      case 'trino': return { catalog: settings.catalog?.trim() || undefined, schema, unresolved: false };
      default: return {
        database: session?.catalog,
        catalog: session?.catalog ?? database,
        schema: session?.schema ?? schema ?? (profile.driver === 'mssql' ? 'dbo' : 'public'),
        unresolved: unresolved && !(database && schema),
      };
    }
  }

  /**
   * A PostgreSQL or Vertica connection sees one database, known once connected. Telling the engine costs no query;
   * loading it like a scope would end a `waitMs` wait before anything useful arrived.
   */
  private applyOnlyCatalog(state: State, profile: ConnectionProfile, database: string | undefined): void {
    if (!database || state.cache.onlyCatalog || (profile.driver !== 'postgres' && profile.driver !== 'vertica')) return;
    this.host.parser().suggest_apply_metadata!(profile.id, JSON.stringify([{ op: 'catalogs', names: [database] }]));
    state.cache.onlyCatalog = state.cache.applied = true;
  }

  /** Asks the engine, then starts loads for what it lacks. `state` is undefined or replaced when nothing may load. */
  private answer(state: State | undefined, profile: ConnectionProfile, input: Input, request: Request): SuggestResult {
    const usable = state !== undefined && this.states.get(profile.id) === state;
    const defaults = this.defaults(profile);
    if (usable) this.applyOnlyCatalog(state, profile, defaults.database);
    const response = JSON.parse(this.host.parser().suggest!(profile.id, JSON.stringify({
      sql: input.sql, offset: input.offset, dialect: getDriverSqlDialect(profile.driver),
      defaultCatalog: defaults.catalog, defaultSchema: defaults.schema, explicit: input.explicit, limit: input.limit,
    }))) as EngineResponse;
    const { missing, ...result } = response;
    if (!usable) return { ...result, pending: false };
    const relevant = relevance(input.sql, defaults);
    const stale: MetadataScope[] = [];
    let cut = false;
    for (const entry of state.cache.entries.values()) {
      if (entry.cut && (result.context === 'relation' || result.context === 'qualified') && relevant(entry.scope)) cut = true;
      if (entry.loadedAt !== undefined && Date.now() - entry.loadedAt >= FRESH_MS && !waiting(entry.backoff) && relevant(entry.scope)) stale.push(entry.scope);
    }
    // A missing scope that is already cached was loaded and found empty (or under another spelling): never load it again.
    const unknown = missing.filter(scope => state.cache.entries.get(keyOf(scope))?.loadedAt === undefined);
    const needs: Need[] = unknown.length && defaults.unresolved && !state.cache.opened ? [{ kind: 'connect' }] : [...unknown, ...stale.slice(0, 8)];
    return { ...result, truncated: result.truncated || cut, pending: this.schedule(state, request, needs) };
  }

  /** Queues the latest request's needs first, then those of held requests, and drops all other queued loads. */
  private schedule(state: State, request: Request, needs: Need[]): boolean {
    const loads: Load[] = [];
    for (const need of needs) {
      const key = keyOf(need);
      const running = [...state.running].find(load => load.cache === state.cache && load.key === key);
      if (running) { if (!running.stuck) loads.push(running); continue; }
      if (waiting(state.cache.connect) || waiting(state.cache.entries.get(key)?.backoff)) continue;
      loads.push(state.queue.find(load => load.key === key) ?? this.load(state.cache, key, need));
    }
    request.loads = loads;
    if (request.seq >= (state.latest?.seq ?? 0)) state.latest = request;
    const wanted = new Set([state.latest!, ...[...state.held].sort((a, b) => b.seq - a.seq)].flatMap(item => item.loads).filter(load => !load.started && !load.finished));
    for (const load of state.queue) if (!wanted.has(load)) load.finish();
    state.queue = [...wanted];
    this.pump(state);
    const canStart = this.slots(state) > [...state.running].filter(load => load.stuck).length;
    return loads.some(load => !load.finished && (load.started ? !load.stuck : canStart && state.queue.includes(load)));
  }

  private load(cache: Cache, key: string, need: Need): Load {
    let resolve!: () => void;
    const done = new Promise<void>(settle => { resolve = settle; });
    const load: Load = { key, need, cache, done, started: false, stuck: false, connected: false, finished: false, finish: () => { load.finished = true; resolve(); } };
    return load;
  }

  /** How many loads may run now, always leaving a pool connection for the next user query where the pool allows it. */
  private slots(state: State): number {
    const { driver, settings } = state.cache.profile;
    const pool = (settings as { maxPoolSize?: number }).maxPoolSize ?? DEFAULT_POOL_SIZE[driver];
    if (pool === undefined) return MAX_LOADS;
    const queries = this.host.runningQueries(state.id).length;
    return queries ? Math.max(0, Math.min(MAX_LOADS, pool - queries - 1)) : Math.max(1, Math.min(MAX_LOADS, pool - 1));
  }

  private pump(state: State): void {
    if (this.disposed || this.states.get(state.id) !== state || !state.queue.length) return;
    const slots = this.slots(state);
    while (state.queue.length && state.running.size < slots) this.start(state, state.queue.shift()!);
    // Held back by user queries with no load of our own to wake us: continue when one of them ends.
    if (state.queue.length && !state.running.size && !state.blocked) {
      state.blocked = true;
      const resume = () => { state.blocked = false; this.pump(state); };
      void Promise.race(this.host.runningQueries(state.id)).then(resume, resume);
    }
  }

  private start(state: State, load: Load): void {
    load.started = true;
    state.running.add(load);
    const seconds = (load.cache.profile.settings as { timeoutSeconds?: number }).timeoutSeconds;
    const timer = setTimeout(() => {
      load.stuck = true;
      if (state.cache === load.cache) this.failed(load);
      load.finish();
    }, seconds ? Math.min(LOAD_TIMEOUT_MS, seconds * 1000) : LOAD_TIMEOUT_MS);
    timer.unref();
    const end = () => { clearTimeout(timer); state.running.delete(load); load.finish(); this.pump(state); };
    void this.run(state, load).then(end, end);
  }

  private failed(load: Load): void {
    const { cache, key, need } = load;
    // An unreachable database must not be retried once per scope.
    if (!load.connected || need.kind === 'connect') { cache.connect = backOff(cache.connect); return; }
    cache.entries.set(key, { ...cache.entries.get(key), scope: need, backoff: backOff(cache.entries.get(key)?.backoff) });
  }

  /** Never rejects for a metadata problem: failures only set the back-off. */
  private async run(state: State, load: Load): Promise<void> {
    const { cache, need } = load;
    const live = () => !this.disposed && this.states.get(state.id) === state && state.cache === cache;
    try {
      const connection = await this.host.connect(cache.profile, live);
      load.connected = true;
      if (!live()) return;
      cache.connect = undefined;
      cache.opened = true;
      if (need.kind !== 'connect') await this.fetch(this.host.driver(cache.profile), connection, need, cache, live);
    } catch {
      if (live() && !load.stuck) this.failed(load);
    }
  }

  private async fetch(driver: DatabaseDriver, connection: DatabaseConnection, scope: MetadataScope, cache: Cache, live: () => boolean): Promise<void> {
    let ops: unknown[]; let count: number;
    switch (scope.kind) {
      case 'catalogs': {
        const names = (await driver.getCatalogs(connection)).map(item => item.name);
        count = names.length; ops = [{ op: 'catalogs', names }];
        // MySQL has one level, so each database's only "schema" is already known: no query needed to learn it.
        if (cache.profile.driver === 'mysql') ops.push(...names.map(name => ({ op: 'schemas', catalog: name, names: [name] })));
        break;
      }
      case 'schemas': {
        const names = (await driver.getSchemas(connection, scope.catalog)).map(item => item.name);
        count = names.length; ops = [{ op: 'schemas', catalog: scope.catalog, names }];
        break;
      }
      case 'tables': {
        const items = (await driver.getTables(connection, scope.catalog, scope.schema)).map(({ name, type }) => ({ name, type }));
        count = items.length; ops = [{ op: 'tables', catalog: scope.catalog, schema: scope.schema, items }];
        break;
      }
      case 'columns': {
        const items = (await driver.getColumns(connection, scope.catalog, scope.schema, scope.table)).map(({ name, type, nullable }) => ({ name, type, nullable }));
        count = items.length; ops = [{ op: 'columns', catalog: scope.catalog, schema: scope.schema, table: scope.table, items }];
        break;
      }
    }
    if (!live()) return;
    // The engine matches names without case. No columns usually means a misspelt or differently cased name,
    // and applying that would hide the columns of the real table; the entry below still stops a second query.
    if (scope.kind !== 'columns' || count > 0) {
      this.host.parser().suggest_apply_metadata!(cache.profile.id, JSON.stringify(ops));
      cache.applied = true;
    }
    cache.entries.set(keyOf(scope), { scope, loadedAt: Date.now(), cut: count >= METADATA_ROW_LIMIT });
  }
}
