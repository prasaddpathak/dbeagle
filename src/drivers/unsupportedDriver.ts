import type {
  BoundedQueryRequest,
  CatalogInfo,
  ColumnInfo,
  ConnectionConfig,
  DatabaseConnection,
  DatabaseDriver,
  DriverFeatures,
  DriverHealthStatus,
  DriverId,
  QueryResult,
  QueryResultPage,
  SchemaInfo,
  StreamQueryRequest,
  TableInfo,
  TableReference,
} from './interfaces';
import { getDriverDisplayName } from './interfaces';

function buildNotImplementedMessage(driverId: DriverId): string {
  return `${getDriverDisplayName(driverId)} support is not implemented yet in this build.`;
}

export class UnsupportedDriver implements DatabaseDriver {
  readonly displayName: string;
  readonly features: DriverFeatures = {
    supportsCancellation: false,
  };

  constructor(readonly id: DriverId) {
    this.displayName = getDriverDisplayName(id);
  }

  buildLimitedSql(_sql: string, _rowLimit: number): string {
    throw new Error(buildNotImplementedMessage(this.id));
  }

  buildTablePreviewSql(_table: TableReference, _rowLimit: number): string {
    throw new Error(buildNotImplementedMessage(this.id));
  }

  async connect(_config: ConnectionConfig): Promise<DatabaseConnection> {
    throw new Error(buildNotImplementedMessage(this.id));
  }

  async disconnect(_connection: DatabaseConnection): Promise<void> {
    return undefined;
  }

  async testConnection(_config: ConnectionConfig): Promise<DriverHealthStatus> {
    return {
      ok: false,
      message: buildNotImplementedMessage(this.id),
    };
  }

  async execute(
    _connection: DatabaseConnection,
    _request: BoundedQueryRequest,
  ): Promise<QueryResult> {
    throw new Error(buildNotImplementedMessage(this.id));
  }

  stream(
    _connection: DatabaseConnection,
    _request: StreamQueryRequest,
  ): AsyncIterable<QueryResultPage> {
    throw new Error(buildNotImplementedMessage(this.id));
  }

  async cancel(_connection: DatabaseConnection, _queryId: string): Promise<void> {
    throw new Error(buildNotImplementedMessage(this.id));
  }

  async getCatalogs(_connection: DatabaseConnection): Promise<readonly CatalogInfo[]> {
    throw new Error(buildNotImplementedMessage(this.id));
  }

  async getSchemas(
    _connection: DatabaseConnection,
    _catalog: string,
  ): Promise<readonly SchemaInfo[]> {
    throw new Error(buildNotImplementedMessage(this.id));
  }

  async getTables(
    _connection: DatabaseConnection,
    _catalog: string,
    _schema: string,
  ): Promise<readonly TableInfo[]> {
    throw new Error(buildNotImplementedMessage(this.id));
  }

  async getSchemaColumns(
    _connection: DatabaseConnection,
    _catalog: string,
    _schema: string,
  ): Promise<readonly ColumnInfo[]> {
    throw new Error(buildNotImplementedMessage(this.id));
  }

  async getColumns(
    _connection: DatabaseConnection,
    _catalog: string,
    _schema: string,
    _table: string,
  ): Promise<readonly ColumnInfo[]> {
    throw new Error(buildNotImplementedMessage(this.id));
  }
}
