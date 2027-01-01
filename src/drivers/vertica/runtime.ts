import * as net from 'node:net';

import { Client } from 'vertica-nodejs';

import type {
  QueryResult,
  QueryRow,
} from '../interfaces';
import { CLOSE_DEADLINE_MS, settlesWithin } from '../deadlines';
import {
  formatTimeoutMessage,
  normalizeVerticaQueryResult,
  parseVerticaInteger,
  toColumns,
  toQueryRow,
  toTimeoutMs,
  trimOptional,
  type ManagedVerticaClient,
  type VerticaConnectionConfig,
  type VerticaHealthCheckResult,
  type VerticaRuntimeState,
} from './shared';
import { cancelRunningStatement, getVerticaTlsMode, isRunningStatement } from './cancel';

function escapeVerticaIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

/**
 * vertica-nodejs looks the name up itself and tries only the first address, so `localhost` fails against a
 * server that listens on IPv4 only. This socket connects by name instead, and Node tries each address.
 * One attempt only: on failure the library would otherwise reconnect behind the rejected connect.
 */
function createClientSocket(host: string): net.Socket {
  const socket = new net.Socket();
  const connect = socket.connect.bind(socket);
  let attempted = false;
  socket.connect = ((port: number | string, address?: string) => {
    if (attempted) return socket;
    attempted = true;
    // A path (Unix socket) is passed alone and as it is.
    return typeof port === 'string' ? connect(port) : connect({ port, host: net.isIP(host) ? address ?? host : host, autoSelectFamily: true });
  }) as net.Socket['connect'];
  return socket;
}

function buildClientConfig(config: VerticaConnectionConfig): Record<string, unknown> {
  return {
    host: config.settings.host,
    port: config.settings.port,
    database: trimOptional(config.settings.database),
    user: trimOptional(config.settings.user),
    password: trimOptional(config.password),
    tls_mode: getVerticaTlsMode(config),
    connectionTimeoutMillis: toTimeoutMs(config.settings.timeoutSeconds) || undefined,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    client_label: 'dbeagle',
    stream: createClientSocket(config.settings.host),
  };
}

function toQueryRows(rows: readonly unknown[] | undefined): readonly QueryRow[] {
  if (!rows) {
    return [];
  }

  return rows.map((row) => toQueryRow(row));
}

/** Ends a session. One that is still running a statement is told to stop it first: closing the socket does not. */
async function safeEndClient(client: Client, config: VerticaConnectionConfig): Promise<void> {
  try {
    if (isRunningStatement(client)) {
      // Whatever happens to the request, the session still has to be closed below.
      await cancelRunningStatement(client, config).catch(() => undefined);
    }

    const ended = Promise.resolve(client.end());
    // An idle client waits for the server to close the socket, which a silent server never does.
    if (!(await settlesWithin(ended, CLOSE_DEADLINE_MS))) {
      client.connection.stream?.destroy?.();
      return;
    }
    await ended;
  } catch {
    return;
  }
}

async function connectVerticaClient(config: VerticaConnectionConfig): Promise<Client> {
  const client = new Client(buildClientConfig(config));
  (client as unknown as { setTypeParser?(oid: number, parse: (value: string) => unknown): void }).setTypeParser?.(6, parseVerticaInteger);
  try {
    await client.connect();
  } catch (error) {
    // Several addresses that all refuse come as one error with an empty message.
    throw error instanceof AggregateError
      ? new Error(error.errors.map((cause: Error) => cause.message).join('; '))
      : error;
  }
  return client;
}

export async function runArrayQuery(
  client: Client,
  options: {
    readonly sql: string;
    readonly values?: readonly unknown[];
  },
): Promise<{
  readonly columns: QueryResult['columns'];
  readonly rows: readonly QueryRow[];
}> {
  const rawResult = await client.query<readonly unknown[]>({
    text: options.sql,
    values: options.values ? [...options.values] : undefined,
    rowMode: 'array',
  });
  const result = normalizeVerticaQueryResult(rawResult);
  return {
    columns: toColumns(result.fields),
    rows: toQueryRows(result.rows),
  };
}

async function validateConfiguredSchema(
  client: Client,
  database: string,
  schema: string,
): Promise<void> {
  // A parameter costs three round trips. A quoted literal costs one and is safe unless it has a backslash.
  const literal = !schema.includes('\\');
  const result = await runArrayQuery(client, {
    sql:
      'SELECT schema_name ' +
      'FROM v_catalog.schemata ' +
      'WHERE is_system_schema = false ' +
      `AND schema_name = ${literal ? `'${schema.replaceAll("'", "''")}'` : '?'}`,
    values: literal ? undefined : [schema],
  });

  if (result.rows.length === 0) {
    throw new Error(`Schema "${schema}" was not found in database "${database}".`);
  }
}

/** One SELECT (or WITH) statement cannot change the session's search path. Anything else might. */
export function keepsSearchPath(sql: string): boolean {
  return /^\s*(select|with)\b[^;]*(;\s*)?$/i.test(sql);
}

export async function applySessionSettings(
  managedClient: ManagedVerticaClient,
  state: VerticaRuntimeState,
  sql: string,
): Promise<void> {
  if (!state.configuredSchema) {
    return;
  }

  // A round trip per query is saved while the session is known to still have the configured path.
  if (!managedClient.searchPathSet) {
    await managedClient.client.query(`SET SEARCH_PATH TO ${escapeVerticaIdentifier(state.configuredSchema)}`);
  }
  managedClient.searchPathSet = keepsSearchPath(sql);
}

