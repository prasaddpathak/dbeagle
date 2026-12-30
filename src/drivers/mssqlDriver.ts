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
import { runBoundedMssqlQuery, streamMssqlQuery } from './mssql/execution';
import {
  getMssqlCatalogs,
  getMssqlColumns,
  getMssqlSchemaColumns,
  getMssqlSchemas,
  getMssqlTables,
} from './mssql/metadata';
import {
  MssqlConnectionPool,
  runHealthCheck,
} from './mssql/runtime';
import {
  buildHealthCheckSuccessMessage,
  normalizeMssqlError,
  requireMssqlConnectionConfig,
  requireMssqlDatabaseConnection,
  trimOptional,
  type ActiveMssqlQuery,
  type MssqlBoundedQueryRequest,
  type MssqlDatabaseConnection,
  type MssqlRuntimeState,
} from './mssql/shared';

export class MssqlDriver implements DatabaseDriver {
  readonly id = 'mssql' as const;
  readonly displayName = 'Microsoft SQL Server';
  readonly features = {
    supportsCancellation: true,
  } as const;

  private readonly runtimeStates = new Map<string, MssqlRuntimeState>();
  private readonly inFlightConnections = new Map<string, Promise<DatabaseConnection>>();
  private readonly activeQueries = new Map<string, ActiveMssqlQuery>();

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
    const mssqlConfig = requireMssqlConnectionConfig(config);
    const pool = new MssqlConnectionPool(mssqlConfig, 1);

    try {
      const result = await runHealthCheck(pool, mssqlConfig);
      return {
        ok: true,
        message: buildHealthCheckSuccessMessage(mssqlConfig, result),
      };
    } catch (error) {
      return {
        ok: false,
        message: normalizeMssqlError(error, {
          timeoutSeconds: mssqlConfig.settings.timeoutSeconds,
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

    return runBoundedMssqlQuery({
      state,
      request: resolvedRequest as MssqlBoundedQueryRequest,
      activeQueries: this.activeQueries,
    });
  }

  async *stream(connection: DatabaseConnection, request: StreamQueryRequest): AsyncIterable<QueryResultPage> {
    const state = this.requireRuntimeState(connection);
    yield* streamMssqlQuery({
      state,
      connection,
      request,
      activeQueries: this.activeQueries,
      cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
    });
  }

  async cancel(_connection: DatabaseConnection, queryId: string): Promise<void> {
    const activeQuery = this.activeQueries.get(queryId);
    if (!activeQuery || activeQuery.pooledConnection.closed) {
      return;
    }

    activeQuery.pooledConnection.connection.cancel();
  }

  getSessionDefaults(connectionId: string) {
    const state = this.runtimeStates.get(connectionId);
    return state && { catalog: state.resolvedDatabase, schema: state.resolvedSchema };
  }

  async getCatalogs(connection: DatabaseConnection): Promise<readonly CatalogInfo[]> {
    return getMssqlCatalogs(this.requireRuntimeState(connection), (state, request) =>
      runBoundedMssqlQuery({
        state,
        request,
        activeQueries: this.activeQueries,
      }));
  }

  async getSchemas(connection: DatabaseConnection, catalog: string): Promise<readonly SchemaInfo[]> {
    return getMssqlSchemas(this.requireRuntimeState(connection), catalog, (state, request) =>
      runBoundedMssqlQuery({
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
    return getMssqlTables(this.requireRuntimeState(connection), catalog, schema, (state, request) =>
      runBoundedMssqlQuery({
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
    return getMssqlSchemaColumns(this.requireRuntimeState(connection), catalog, schema, (state, request) =>
      runBoundedMssqlQuery({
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
    return getMssqlColumns(this.requireRuntimeState(connection), catalog, schema, table, (state, request) =>
      runBoundedMssqlQuery({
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
    await state.pool.close().catch(() => undefined);
  }

  private async connectInternal(config: ConnectionConfig): Promise<DatabaseConnection> {
    const mssqlConfig = requireMssqlConnectionConfig(config);
    const pool = new MssqlConnectionPool(mssqlConfig);

    try {
      const healthCheck = await runHealthCheck(pool, mssqlConfig);
      const connection: MssqlDatabaseConnection = {
        id: config.id,
        driver: this.id,
        config: mssqlConfig,
        connectedAt: new Date().toISOString(),
      };
      const state: MssqlRuntimeState = {
        pool,
        connection,
        resolvedDatabase: healthCheck.database,
        resolvedSchema: healthCheck.schema,
        configuredDatabase: trimOptional(mssqlConfig.settings.database),
        configuredSchema: trimOptional(mssqlConfig.settings.schema),
      };

      await this.destroyRuntimeState(connection.id);
      this.runtimeStates.set(connection.id, state);
      return connection;
    } catch (error) {
      await pool.close().catch(() => undefined);
      throw normalizeMssqlError(error, {
        timeoutSeconds: mssqlConfig.settings.timeoutSeconds,
      });
    }
  }

  private requireRuntimeState(connection: DatabaseConnection): MssqlRuntimeState {
    const mssqlConnection = requireMssqlDatabaseConnection(connection);
    const state = this.runtimeStates.get(mssqlConnection.id);
    if (!state) {
      throw new Error(`No active SQL Server runtime exists for connection ${mssqlConnection.config.name}.`);
    }

    return state;
  }
}
