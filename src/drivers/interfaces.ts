import { getDriverDisplayName as getRegisteredDriverDisplayName } from './descriptors';
import type { ConnectionDriverId, StoredConnectionConfig } from '../types/connections';

export type DriverId = ConnectionDriverId;

export interface DriverFeatures {
  readonly supportsCancellation: boolean;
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
  /** Rows the caller will keep. A driver need not fetch more than one row beyond it. */
  readonly maxRows?: number;
  /** Bytes the caller can ever retain. A driver may stop a read whose rows alone exceed it. */
  readonly maxBytes?: number;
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
  readonly truncated?: boolean;
  readonly queryId?: string;
  readonly stats?: QueryStats;
}

export type ConnectionConfig = StoredConnectionConfig & {
  readonly password?: string;
};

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

export interface TableReference {
  readonly catalog: string;
  readonly schema: string;
  readonly table: string;
}

export interface DatabaseDriver {
  readonly id: DriverId;
  readonly displayName: string;
  readonly features: DriverFeatures;

  buildLimitedSql(sql: string, rowLimit: number): string;
  buildTablePreviewSql(table: TableReference, rowLimit: number): string;

  connect(config: ConnectionConfig): Promise<DatabaseConnection>;
  disconnect(connection: DatabaseConnection): Promise<void>;
  testConnection(config: ConnectionConfig): Promise<DriverHealthStatus>;

  execute(connection: DatabaseConnection, request: BoundedQueryRequest): Promise<QueryResult>;
  stream(connection: DatabaseConnection, request: StreamQueryRequest): AsyncIterable<QueryResultPage>;
  cancel(connection: DatabaseConnection, queryId: string): Promise<void>;
  /** What the open connection resolved as its default catalog and schema; undefined when not connected. No query. */
  getSessionDefaults?(connectionId: string): { readonly catalog?: string; readonly schema?: string } | undefined;

  getCatalogs(connection: DatabaseConnection): Promise<readonly CatalogInfo[]>;
  getSchemas(connection: DatabaseConnection, catalog: string): Promise<readonly SchemaInfo[]>;
  getTables(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly TableInfo[]>;
  getSchemaColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
  ): Promise<readonly ColumnInfo[]>;
  getColumns(
    connection: DatabaseConnection,
    catalog: string,
    schema: string,
    table: string,
  ): Promise<readonly ColumnInfo[]>;
}

export function getDriverDisplayName(driverId: DriverId): string {
  return getRegisteredDriverDisplayName(driverId);
}
