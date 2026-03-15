import { describe, expect, it, vi } from 'vitest';

import { QueryHistoryStore, type QueryHistoryEntry } from '../src/query/historyStore';

function createEntry(id: string): QueryHistoryEntry {
  return {
    id,
    connectionId: 'connection-1',
    connectionName: 'Warehouse',
    documentUri: 'file:///query.sql',
    selectionUsed: false,
    statementCount: 1,
    statementTypes: ['query'],
    sourceLength: 8,
    outcome: 'success',
    startedAt: new Date(0).toISOString(),
    completedAt: new Date(1).toISOString(),
    totalRowCount: 1,
    totalExecutionTimeMs: 25,
    statements: [],
  };
}

describe('QueryHistoryStore', () => {
  it('records entries without mutating the previously returned history array', async () => {
    const existingHistory = [createEntry('existing')];
    const get = vi.fn().mockReturnValue(existingHistory);
    const update = vi.fn().mockResolvedValue(undefined);
    const state = {
      get,
      update,
    } as unknown as import('vscode').Memento;
    const store = new QueryHistoryStore(state);
    const nextEntry = createEntry('next');

    await store.record(nextEntry);

    expect(update).toHaveBeenCalledWith(
      'dbeagle.queryHistory',
      [nextEntry, existingHistory[0]],
    );
    expect(existingHistory).toEqual([createEntry('existing')]);
  });
});
