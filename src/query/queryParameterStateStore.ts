import {
  ExtensionContext,
  Uri,
} from 'vscode';

import { normalizeParameterValueState, type QueryParameterValueState } from './parameters';

const QUERY_PARAMETER_STATE_KEY = 'dbeagle.queryParameters';
const PERSIST_DELAY_MS = 300;

type PersistedQueryParameterMap = Record<string, Record<string, QueryParameterValueState>>;

export class QueryParameterStateStore {
  private readonly persistedState: PersistedQueryParameterMap;
  private readonly untitledState = new Map<string, Record<string, QueryParameterValueState>>();
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private persistPromise: Thenable<void> | undefined;

  constructor(private readonly context: ExtensionContext) {
    this.persistedState = this.loadPersistedState();
  }

  dispose(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
    }
  }

  getReadonlyDocumentState(uri: Uri): Readonly<Record<string, QueryParameterValueState>> {
    const key = uri.toString();
    if (uri.scheme === 'untitled') {
      return this.untitledState.get(key) ?? {};
    }

    return this.persistedState[key] ?? {};
  }

  getMutableDocumentState(uri: Uri): Record<string, QueryParameterValueState> {
    const key = uri.toString();
    if (uri.scheme === 'untitled') {
      let state = this.untitledState.get(key);
      if (!state) {
        state = {};
        this.untitledState.set(key, state);
      }
      return state;
    }

    if (!this.persistedState[key]) {
      this.persistedState[key] = {};
    }

    return this.persistedState[key];
  }

  pruneDocumentState(uri: Uri): void {
    const key = uri.toString();
    if (uri.scheme === 'untitled') {
      const state = this.untitledState.get(key);
      if (state && Object.keys(state).length === 0) {
        this.untitledState.delete(key);
      }
      return;
    }

    if (this.persistedState[key] && Object.keys(this.persistedState[key]).length === 0) {
      delete this.persistedState[key];
    }
  }

  schedulePersist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
    }

    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.persistPromise = this.context.globalState.update(QUERY_PARAMETER_STATE_KEY, clonePersistedState(this.persistedState));
      void this.persistPromise;
    }, PERSIST_DELAY_MS);
  }

  async flushPersistedState(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }

    this.persistPromise = this.context.globalState.update(QUERY_PARAMETER_STATE_KEY, clonePersistedState(this.persistedState));
    await this.persistPromise;
    this.persistPromise = undefined;
  }

  async handleFilesRenamed(
    files: readonly {
      readonly oldUri: Uri;
      readonly newUri: Uri;
    }[],
  ): Promise<void> {
    let changed = false;

    for (const file of files) {
      const oldKey = file.oldUri.toString();
      const newKey = file.newUri.toString();

      if (this.persistedState[oldKey]) {
        this.persistedState[newKey] = this.persistedState[oldKey];
        delete this.persistedState[oldKey];
        changed = true;
      }

      if (this.untitledState.has(oldKey)) {
        this.untitledState.set(newKey, this.untitledState.get(oldKey) as Record<string, QueryParameterValueState>);
        this.untitledState.delete(oldKey);
      }
    }

    if (changed) {
      await this.flushPersistedState();
    }
  }

  async handleFilesDeleted(files: readonly Uri[]): Promise<void> {
    let changed = false;

    for (const file of files) {
      const key = file.toString();
      if (this.persistedState[key]) {
        delete this.persistedState[key];
        changed = true;
      }
    }

    if (changed) {
      await this.flushPersistedState();
    }
  }

  private loadPersistedState(): PersistedQueryParameterMap {
    const stored = this.context.globalState.get<unknown>(QUERY_PARAMETER_STATE_KEY, {});
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      return {};
    }

    const persistedState: PersistedQueryParameterMap = {};
    for (const [documentUri, value] of Object.entries(stored as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        continue;
      }

      const normalized: Record<string, QueryParameterValueState> = {};
      for (const [parameterName, parameterValue] of Object.entries(value as Record<string, unknown>)) {
        normalized[parameterName] = normalizeParameterValueState(parameterValue);
      }

      if (Object.keys(normalized).length > 0) {
        persistedState[documentUri] = normalized;
      }
    }

    return persistedState;
  }
}

function clonePersistedState(state: PersistedQueryParameterMap): PersistedQueryParameterMap {
  return Object.fromEntries(
    Object.entries(state).map(([documentUri, values]) => [
      documentUri,
      Object.fromEntries(
        Object.entries(values).map(([name, value]) => [name, { ...value }]),
      ),
    ]),
  );
}
