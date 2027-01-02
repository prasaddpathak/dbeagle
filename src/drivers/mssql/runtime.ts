import {
  Connection,
  Request,
  type ConnectionConfiguration,
} from 'tedious';

import {
  DEFAULT_MSSQL_MAX_POOL_SIZE,
  DEFAULT_MSSQL_TRUST_SERVER_CERTIFICATE,
} from '../../types/connections';
import { CANCEL_GRACE_MS } from '../deadlines';
import { exactnessCheck, installExactValueParsing } from './exactValues';
import { installLargeTextParsing } from './largeText';
import type {
  QueryResult,
  QueryRow,
} from '../interfaces';
import {
  escapeSqlServerIdentifier,
  escapeSqlStringLiteral,
  formatTimeoutMessage,
  toColumns,
  toQueryRow,
  toTimeoutMs,
  trimOptional,
  type ManagedMssqlConnection,
  type MssqlConnectionConfig,
  type MssqlHealthCheckResult,
  type TediousColumnMetadata,
} from './shared';

installExactValueParsing();
installLargeTextParsing();

function buildTediousConfig(config: MssqlConnectionConfig): ConnectionConfiguration {
  const timeoutMs = toTimeoutMs(config.settings.timeoutSeconds);
  const trustServerCertificate = config.settings.ssl
    ? (config.settings.trustServerCertificate ?? DEFAULT_MSSQL_TRUST_SERVER_CERTIFICATE)
    : false;

  return {
    server: config.settings.host,
    authentication: {
      type: 'default',
      options: {
        userName: trimOptional(config.settings.user),
        password: trimOptional(config.password),
      },
    },
    options: {
      port: config.settings.port,
      database: trimOptional(config.settings.database),
      encrypt: config.settings.ssl,
      trustServerCertificate,
      serverName: config.settings.host,
      connectTimeout: timeoutMs || undefined,
      requestTimeout: timeoutMs,
      rowCollectionOnDone: false,
      rowCollectionOnRequestCompletion: false,
      useColumnNames: false,
      appName: 'dbeagle',
    },
  };
}

