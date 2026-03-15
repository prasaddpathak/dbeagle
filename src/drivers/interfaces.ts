import type { ConnectionDriverId, StoredConnectionConfig } from '../types/connections';

export type DriverId = ConnectionDriverId;

export interface DriverFeatures {
  readonly supportsStreaming: boolean;
  readonly supportsCancellation: boolean;
  readonly supportsHealthChecks: boolean;
  readonly supportsCustomHeaders: boolean;
  readonly supportsSqlExecution: boolean;
  readonly supportsSchemaIntrospection: boolean;
}

export interface ColumnMetadata {
  readonly name: string;
  readonly type?: string;
}

export type QueryRow = readonly unknown[];

export interface QueryStats {
  readonly rowCount?: number;
  readonly executionTimeMs?: number;
  readonly bytesRead?: number;
}

interface ReadOnlyQueryRequestBase {
  readonly sql: string;
  readonly timeoutSeconds?: number;
}

export interface BoundedQueryRequest extends ReadOnlyQueryRequestBase {
  readonly kind: 'bounded';
  readonly rowLimit: number;
  readonly purpose: 'test-connection' | 'metadata' | 'preview' | 'chart';
}

export interface StreamQueryRequest extends ReadOnlyQueryRequestBase {
  readonly kind: 'stream';
  readonly pageSize: number;
  readonly abortSignal?: AbortSignal;
}

export interface QueryResult {
  readonly columns: readonly ColumnMetadata[];
  readonly rows: readonly QueryRow[];
  readonly rowCount: number;
  readonly executionTimeMs?: number;
  readonly queryId?: string;
  readonly truncated: boolean;
  readonly stats?: QueryStats;
}

export interface QueryResultPage {
  readonly columns: readonly ColumnMetadata[];
  readonly rows: readonly QueryRow[];
  readonly pageNumber: number;
  readonly isLast: boolean;
  readonly queryId?: string;
  readonly stats?: QueryStats;
}

export interface ConnectionConfig extends StoredConnectionConfig {
  readonly password?: string;
}

export interface DatabaseConnection {
  readonly id: string;
  readonly driver: DriverId;
  readonly config: ConnectionConfig;
  readonly connectedAt: string;
}

export interface DriverHealthStatus {
  readonly ok: boolean;
  readonly message?: string;
}

export interface CatalogInfo {
  readonly name: string;
}

export interface SchemaInfo {
  readonly catalog: string;
  readonly name: string;
}

export interface TableInfo {
  readonly catalog: string;
  readonly schema: string;
  readonly name: string;
  readonly type: 'table' | 'view';
}

export interface ColumnInfo {
  readonly catalog: string;
  readonly schema: string;
  readonly table: string;
  readonly name: string;
  readonly type: string;
  readonly nullable?: boolean;
}

export interface DatabaseDriver {
  readonly id: DriverId;
  readonly displayName: string;
  readonly features: DriverFeatures;

  connect(config: ConnectionConfig): Promise<DatabaseConnection>;
  disconnect(connection: DatabaseConnection): Promise<void>;
  testConnection(config: ConnectionConfig): Promise<DriverHealthStatus>;

  execute(connection: DatabaseConnection, request: BoundedQueryRequest): Promise<QueryResult>;
  stream(connection: DatabaseConnection, request: StreamQueryRequest): AsyncIterable<QueryResultPage>;
  cancel(connection: DatabaseConnection, queryId: string): Promise<void>;

  getCatalogs(connection: DatabaseConnection): Promise<readonly CatalogInfo[]>;
  getSchemas(connection: DatabaseConnection, catalog: string): Promise<readonly SchemaInfo[]>;
  getTables(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]>;
  getColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
    table: string,
  ): Promise<readonly ColumnInfo[]>;
}

const DRIVER_DISPLAY_NAMES: Record<DriverId, string> = {
  trino: 'Trino',
};

export function getDriverDisplayName(driverId: DriverId): string {
  return DRIVER_DISPLAY_NAMES[driverId] ?? driverId;
}
