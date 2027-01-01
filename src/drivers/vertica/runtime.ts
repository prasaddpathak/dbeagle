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

function escapeVerticaIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function getVerticaTlsMode(config: VerticaConnectionConfig): 'disable' | 'require' | 'verify-full' {
  if (!config.settings.ssl) {
    return 'disable';
  }

  return (config.settings.verifyServerCertificate ?? true) ? 'verify-full' : 'require';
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
  };
}

function toQueryRows(rows: readonly unknown[] | undefined): readonly QueryRow[] {
  if (!rows) {
    return [];
  }

  return rows.map((row) => toQueryRow(row));
}

async function safeEndClient(client: Client): Promise<void> {
  try {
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
  await client.connect();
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
  const result = await runArrayQuery(client, {
    sql:
      'SELECT schema_name ' +
      'FROM v_catalog.schemata ' +
      'WHERE is_system_schema = false ' +
      'AND schema_name = ?',
    values: [schema],
  });

  if (result.rows.length === 0) {
    throw new Error(`Schema "${schema}" was not found in database "${database}".`);
  }
}

export async function applySessionSettings(
  client: Client,
  state: VerticaRuntimeState,
): Promise<void> {
  if (!state.configuredSchema) {
    return;
  }

  await client.query(`SET SEARCH_PATH TO ${escapeVerticaIdentifier(state.configuredSchema)}`);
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
    await safeEndClient(connection.client);
  }

  async close(): Promise<void> {
    this.closed = true;

    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(new Error('The Vertica connection pool was closed before a request could start.'));
    }

    const clients = [...this.allClients];
    this.idleClients.length = 0;
    this.allClients.clear();
    await Promise.all(clients.map((client) => {
      client.closed = true;
      return safeEndClient(client.client);
    }));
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
