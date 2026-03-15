import type { Memento } from 'vscode';

const QUERY_HISTORY_KEY = 'dbeagle.queryHistory';
const DEFAULT_HISTORY_LIMIT = 50;

export interface QueryHistoryStatementEntry {
  readonly statementIndex: number;
  readonly statementType: string;
  readonly rowCount: number;
  readonly pageCount: number;
  readonly executionTimeMs?: number;
  readonly queryId?: string;
}

export interface QueryHistoryEntry {
  readonly id: string;
  readonly connectionId: string;
  readonly connectionName: string;
  readonly documentUri: string;
  readonly selectionUsed: boolean;
  readonly statementCount: number;
  readonly statementTypes: readonly string[];
  readonly sourceLength: number;
  readonly outcome: 'success' | 'cancelled' | 'failed';
  readonly startedAt: string;
  readonly completedAt: string;
  readonly totalRowCount: number;
  readonly totalExecutionTimeMs?: number;
  readonly errorMessage?: string;
  readonly statements: readonly QueryHistoryStatementEntry[];
}

export class QueryHistoryStore {
  constructor(
    private readonly state: Memento,
    private readonly limit = DEFAULT_HISTORY_LIMIT,
  ) {}

  async record(entry: QueryHistoryEntry): Promise<void> {
    const history = this.getAll();
    history.unshift(entry);
    await this.state.update(QUERY_HISTORY_KEY, history.slice(0, this.limit));
  }

  getAll(): QueryHistoryEntry[] {
    return this.state.get<QueryHistoryEntry[]>(QUERY_HISTORY_KEY, []);
  }
}
