import { createPool } from 'mysql2';

import type {
  BoundedQueryRequest,
  CatalogInfo,
  ColumnInfo,
  ConnectionConfig,
  DatabaseConnection,
  DatabaseDriver,
  DriverHealthStatus,
  QueryResult,
  QueryResultPage,
  SchemaInfo,
  StreamQueryRequest,
  TableInfo,
  TableReference,
} from './interfaces';
import { buildLimitedSql, buildTablePreviewSql } from './sqlHelpers';
import {
  CANCEL_REQUEST_DEADLINE_MS,
  CLOSE_DEADLINE_MS,
  DISCONNECT_GRACE_MS,
  settlesWithin,
} from './deadlines';
import { runBoundedMySqlQuery, streamMySqlQuery } from './mysql/execution';
import {
  getMySqlCatalogs,
  getMySqlColumns,
  getMySqlSchemaColumns,
  getMySqlSchemas,
  getMySqlTables,
} from './mysql/metadata';
import {
  buildHealthCheckSuccessMessage,
  buildPoolConfig,
  closeSideConnection,
  connectSideConnection,
  createMySqlSideConnection,
  endPool,
  normalizeMySqlError,
  requireMySqlConnectionConfig,
  requireMySqlDatabaseConnection,
  runHealthCheck,
  trimOptional,
  type ActiveMySqlQuery,
  type MySqlBoundedQueryRequest,
  type MySqlDatabaseConnection,
  type MySqlRuntimeState,
} from './mysql/shared';

export class MySqlDriver implements DatabaseDriver {
  readonly id = 'mysql' as const;
  readonly displayName = 'MySQL';
  readonly features = {
    supportsCancellation: true,
  } as const;

  private readonly runtimeStates = new Map<string, MySqlRuntimeState>();
  private readonly inFlightConnections = new Map<string, Promise<DatabaseConnection>>();
  private readonly activeQueries = new Map<string, ActiveMySqlQuery>();

  buildLimitedSql(sql: string, rowLimit: number): string {
    return buildLimitedSql(this.id, sql, rowLimit);
  }

  buildTablePreviewSql(table: TableReference, rowLimit: number): string {
    return buildTablePreviewSql(this.id, table, rowLimit);
  }

  async connect(config: ConnectionConfig): Promise<DatabaseConnection> {
    const inFlightConnection = this.inFlightConnections.get(config.id);
    if (inFlightConnection) {
      return inFlightConnection;
    }

    const connectionPromise = this.connectInternal(config).finally(() => {
      if (this.inFlightConnections.get(config.id) === connectionPromise) {
        this.inFlightConnections.delete(config.id);
      }
    });

    this.inFlightConnections.set(config.id, connectionPromise);
    return connectionPromise;
  }

  async disconnect(connection: DatabaseConnection): Promise<void> {
    await this.destroyRuntimeState(connection.id);
  }

  async testConnection(config: ConnectionConfig): Promise<DriverHealthStatus> {
    const mySqlConfig = requireMySqlConnectionConfig(config);
    const pool = createPool(buildPoolConfig(mySqlConfig));

    try {
      const result = await runHealthCheck(pool, mySqlConfig);
      return {
        ok: true,
        message: buildHealthCheckSuccessMessage(mySqlConfig, result),
      };
    } catch (error) {
      return {
        ok: false,
        message: normalizeMySqlError(error, {
          timeoutSeconds: mySqlConfig.settings.timeoutSeconds,
        }).message,
      };
    } finally {
      await endPool(pool).catch(() => undefined);
    }
  }

  async execute(connection: DatabaseConnection, request: BoundedQueryRequest): Promise<QueryResult> {
    const state = this.requireRuntimeState(connection);
    const resolvedRequest =
      request.purpose === 'preview' || request.purpose === 'chart'
        ? {
            ...request,
            sql: this.buildLimitedSql(request.sql, request.rowLimit),
          }
        : request;

    return runBoundedMySqlQuery({
      state,
      request: resolvedRequest as MySqlBoundedQueryRequest,
      activeQueries: this.activeQueries,
    });
  }

  async *stream(connection: DatabaseConnection, request: StreamQueryRequest): AsyncIterable<QueryResultPage> {
    const state = this.requireRuntimeState(connection);
    yield* streamMySqlQuery({
      state,
      connection,
      request,
      activeQueries: this.activeQueries,
      cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
    });
  }

