import { randomUUID } from 'node:crypto';
import { getDriverDisplayName } from '../drivers/descriptors';
import type { BoundedQueryRequest, CatalogInfo, ColumnInfo, ConnectionConfig, DatabaseConnection, DatabaseDriver, DriverHealthStatus, DriverId, QueryResult, QueryResultPage, SchemaInfo, StreamQueryRequest, TableInfo, TableReference } from '../drivers/interfaces';
import { buildLimitedSql, buildTablePreviewSql } from '../drivers/sqlHelpers';
import type { NativePageResponse } from '../native/types';
import type { ConnectionProfile, QueryStatus } from './contracts';
import { RuntimeRpcError, type RuntimeClient } from './client';

/** VS Code adapter. Database sockets and pools live exclusively in the child runtime. */
export class RuntimeDatabaseDriver implements DatabaseDriver {
  readonly features = { supportsCancellation: true };
  readonly displayName: string;
  constructor(readonly id: DriverId, private readonly client: Pick<RuntimeClient, 'invoke'>, private readonly allowWrites: () => boolean = () => false, private readonly maxRows: () => number = () => 100_000) { this.displayName = getDriverDisplayName(id); }
  buildLimitedSql(sql: string, limit: number): string { return buildLimitedSql(this.id, sql, limit); }
  buildTablePreviewSql(table: TableReference, limit: number): string { return buildTablePreviewSql(this.id, table, limit); }
  private async session(config: ConnectionConfig, persist: boolean): Promise<void> {
    const profiles = await this.client.invoke('connections.list') as ConnectionProfile[];
    const existing = profiles.find(p => p.id === config.id);
    const settings = { ...config.settings };
    const headers = 'headers' in settings ? settings.headers : undefined;
    delete (settings as { headers?: unknown }).headers;
    const stored = { ...config };
    delete stored.password;
    const profile = { ...stored, settings, mcpEnabled: existing?.mcpEnabled ?? false, allowWrites: existing?.allowWrites ?? false, secretRef: existing?.secretRef, headersSecretRef: existing?.headersSecretRef };
    if (persist && JSON.stringify(existing) !== JSON.stringify(profile)) await this.client.invoke('connections.save', { profile });
    await this.client.invoke('connections.session', { profile, password: config.password, headers });
  }
  async connect(config: ConnectionConfig): Promise<DatabaseConnection> {
    await this.session(config, true);
    await this.client.invoke('connections.connect', { connectionId: config.id });
    return { id: config.id, driver: this.id, config, connectedAt: new Date().toISOString() };
  }
  async disconnect(connection: DatabaseConnection): Promise<void> { await this.client.invoke('connections.disconnect', { connectionId: connection.id }); }
  async testConnection(config: ConnectionConfig): Promise<DriverHealthStatus> {
    const temporary = { ...config, id: `test-${randomUUID()}` };
    await this.session(temporary, false);
    try { return await this.client.invoke('connections.test', { connectionId: temporary.id }) as DriverHealthStatus; }
    finally { await this.client.invoke('connections.disconnect', { connectionId: temporary.id }); }
  }
  async execute(connection: DatabaseConnection, request: BoundedQueryRequest): Promise<QueryResult> {
    const rows: (readonly unknown[])[] = []; let columns: QueryResult['columns'] = []; let queryId: string | undefined; let stats: QueryResult['stats'];
    for await (const page of this.stream(connection, { kind: 'stream', sql: this.buildLimitedSql(request.sql, request.rowLimit), pageSize: Math.min(100, request.rowLimit), timeoutSeconds: request.timeoutSeconds })) {
      stats = page.stats ?? stats; columns = page.columns; rows.push(...page.rows.slice(0, request.rowLimit - rows.length)); queryId = page.queryId;
      if (rows.length >= request.rowLimit) break;
    }
    return { columns, rows, rowCount: rows.length, queryId, stats, executionTimeMs: stats?.executionTimeMs, truncated: rows.length >= request.rowLimit };
  }
  async *stream(connection: DatabaseConnection, request: StreamQueryRequest): AsyncIterable<QueryResultPage> {
    if (request.abortSignal?.aborted) return;
    const start = await this.client.invoke('query.start', { connectionId: connection.id, sql: request.sql, allowWrites: this.allowWrites(), maxRows: Math.min(1_000_000, Math.max(1, Math.trunc(this.maxRows()))), pageSize: request.pageSize, timeoutSeconds: request.timeoutSeconds }) as QueryStatus;
    const queryId = start.queryId;
    const cancel = () => { void this.client.invoke('query.cancel', { queryId }).catch(() => undefined); };
    request.abortSignal?.addEventListener('abort', cancel, { once: true });
    if (request.abortSignal?.aborted) cancel();
    let offset = 0; let pageNumber = 0; let limit = request.pageSize;
    try {
      while (true) {
        const status = await this.client.invoke('query.status', { queryId }) as QueryStatus;
        let page: NativePageResponse;
        while (true) {
          try { page = await this.client.invoke('result.page', { queryId, offset, limit }) as NativePageResponse; break; }
          catch (error) {
            if (!(error instanceof RuntimeRpcError) || error.code !== -32001 || limit <= 1) throw error;
            limit = Math.max(1, Math.floor(limit / 2));
          }
        }
        const finished = status.status !== 'running' && offset + page.rows.length >= status.rowCount;
        if (finished && (status.status === 'failed' || status.status === 'cancelled')) throw new Error(status.error ?? (status.status === 'cancelled' ? 'Query cancelled.' : 'Query failed.'));
        if (page.rows.length || finished) {
          offset += page.rows.length;
          yield { columns: page.columns, rows: page.rows, queryId, pageNumber: pageNumber++, isLast: finished, truncated: finished && status.truncated, stats: status.stats };
        }
        if (finished) {
          break;
        }
        if (!page.rows.length) await new Promise(resolve => setTimeout(resolve, 25));
      }
    } finally {
      request.abortSignal?.removeEventListener('abort', cancel);
      await this.client.invoke('result.release', { queryId }).catch(() => undefined);
    }
  }
  async cancel(_connection: DatabaseConnection, queryId: string): Promise<void> { await this.client.invoke('query.cancel', { queryId }); }
  private metadata(connection: DatabaseConnection, method: string, params: Record<string, unknown> = {}): Promise<unknown> { return this.client.invoke(`metadata.${method}`, { connectionId: connection.id, ...params }); }
  async getCatalogs(c: DatabaseConnection): Promise<readonly CatalogInfo[]> { return await this.metadata(c, 'catalogs') as CatalogInfo[]; }
  async getSchemas(c: DatabaseConnection, catalog: string): Promise<readonly SchemaInfo[]> { return await this.metadata(c, 'schemas', { catalog }) as SchemaInfo[]; }
  async getTables(c: DatabaseConnection, catalog: string, schema: string): Promise<readonly TableInfo[]> { return await this.metadata(c, 'tables', { catalog, schema }) as TableInfo[]; }
  async getColumns(c: DatabaseConnection, catalog: string, schema: string, table: string): Promise<readonly ColumnInfo[]> { return await this.metadata(c, 'columns', { catalog, schema, table }) as ColumnInfo[]; }
  async getSchemaColumns(c: DatabaseConnection, catalog: string, schema: string): Promise<readonly ColumnInfo[]> {
    return await this.metadata(c, 'schemaColumns', { catalog, schema }) as ColumnInfo[];
  }
}
