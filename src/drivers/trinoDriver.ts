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
  TableReference,
  TableInfo,
} from './interfaces';
import { buildLimitedSql, buildTablePreviewSql } from './sqlHelpers';
import { executeTrinoQuery, streamTrinoQuery } from './trino/execution';
import { requireTrinoConnectionConfig } from './trino/config';
import { loadCatalogs, loadColumns, loadSchemaColumns, loadSchemas, loadTables } from './trino/metadata';
import { buildHealthCheckSuccessMessage, type TrinoRuntimeState } from './trino/shared';
import {
  createRuntimeState,
  disposeRuntimeState,
  runConnectCheck,
  runHealthCheck,
} from './trino/runtime';

export class TrinoDriver implements DatabaseDriver {
  readonly id = 'trino' as const;
  readonly displayName = 'Trino';
  readonly features = {
    supportsCancellation: true,
  } as const;

  private readonly runtimeStates = new Map<string, TrinoRuntimeState>();
  private readonly inFlightConnections = new Map<string, Promise<DatabaseConnection>>();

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
    this.destroyRuntimeState(connection.id);
  }

  async testConnection(config: ConnectionConfig): Promise<DriverHealthStatus> {
    const trinoConfig = requireTrinoConnectionConfig(config);
    const state = createRuntimeState(trinoConfig, this.id);

    try {
      await runHealthCheck(state, trinoConfig.settings.timeoutSeconds);
      return { ok: true, message: buildHealthCheckSuccessMessage(trinoConfig) };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : 'The Trino connection check failed.',
      };
    } finally {
      disposeRuntimeState(state);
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
    return executeTrinoQuery({
      state,
      connection,
      request: resolvedRequest,
      cancelQuery: (queryId) => this.cancel(connection, queryId),
    });
  }

  async *stream(connection: DatabaseConnection, request: StreamQueryRequest): AsyncIterable<QueryResultPage> {
    const state = this.requireRuntimeState(connection);
    yield* streamTrinoQuery({
      state,
      connection,
      request,
      cancelQuery: (queryId) => this.cancel(connection, queryId),
    });
  }

  async cancel(connection: DatabaseConnection, queryId: string): Promise<void> {
    const state = this.requireRuntimeState(connection);
    await state.client.cancel(queryId);
  }

  async getCatalogs(connection: DatabaseConnection): Promise<readonly CatalogInfo[]> {
    return loadCatalogs(connection, (request) => this.execute(connection, request));
  }

  async getSchemas(connection: DatabaseConnection, catalog: string): Promise<readonly SchemaInfo[]> {
    return loadSchemas(connection, catalog, (request) => this.execute(connection, request));
  }

  async getTables(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]> {
    return loadTables(connection, catalog, schema, (request) => this.execute(connection, request));
  }

  async getSchemaColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly ColumnInfo[]> {
    return loadSchemaColumns(connection, catalog, schema, (request) => this.execute(connection, request));
  }

  async getColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
    table: string,
  ): Promise<readonly ColumnInfo[]> {
    return loadColumns(connection, catalog, schema, table, (request) => this.execute(connection, request));
  }

  private destroyRuntimeState(connectionId: string): void {
    const state = this.runtimeStates.get(connectionId);
    if (!state) {
      return;
    }

    disposeRuntimeState(state);
    this.runtimeStates.delete(connectionId);
  }

  private async connectInternal(config: ConnectionConfig): Promise<DatabaseConnection> {
    const trinoConfig = requireTrinoConnectionConfig(config);
    const state = createRuntimeState(trinoConfig, this.id);

    try {
      await runConnectCheck(state, trinoConfig.settings.timeoutSeconds);
    } catch (error) {
      disposeRuntimeState(state);
      throw error;
    }

    this.destroyRuntimeState(state.connection.id);
    this.runtimeStates.set(state.connection.id, state);
    return state.connection;
  }

  private requireRuntimeState(connection: DatabaseConnection): TrinoRuntimeState {
    const state = this.runtimeStates.get(connection.id);
    if (!state) {
      throw new Error(`No active Trino runtime exists for connection ${connection.config.name}.`);
    }

    return state;
  }
}
