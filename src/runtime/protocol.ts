export const MAX_RPC_BYTES = 8 * 1024 * 1024;
export interface RuntimeEndpoint {
  invoke(method: string, params?: unknown): Promise<unknown>;
  dispose(): Promise<void>;
}
export type RpcResponse = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } };

export async function dispatchRpc(runtime: RuntimeEndpoint, input: unknown): Promise<RpcResponse> {
  const request = input as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown } | null;
  const id = request && (typeof request.id === 'string' || typeof request.id === 'number') ? request.id : null;
  if (!request || typeof request !== 'object' || request.jsonrpc !== '2.0' || id === null || typeof request.method !== 'string') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Expected a JSON-RPC 2.0 request with id and method.' } };
  }
  try {
    return { jsonrpc: '2.0', id, result: await runtime.invoke(request.method, request.params ?? {}) };
  } catch (error) {
    return { jsonrpc: '2.0', id, error: { code: -32000, message: error instanceof Error ? error.message : typeof error === 'string' && error ? error.slice(0, 4096) : 'Runtime operation failed.' } };
  }
}
