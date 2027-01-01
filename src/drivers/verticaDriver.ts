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
import { runBoundedVerticaQuery, streamVerticaQuery } from './vertica/execution';
import {
  getVerticaCatalogs,
  getVerticaColumns,
  getVerticaSchemaColumns,
  getVerticaSchemas,
  getVerticaTables,
} from './vertica/metadata';
import {
  VerticaConnectionPool,
  runHealthCheck,
} from './vertica/runtime';
import {
  buildHealthCheckSuccessMessage,
  normalizeVerticaError,
  requireVerticaConnectionConfig,
  requireVerticaDatabaseConnection,
  trimOptional,
  type ActiveVerticaQuery,
  type VerticaBoundedQueryRequest,
  type VerticaDatabaseConnection,
  type VerticaRuntimeState,
} from './vertica/shared';

export class VerticaDriver implements DatabaseDriver {
  readonly id = 'vertica' as const;
  readonly displayName = 'Vertica';
  readonly features = {
    supportsCancellation: true,
  } as const;

  private readonly runtimeStates = new Map<string, VerticaRuntimeState>();
  private readonly inFlightConnections = new Map<string, Promise<DatabaseConnection>>();
  private readonly activeQueries = new Map<string, ActiveVerticaQuery>();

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
    const verticaConfig = requireVerticaConnectionConfig(config);
    const pool = new VerticaConnectionPool(verticaConfig, 1);

    try {
      const result = await runHealthCheck(pool, verticaConfig);
      return {
        ok: true,
        message: buildHealthCheckSuccessMessage(verticaConfig, result),
      };
    } catch (error) {
      return {
        ok: false,
        message: normalizeVerticaError(error, {
          timeoutSeconds: verticaConfig.settings.timeoutSeconds,
        }).message,
      };
    } finally {
      await pool.close().catch(() => undefined);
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

    return runBoundedVerticaQuery({
      state,
      request: resolvedRequest as VerticaBoundedQueryRequest,
      activeQueries: this.activeQueries,
      cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
    });
  }

  async *stream(connection: DatabaseConnection, request: StreamQueryRequest): AsyncIterable<QueryResultPage> {
    const state = this.requireRuntimeState(connection);
    yield* streamVerticaQuery({
      state,
      connection,
      request,
      activeQueries: this.activeQueries,
      cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
    });
  }

  async cancel(_connection: DatabaseConnection, queryId: string): Promise<void> {
    const activeQuery = this.activeQueries.get(queryId);
    if (!activeQuery || activeQuery.managedClient.closed) {
      return;
    }

    // Not awaited: the session is out of the pool at once, and pool.close() waits for the server to be told.
    void activeQuery.state.pool.destroy(activeQuery.managedClient).catch(() => undefined);
  }

  getSessionDefaults(connectionId: string) {
    const state = this.runtimeStates.get(connectionId);
    return state && { catalog: state.resolvedDatabase, schema: state.resolvedSchema };
  }

  async getCatalogs(connection: DatabaseConnection): Promise<readonly CatalogInfo[]> {
    return getVerticaCatalogs(this.requireRuntimeState(connection));
  }

  async getSchemas(connection: DatabaseConnection, catalog: string): Promise<readonly SchemaInfo[]> {
    return getVerticaSchemas(this.requireRuntimeState(connection), catalog, (state, request) =>
      runBoundedVerticaQuery({
        state,
        request,
        activeQueries: this.activeQueries,
        cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
      }));
  }

  async getTables(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]> {
    return getVerticaTables(this.requireRuntimeState(connection), catalog, schema, (state, request) =>
      runBoundedVerticaQuery({
        state,
        request,
        activeQueries: this.activeQueries,
        cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
      }));
  }

  async getSchemaColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly ColumnInfo[]> {
    return getVerticaSchemaColumns(this.requireRuntimeState(connection), catalog, schema, (state, request) =>
      runBoundedVerticaQuery({
        state,
        request,
        activeQueries: this.activeQueries,
        cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
      }));
  }

  async getColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
    table: string,
  ): Promise<readonly ColumnInfo[]> {
    return getVerticaColumns(this.requireRuntimeState(connection), catalog, schema, table, (state, request) =>
      runBoundedVerticaQuery({
        state,
        request,
        activeQueries: this.activeQueries,
        cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
      }));
  }

  private async destroyRuntimeState(connectionId: string): Promise<void> {
    const state = this.runtimeStates.get(connectionId);
    if (!state) {
      return;
    }

    this.runtimeStates.delete(connectionId);
    await state.pool.close().catch(() => undefined);
  }

  private async connectInternal(config: ConnectionConfig): Promise<DatabaseConnection> {
    const verticaConfig = requireVerticaConnectionConfig(config);
    const pool = new VerticaConnectionPool(verticaConfig);

    try {
      const healthCheck = await runHealthCheck(pool, verticaConfig);
      const connection: VerticaDatabaseConnection = {
        id: config.id,
        driver: this.id,
        config: verticaConfig,
        connectedAt: new Date().toISOString(),
      };
      const state: VerticaRuntimeState = {
        pool,
        connection,
        resolvedDatabase: healthCheck.database,
        resolvedSchema: healthCheck.schema,
        configuredSchema: trimOptional(verticaConfig.settings.schema),
      };

      this.runtimeStates.set(connection.id, state);
      return connection;
    } catch (error) {
      await pool.close().catch(() => undefined);
      throw normalizeVerticaError(error, {
        timeoutSeconds: verticaConfig.settings.timeoutSeconds,
      });
    }
  }

  private requireRuntimeState(connection: DatabaseConnection): VerticaRuntimeState {
    const verticaConnection = requireVerticaDatabaseConnection(connection);
    const state = this.runtimeStates.get(verticaConnection.id);
    if (!state) {
      throw new Error(`No runtime state was found for Vertica connection ${verticaConnection.id}.`);
    }

    return state;
  }
}
