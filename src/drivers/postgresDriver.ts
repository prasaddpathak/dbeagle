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
import { runBoundedPostgresQuery, streamPostgresQuery } from './postgres/execution';
import {
  getPostgresCatalogs,
  getPostgresColumns,
  getPostgresSchemaColumns,
  getPostgresSchemas,
  getPostgresTables,
} from './postgres/metadata';
import {
  buildHealthCheckSuccessMessage,
  buildPoolConfig,
  createCancelClient,
  normalizePostgresError,
  requirePostgresConnectionConfig,
  requirePostgresDatabaseConnection,
  runHealthCheck,
  trimOptional,
  type ActivePostgresQuery,
  type PostgresBoundedQueryRequest,
  type PostgresDatabaseConnection,
  type PostgresRuntimeState,
} from './postgres/shared';
import { Pool } from 'pg';

export class PostgresDriver implements DatabaseDriver {
  readonly id = 'postgres' as const;
  readonly displayName = 'PostgreSQL';
  readonly features = {
    supportsCancellation: true,
  } as const;

  private readonly runtimeStates = new Map<string, PostgresRuntimeState>();
  private readonly inFlightConnections = new Map<string, Promise<DatabaseConnection>>();
  private readonly activeQueries = new Map<string, ActivePostgresQuery>();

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
    const postgresConfig = requirePostgresConnectionConfig(config);
    const pool = new Pool(buildPoolConfig(postgresConfig));
    pool.on('error', () => undefined);

    try {
      const result = await runHealthCheck(pool, postgresConfig);
      return {
        ok: true,
        message: buildHealthCheckSuccessMessage(postgresConfig, result),
      };
    } catch (error) {
      return {
        ok: false,
        message: normalizePostgresError(error, {
          sql: 'SELECT current_database() AS database_name, current_schema() AS schema_name',
          timeoutSeconds: postgresConfig.settings.timeoutSeconds,
        }).message,
      };
    } finally {
      await pool.end();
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

    return runBoundedPostgresQuery({
      state,
      request: resolvedRequest as PostgresBoundedQueryRequest,
      activeQueries: this.activeQueries,
      cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
    });
  }

  async *stream(connection: DatabaseConnection, request: StreamQueryRequest): AsyncIterable<QueryResultPage> {
    const state = this.requireRuntimeState(connection);
    yield* streamPostgresQuery({
      state,
      connection,
      request,
      activeQueries: this.activeQueries,
      cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
    });
  }

  async cancel(_connection: DatabaseConnection, queryId: string): Promise<void> {
    const activeQuery = this.activeQueries.get(queryId);
    if (!activeQuery) {
      return;
    }

    const cancelClient = createCancelClient(activeQuery.state.connection.config);

    try {
      await cancelClient.connect();
      await cancelClient.query({
        text: 'SELECT pg_catalog.pg_cancel_backend($1)',
        values: [activeQuery.processId],
      });
    } finally {
      await cancelClient.end().catch(() => undefined);
    }
  }

  getSessionDefaults(connectionId: string) {
    const state = this.runtimeStates.get(connectionId);
    return state && { catalog: state.resolvedDatabase, schema: state.resolvedSchema };
  }

  async getCatalogs(connection: DatabaseConnection): Promise<readonly CatalogInfo[]> {
    return getPostgresCatalogs(this.requireRuntimeState(connection));
  }

  async getSchemas(connection: DatabaseConnection, catalog: string): Promise<readonly SchemaInfo[]> {
    return getPostgresSchemas(
      this.requireRuntimeState(connection),
      catalog,
      (state, request) =>
        runBoundedPostgresQuery({
          state,
          request,
          activeQueries: this.activeQueries,
          cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
        }),
    );
  }

  async getTables(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]> {
    return getPostgresTables(
      this.requireRuntimeState(connection),
      catalog,
      schema,
      (state, request) =>
        runBoundedPostgresQuery({
          state,
          request,
          activeQueries: this.activeQueries,
          cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
        }),
    );
  }

  async getSchemaColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly ColumnInfo[]> {
    return getPostgresSchemaColumns(
      this.requireRuntimeState(connection),
      catalog,
      schema,
      (state, request) =>
        runBoundedPostgresQuery({
          state,
          request,
          activeQueries: this.activeQueries,
          cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
        }),
    );
  }

  async getColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
    table: string,
  ): Promise<readonly ColumnInfo[]> {
    return getPostgresColumns(
      this.requireRuntimeState(connection),
      catalog,
      schema,
      table,
      (state, request) =>
        runBoundedPostgresQuery({
          state,
          request,
          activeQueries: this.activeQueries,
          cancelQuery: (runtimeConnection, queryId) => this.cancel(runtimeConnection, queryId),
        }),
    );
  }

  private async destroyRuntimeState(connectionId: string): Promise<void> {
    const state = this.runtimeStates.get(connectionId);
    if (!state) {
      return;
    }

    this.runtimeStates.delete(connectionId);
    await state.pool.end();
  }

  private async connectInternal(config: ConnectionConfig): Promise<DatabaseConnection> {
    const postgresConfig = requirePostgresConnectionConfig(config);
    const pool = new Pool(buildPoolConfig(postgresConfig));
    pool.on('error', () => undefined);

    try {
      const healthCheck = await runHealthCheck(pool, postgresConfig);
      const connection: PostgresDatabaseConnection = {
        id: config.id,
        driver: this.id,
        config: postgresConfig,
        connectedAt: new Date().toISOString(),
      };
      const state: PostgresRuntimeState = {
        pool,
        connection,
        resolvedDatabase: healthCheck.database,
        resolvedSchema: healthCheck.schema,
        configuredSchema: trimOptional(postgresConfig.settings.schema),
      };

      await this.destroyRuntimeState(connection.id);
      this.runtimeStates.set(connection.id, state);
      return connection;
    } catch (error) {
      await pool.end();
      throw normalizePostgresError(error, {
        sql: 'SELECT current_database() AS database_name, current_schema() AS schema_name',
        timeoutSeconds: postgresConfig.settings.timeoutSeconds,
      });
    }
  }

  private requireRuntimeState(connection: DatabaseConnection): PostgresRuntimeState {
    const postgresConnection = requirePostgresDatabaseConnection(connection);
    const state = this.runtimeStates.get(postgresConnection.id);
    if (!state) {
      throw new Error(`No active PostgreSQL runtime exists for connection ${postgresConnection.config.name}.`);
    }

    return state;
  }
}