  async cancel(_connection: DatabaseConnection, queryId: string): Promise<void> {
    const activeQuery = this.activeQueries.get(queryId);
    if (!activeQuery || activeQuery.cancelSent) {
      return;
    }

    const cancelConnection = createMySqlSideConnection(activeQuery.state.connection.config);

    // An error between commands is reported as an event; unhandled, it would end the process.
    cancelConnection.on('error', () => undefined);
    const attempt = (async () => {
      await connectSideConnection(cancelConnection);
      // The target may have finished while the side connection was opening.
      if (this.activeQueries.get(queryId) !== activeQuery || activeQuery.cancelSent) return;
      activeQuery.cancelSent = true;
      await new Promise<void>((resolve, reject) => {
        cancelConnection.query(`KILL QUERY ${Math.trunc(activeQuery.threadId)}`, (error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      });
    })();

    try {
      if (!(await settlesWithin(attempt, CANCEL_REQUEST_DEADLINE_MS))) {
        cancelConnection.destroy();
        throw new Error('The MySQL server did not answer the cancel request.');
      }
      await attempt;
    } finally {
      if (!(await settlesWithin(closeSideConnection(cancelConnection), CLOSE_DEADLINE_MS))) {
        cancelConnection.destroy();
      }
    }
  }

  getSessionDefaults(connectionId: string) {
    const state = this.runtimeStates.get(connectionId);
    return state && { catalog: state.resolvedDatabase };
  }

  async getCatalogs(connection: DatabaseConnection): Promise<readonly CatalogInfo[]> {
    return getMySqlCatalogs(this.requireRuntimeState(connection), (state, request) =>
      runBoundedMySqlQuery({
        state,
        request,
        activeQueries: this.activeQueries,
      }));
  }

  async getSchemas(connection: DatabaseConnection, catalog: string): Promise<readonly SchemaInfo[]> {
    return getMySqlSchemas(this.requireRuntimeState(connection), catalog, (state, request) =>
      runBoundedMySqlQuery({
        state,
        request,
        activeQueries: this.activeQueries,
      }));
  }

  async getTables(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]> {
    return getMySqlTables(this.requireRuntimeState(connection), catalog, schema, (state, request) =>
      runBoundedMySqlQuery({
        state,
        request,
        activeQueries: this.activeQueries,
      }));
  }

  async getSchemaColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly ColumnInfo[]> {
    return getMySqlSchemaColumns(this.requireRuntimeState(connection), catalog, schema, (state, request) =>
      runBoundedMySqlQuery({
        state,
        request,
        activeQueries: this.activeQueries,
      }));
  }

  async getColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
    table: string,
  ): Promise<readonly ColumnInfo[]> {
    return getMySqlColumns(this.requireRuntimeState(connection), catalog, schema, table, (state, request) =>
      runBoundedMySqlQuery({
        state,
        request,
        activeQueries: this.activeQueries,
      }));
  }

  private async destroyRuntimeState(connectionId: string): Promise<void> {
    const state = this.runtimeStates.get(connectionId);
    if (!state) {
      return;
    }

    this.runtimeStates.delete(connectionId);
    // Ending a pool queues a quit behind any running command, which a silent server never finishes.
    const ended = endPool(state.pool).catch(() => undefined);
    if (!(await settlesWithin(ended, DISCONNECT_GRACE_MS))) {
      for (const activeQuery of this.activeQueries.values()) {
        if (activeQuery.state === state) {
          activeQuery.queryConnection.destroy();
        }
      }
      await settlesWithin(ended, CLOSE_DEADLINE_MS);
    }
  }

  private async connectInternal(config: ConnectionConfig): Promise<DatabaseConnection> {
    const mySqlConfig = requireMySqlConnectionConfig(config);
    const pool = createPool(buildPoolConfig(mySqlConfig));

    try {
      const healthCheck = await runHealthCheck(pool, mySqlConfig);
      const connection: MySqlDatabaseConnection = {
        id: config.id,
        driver: this.id,
        config: mySqlConfig,
        connectedAt: new Date().toISOString(),
      };
      const state: MySqlRuntimeState = {
        pool,
        connection,
        resolvedDatabase: healthCheck.database,
        configuredDatabase: trimOptional(mySqlConfig.settings.database),
      };

      await this.destroyRuntimeState(connection.id);
      this.runtimeStates.set(connection.id, state);
      return connection;
    } catch (error) {
      await endPool(pool).catch(() => undefined);
      throw normalizeMySqlError(error, {
        timeoutSeconds: mySqlConfig.settings.timeoutSeconds,
      });
    }
  }

  private requireRuntimeState(connection: DatabaseConnection): MySqlRuntimeState {
    const mySqlConnection = requireMySqlDatabaseConnection(connection);
    const state = this.runtimeStates.get(mySqlConnection.id);
    if (!state) {
      throw new Error(`No active MySQL runtime exists for connection ${mySqlConnection.config.name}.`);
    }

    return state;
  }
}