export async function runHealthCheck(
  pool: VerticaConnectionPool,
  config: VerticaConnectionConfig,
): Promise<VerticaHealthCheckResult> {
  const managedClient = await pool.acquire();
  // connectionTimeoutMillis ends once connected, so the health queries need their own limit.
  const timeoutMs = toTimeoutMs(config.settings.timeoutSeconds);
  let timedOut = false;
  const deadline = timeoutMs > 0
    ? setTimeout(() => {
      timedOut = true;
      void pool.destroy(managedClient);
    }, timeoutMs)
    : undefined;

  try {
    const result = await runArrayQuery(managedClient.client, {
      sql: 'SELECT CURRENT_DATABASE() AS database_name, CURRENT_SCHEMA() AS schema_name',
    });
    const database = typeof result.rows[0]?.[0] === 'string' ? result.rows[0][0] : undefined;
    const schema = typeof result.rows[0]?.[1] === 'string' ? result.rows[0][1] : undefined;
    if (!database) {
      throw new Error('The Vertica health check did not return the current database.');
    }

    const configuredSchema = trimOptional(config.settings.schema);
    if (configuredSchema) {
      await validateConfiguredSchema(managedClient.client, database, configuredSchema);
      await managedClient.client.query(`SET SEARCH_PATH TO ${escapeVerticaIdentifier(configuredSchema)}`);
      managedClient.searchPathSet = true;
      return {
        database,
        schema: configuredSchema,
      };
    }

    return {
      database,
      schema,
    };
  } catch (error) {
    throw timedOut ? new Error(formatTimeoutMessage(config.settings.timeoutSeconds)) : error;
  } finally {
    clearTimeout(deadline);
    pool.release(managedClient);
  }
}

export class VerticaConnectionPool {
  private readonly idleClients: ManagedVerticaClient[] = [];
  private readonly allClients = new Set<ManagedVerticaClient>();
  private readonly waiters: Array<{
    readonly resolve: (connection: ManagedVerticaClient) => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  private closed = false;
  /** Sessions being ended, so that close() does not return (and the app exit) before a statement is stopped. */
  private readonly ending = new Set<Promise<void>>();

  constructor(
    private readonly config: VerticaConnectionConfig,
    private readonly maxSize = config.settings.maxPoolSize ?? 6,
  ) {}

  async acquire(): Promise<ManagedVerticaClient> {
    if (this.closed) {
      throw new Error('The Vertica connection pool has already been closed.');
    }

    while (this.idleClients.length > 0) {
      const client = this.idleClients.shift();
      if (client && !client.closed) {
        return client;
      }
    }

    if (this.allClients.size < this.maxSize) {
      return this.createClient();
    }

    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  release(connection: ManagedVerticaClient): void {
    if (this.closed || connection.closed) {
      this.handleClientClosed(connection);
      return;
    }

    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(connection);
      return;
    }

    this.idleClients.push(connection);
  }

  async destroy(connection: ManagedVerticaClient): Promise<void> {
    if (connection.closed) {
      this.handleClientClosed(connection);
      return;
    }

    connection.closed = true;
    this.handleClientClosed(connection);
    await this.end(connection.client);
  }

  async close(): Promise<void> {
    this.closed = true;

    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(new Error('The Vertica connection pool was closed before a request could start.'));
    }

    const clients = [...this.allClients];
    this.idleClients.length = 0;
    this.allClients.clear();
    for (const client of clients) {
      client.closed = true;
      void this.end(client.client);
    }
    await Promise.all(this.ending);
  }

  private end(client: Client): Promise<void> {
    const ending = safeEndClient(client, this.config).finally(() => this.ending.delete(ending));
    this.ending.add(ending);
    return ending;
  }

  private async createClient(): Promise<ManagedVerticaClient> {
    const client = await connectVerticaClient(this.config);
    const managedClient: ManagedVerticaClient = {
      client,
      closed: false,
    };

    this.allClients.add(managedClient);

    const markClosed = () => {
      this.handleClientClosed(managedClient);
    };

    client.on('error', markClosed);
    client.on('end', markClosed);
    return managedClient;
  }

  private handleClientClosed(connection: ManagedVerticaClient): void {
    if (connection.closed) {
      const idleIndex = this.idleClients.indexOf(connection);
      if (idleIndex >= 0) {
        this.idleClients.splice(idleIndex, 1);
      }
      this.allClients.delete(connection);
      void this.pumpWaiters();
      return;
    }

    connection.closed = true;
    const idleIndex = this.idleClients.indexOf(connection);
    if (idleIndex >= 0) {
      this.idleClients.splice(idleIndex, 1);
    }
    this.allClients.delete(connection);
    void this.pumpWaiters();
  }

  private async pumpWaiters(): Promise<void> {
    if (this.closed) {
      return;
    }

    while (this.waiters.length > 0) {
      while (this.idleClients.length > 0) {
        const idleClient = this.idleClients.shift();
        if (!idleClient || idleClient.closed) {
          continue;
        }

        this.waiters.shift()?.resolve(idleClient);
        if (this.waiters.length === 0) {
          return;
        }
      }

      if (this.allClients.size >= this.maxSize) {
        return;
      }

      const waiter = this.waiters.shift();
      if (!waiter) {
        return;
      }

      try {
        waiter.resolve(await this.createClient());
      } catch (error) {
        waiter.reject(error);
      }
    }
  }
}
