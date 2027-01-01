import type { StoredConnectionConfig } from '../types/connections';
import type { NativeViewOptions } from '../native/types';

export const RUNTIME_PROTOCOL_VERSION = 1;
export const DEFAULT_PAGE_SIZE = 100;
export const DEFAULT_MAX_ROWS = 100_000;
export type SecretReference = { readonly kind: 'env' | 'keychain'; readonly name: string };
export interface SecretProvider {
  get(reference: SecretReference): Promise<string | undefined>;
  set(reference: SecretReference, value: string): Promise<void>;
  delete(reference: SecretReference): Promise<void>;
}
export type ConnectionProfile = StoredConnectionConfig & {
  readonly mcpEnabled: boolean;
  readonly allowWrites?: boolean;
  readonly secretRef?: SecretReference;
  readonly headersSecretRef?: SecretReference;
};
export interface QueryStartParams {
  readonly connectionId: string;
  readonly sql: string;
  readonly pageSize?: number;
  readonly maxRows?: number;
  readonly timeoutSeconds?: number;
  readonly allowWrites?: boolean;
}
export interface QueryStatus {
  readonly queryId: string;
  readonly connectionId: string;
  readonly status: 'running' | 'completed' | 'cancelled' | 'failed';
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly stats?: import('../drivers/interfaces').QueryStats;
  readonly cancellationRequested?: boolean;
  readonly cancelReason?: 'user' | 'timeout';
  readonly error?: string;
}
export interface QueryStats {
  readonly queryId: string;
  readonly elapsedMs: number;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly retainedBytes: number;
  readonly diskBytes: 0;
  readonly storage: 'memory';
  readonly finalized: boolean;
}
export interface ResultPageParams {
  readonly queryId: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly options?: NativeViewOptions;
}
export type RuntimeMethod = 'system.info' | 'connections.list' | 'connections.save' | 'connections.remove' | 'connections.test' | 'connections.connect' |
  'metadata.catalogs' | 'metadata.schemas' | 'metadata.tables' | 'metadata.columns' | 'metadata.schemaColumns' | 'metadata.search' |
  'query.start' | 'query.status' | 'query.cancel' | 'result.page' | 'result.stats' | 'result.chart' | 'result.columnProfile' | 'result.export' | 'result.release' | 'sql.complete' | 'sql.format' | 'sql.statements' | 'sql.suggest' | 'metadata.invalidate';