async function connectTediousConnection(config: MssqlConnectionConfig): Promise<Connection> {
  const connection = new Connection(buildTediousConfig(config));

  await new Promise<void>((resolve, reject) => {
    connection.connect((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });

  return connection;
}

export class MssqlConnectionPool {
  private readonly idleConnections: ManagedMssqlConnection[] = [];
  private readonly allConnections = new Set<ManagedMssqlConnection>();
  private readonly waiters: Array<{
    readonly resolve: (connection: ManagedMssqlConnection) => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  private closed = false;

  constructor(
    private readonly config: MssqlConnectionConfig,
    private readonly maxSize = config.settings.maxPoolSize ?? DEFAULT_MSSQL_MAX_POOL_SIZE,
  ) {}

  async acquire(): Promise<ManagedMssqlConnection> {
    if (this.closed) {
      throw new Error('The SQL Server connection pool has already been closed.');
    }

    while (this.idleConnections.length > 0) {
      const connection = this.idleConnections.shift();
      if (connection && !connection.closed) {
        return connection;
      }
    }

    if (this.allConnections.size < this.maxSize) {
      return this.createConnection();
    }

    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  release(connection: ManagedMssqlConnection): void {
    if (this.closed || connection.closed) {
      this.handleConnectionClosed(connection);
      return;
    }

    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(connection);
      return;
    }

    this.idleConnections.push(connection);
  }

  async close(): Promise<void> {
    this.closed = true;

    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(new Error('The SQL Server connection pool was closed before a request could start.'));
    }

    const connections = [...this.allConnections];
    this.idleConnections.length = 0;
    this.allConnections.clear();
    for (const connection of connections) {
      connection.closed = true;
      connection.connection.close();
    }
  }

  private async createConnection(): Promise<ManagedMssqlConnection> {
    const tediousConnection = await connectTediousConnection(this.config);
    const managedConnection: ManagedMssqlConnection = {
      connection: tediousConnection,
      closed: false,
    };

    this.allConnections.add(managedConnection);

    const markClosed = () => {
      this.handleConnectionClosed(managedConnection);
    };

    tediousConnection.on('error', markClosed);
    tediousConnection.on('end', markClosed);
    return managedConnection;
  }

  private handleConnectionClosed(connection: ManagedMssqlConnection): void {
    if (connection.closed) {
      return;
    }

    connection.closed = true;
    const idleIndex = this.idleConnections.indexOf(connection);
    if (idleIndex >= 0) {
      this.idleConnections.splice(idleIndex, 1);
    }
    this.allConnections.delete(connection);
    void this.pumpWaiters();
  }

  private async pumpWaiters(): Promise<void> {
    if (this.closed) {
      return;
    }

    while (this.waiters.length > 0) {
      while (this.idleConnections.length > 0) {
        const idleConnection = this.idleConnections.shift();
        if (!idleConnection || idleConnection.closed) {
          continue;
        }

        this.waiters.shift()?.resolve(idleConnection);
        if (this.waiters.length === 0) {
          return;
        }
      }

      if (this.allConnections.size >= this.maxSize) {
        return;
      }

      const waiter = this.waiters.shift();
      if (!waiter) {
        return;
      }

      try {
        waiter.resolve(await this.createConnection());
      } catch (error) {
        waiter.reject(error);
      }
    }
  }
}

export async function runHealthCheck(
  pool: MssqlConnectionPool,
  config: MssqlConnectionConfig,
): Promise<MssqlHealthCheckResult> {
  const pooledConnection = await pool.acquire();

  try {
    const result = await executeRequest(pooledConnection.connection, {
      sql:
        "SELECT DB_NAME() AS database_name, COALESCE(SCHEMA_NAME(), N'dbo') AS schema_name",
      timeoutSeconds: config.settings.timeoutSeconds,
    });

    const database = typeof result.rows[0]?.[0] === 'string' ? result.rows[0][0] : undefined;
    const schema = typeof result.rows[0]?.[1] === 'string' ? result.rows[0][1] : undefined;
    if (!database) {
      throw new Error('The SQL Server health check did not return the current database.');
    }

    const configuredSchema = trimOptional(config.settings.schema);
    if (configuredSchema) {
      const schemaResult = await executeRequest(pooledConnection.connection, {
        sql:
          `SELECT schema_name ` +
          `FROM ${escapeSqlServerIdentifier(database)}.information_schema.schemata ` +
          `WHERE schema_name = ${escapeSqlStringLiteral(configuredSchema)}`,
        timeoutSeconds: config.settings.timeoutSeconds,
      });

      if (schemaResult.rows.length === 0) {
        throw new Error(`Schema "${configuredSchema}" was not found in database "${database}".`);
      }
    }

    return {
      database,
      schema: configuredSchema ?? schema,
    };
  } finally {
    pool.release(pooledConnection);
  }
}

export async function executeRequest(
  connection: Connection,
  options: {
    readonly sql: string;
    readonly timeoutSeconds: number | undefined;
  },
): Promise<{
  readonly columns: QueryResult['columns'];
  readonly rows: readonly QueryRow[];
}> {
  return new Promise((resolve, reject) => {
    let columns: QueryResult['columns'] = [];
    const rows: QueryRow[] = [];
    let resultSetCount = 0;
    let settled = false;
    // tedious stops its own request timer at the first response packet, so a server that goes silent after it is never timed out.
    const timeoutMs = toTimeoutMs(options.timeoutSeconds);
    let timedOut = false;
    let deadline: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    const settle = (): boolean => {
      if (settled) {
        return false;
      }

      settled = true;
      clearTimeout(deadline);
      clearTimeout(grace);
      return true;
    };
    const finishError = (error: unknown) => {
      if (settle()) {
        reject(timedOut ? new Error(formatTimeoutMessage(options.timeoutSeconds)) : error);
      }
    };
    const request = new Request(options.sql, (error) => {
      if (error || timedOut) {
        finishError(error);
        return;
      }

      if (settle()) {
        resolve({
          columns,
          rows,
        });
      }
    });

    request.on('columnMetadata', (metadata) => {
      resultSetCount += 1;
      if (resultSetCount > 1) {
        finishError(new Error('SQL Server returned multiple result sets, which DBeagle does not support yet.'));
        request.cancel();
        return;
      }

      columns = toColumns(Array.isArray(metadata) ? metadata as readonly TediousColumnMetadata[] : Object.values(metadata));
    });

    request.on('row', (row) => {
      const values = toQueryRow(row);
      try {
        if (rows.length === 0) {
          exactnessCheck(columns)(values);
        }
        rows.push(values);
      } catch (error) {
        finishError(error);
        request.cancel();
      }
    });

    request.on('error', (error) => {
      finishError(error);
    });

    request.setTimeout(timeoutMs);
    if (timeoutMs > 0) {
      deadline = setTimeout(() => {
        timedOut = true;
        connection.cancel();
        grace = setTimeout(() => {
          finishError(undefined);
          connection.close();
        }, CANCEL_GRACE_MS);
      }, timeoutMs);
    }
    connection.execSql(request);
  });
}
