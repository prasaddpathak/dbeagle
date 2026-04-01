import path from 'node:path';

import {
  commands,
  Disposable,
  ExtensionContext,
  TextDocument,
  TextEditor,
  Uri,
  WebviewView,
  WebviewViewProvider,
  window,
  workspace,
} from 'vscode';

import type { DBeagleConfiguration } from '../config';
import { VIEW_IDS } from '../constants';
import { isLikelySqlDocument } from '../commandHandlers/helpers';
import { getSqlParserBinding } from '../sql/sqlParser';
import type { SqlNamedParameter } from '../sql/types';
import type { QueryParametersInboundMessage, QueryParametersOutboundMessage, QueryParametersViewState } from './parameterProtocol';
import { buildParameterFieldState, createDefaultParameterValue, normalizeParameterValueState, resolveSqlInput, type QueryParameterFieldState, type QueryParameterValueState, type ResolvedSqlInput } from './parameters';
import { configureQueryParametersWebview, getQueryParametersWebviewHtml, isQueryParametersInboundMessage } from './parameterWebview';
import { getActiveSqlInput } from './text';
import type { ActiveSqlInput } from './types';

const QUERY_PARAMETER_STATE_KEY = 'dbeagle.queryParameters';
const DOCUMENT_REFRESH_DELAY_MS = 150;
const SELECTION_REFRESH_DELAY_MS = 100;
const PERSIST_DELAY_MS = 300;
const MAX_SCOPE_CACHE_ENTRIES = 80;
const DOCK_HINT = 'Move this view to the Secondary Sidebar if you want the parameter panel pinned on the right.';

type PersistedQueryParameterMap = Record<string, Record<string, QueryParameterValueState>>;

interface ActiveParameterScope {
  readonly editor: TextEditor;
  readonly input: ActiveSqlInput;
  readonly parameters: readonly SqlNamedParameter[];
  readonly cacheKey: string;
}

export type QueryParametersResolveResult =
  | {
      readonly kind: 'resolved';
      readonly fields: readonly QueryParameterFieldState[];
      readonly input: ResolvedSqlInput;
    }
  | {
      readonly kind: 'blocked';
      readonly message: string;
      readonly fields: readonly QueryParameterFieldState[];
      readonly input: ActiveSqlInput;
    }
  | {
      readonly kind: 'noSql';
      readonly message: string;
    };

export class QueryParametersManager extends Disposable implements WebviewViewProvider {
  private readonly persistedState: PersistedQueryParameterMap;
  private readonly untitledState = new Map<string, Record<string, QueryParameterValueState>>();
  private readonly scopeCache = new Map<string, readonly SqlNamedParameter[]>();

  private webviewView: WebviewView | undefined;
  private currentScope: ActiveParameterScope | undefined;
  private documentRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private selectionRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private persistPromise: Thenable<void> | undefined;

  constructor(
    private readonly context: ExtensionContext,
    private readonly getConfiguration: () => DBeagleConfiguration,
  ) {
    const subscriptions: Disposable[] = [];
    super(() => {
      if (this.documentRefreshTimer) {
        clearTimeout(this.documentRefreshTimer);
      }
      if (this.selectionRefreshTimer) {
        clearTimeout(this.selectionRefreshTimer);
      }
      if (this.persistTimer) {
        clearTimeout(this.persistTimer);
      }
      for (const subscription of subscriptions) {
        subscription.dispose();
      }
    });

    this.persistedState = this.loadPersistedState();

    subscriptions.push(
      workspace.onDidChangeTextDocument((event) => {
        const activeEditor = window.activeTextEditor;
        if (!activeEditor || activeEditor.document.uri.toString() !== event.document.uri.toString()) {
          return;
        }

        this.scheduleDocumentRefresh();
      }),
      window.onDidChangeTextEditorSelection((event) => {
        const activeEditor = window.activeTextEditor;
        if (!activeEditor || event.textEditor.document.uri.toString() !== activeEditor.document.uri.toString()) {
          return;
        }

        this.scheduleSelectionRefresh();
      }),
      window.onDidChangeActiveTextEditor(() => {
        this.refreshActiveScope();
      }),
      workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('dbeagle.query.executeOnSelection')) {
          this.refreshActiveScope();
        }
      }),
      workspace.onDidRenameFiles((event) => {
        void this.handleFilesRenamed(event.files);
      }),
      workspace.onDidDeleteFiles((event) => {
        void this.handleFilesDeleted(event.files);
      }),
    );

    this.refreshActiveScope();
  }

  resolveWebviewView(webviewView: WebviewView): void {
    this.webviewView = webviewView;
    configureQueryParametersWebview(this.context, webviewView.webview);
    webviewView.webview.html = getQueryParametersWebviewHtml(this.context, webviewView.webview);

    const messageDisposable = webviewView.webview.onDidReceiveMessage((message: unknown) => {
      void this.handleWebviewMessage(message);
    });
    webviewView.onDidDispose(() => {
      messageDisposable.dispose();
      if (this.webviewView === webviewView) {
        this.webviewView = undefined;
      }
    });

    this.publishStateSafely();
  }

  async focusView(): Promise<void> {
    await commands.executeCommand(`${VIEW_IDS.parameters}.focus`);
  }

  async clearVisibleParameters(editor = window.activeTextEditor): Promise<void> {
    if (!editor || !isLikelySqlDocument(editor.document)) {
      return;
    }

    const scope = this.getScopeForEditor(editor);
    if (!scope || scope.parameters.length === 0) {
      return;
    }

    const values = this.getMutableDocumentState(editor.document.uri);
    for (const parameter of scope.parameters) {
      delete values[parameter.name];
    }
    this.pruneDocumentState(editor.document.uri);
    if (editor.document.uri.scheme !== 'untitled') {
      await this.flushPersistedState();
    }
    this.refreshActiveScope();
  }

  async resolveExecutableInput(
    editor: TextEditor,
    configuration: DBeagleConfiguration,
  ): Promise<QueryParametersResolveResult> {
    if (editor.document.uri.scheme !== 'untitled') {
      await this.flushPersistedState();
    }

    const input = getActiveSqlInput(editor, configuration.executeOnSelection);
    if (!input) {
      return {
        kind: 'noSql',
        message: 'There is no SQL to run in the active editor.',
      };
    }

    const scope = this.getScopeForEditor(editor, input);
    if (editor.document.uri.toString() === window.activeTextEditor?.document.uri.toString()) {
      this.currentScope = scope;
    }
    if (!scope || scope.parameters.length === 0) {
      return {
        kind: 'resolved',
        fields: [],
        input: {
          sql: input.sql,
          templateSql: input.sql,
          selectionUsed: input.selectionUsed,
          baseOffset: input.baseOffset,
          hasParameters: false,
          parameterNames: [],
        },
      };
    }

    const fields = this.getParameterFields(scope);
    const resolution = resolveSqlInput(input, fields);
    if (!resolution.input) {
      await this.focusView();
      await this.publishState();
      return {
        kind: 'blocked',
        message: buildBlockedParametersMessage(fields),
        fields,
        input,
      };
    }

    return {
      kind: 'resolved',
      fields,
      input: resolution.input,
    };
  }

  private async handleWebviewMessage(rawMessage: unknown): Promise<void> {
    if (!isQueryParametersInboundMessage(rawMessage)) {
      return;
    }

    const message: QueryParametersInboundMessage = rawMessage;
    switch (message.type) {
      case 'ready':
        await this.publishState();
        break;
      case 'updateParameter':
        this.updateActiveParameter(message.name, message.valueType, message.rawValue);
        break;
    }
  }

  private updateActiveParameter(
    name: string,
    nextType: QueryParameterValueState['type'] | undefined,
    nextRawValue: string | undefined,
  ): void {
    const scope = this.currentScope;
    if (!scope || !scope.parameters.some((parameter) => parameter.name === name)) {
      return;
    }

    const values = this.getMutableDocumentState(scope.editor.document.uri);
    const current = values[name] ?? createDefaultParameterValue();
    let nextValue: QueryParameterValueState = current;

    if (nextType !== undefined) {
      nextValue = {
        type: nextType,
        rawValue: normalizeRawValueForType(nextType, current.rawValue),
      };
    }

    if (nextRawValue !== undefined) {
      nextValue = {
        ...nextValue,
        rawValue: nextValue.type === 'null' ? '' : nextRawValue,
      };
    }

    if (nextValue.type === 'null') {
      nextValue = {
        ...nextValue,
        rawValue: '',
      };
    }

    if (isDefaultParameterValue(nextValue)) {
      delete values[name];
    } else {
      values[name] = nextValue;
    }

    this.pruneDocumentState(scope.editor.document.uri);
    if (scope.editor.document.uri.scheme !== 'untitled') {
      this.schedulePersist();
    }
    this.publishStateSafely();
  }

  private scheduleDocumentRefresh(): void {
    if (this.documentRefreshTimer) {
      clearTimeout(this.documentRefreshTimer);
    }

    this.documentRefreshTimer = setTimeout(() => {
      this.documentRefreshTimer = undefined;
      this.refreshActiveScope();
    }, DOCUMENT_REFRESH_DELAY_MS);
  }

  private scheduleSelectionRefresh(): void {
    if (this.selectionRefreshTimer) {
      clearTimeout(this.selectionRefreshTimer);
    }

    this.selectionRefreshTimer = setTimeout(() => {
      this.selectionRefreshTimer = undefined;
      this.refreshActiveScope();
    }, SELECTION_REFRESH_DELAY_MS);
  }

  private refreshActiveScope(): void {
    const activeEditor = window.activeTextEditor;
    if (!activeEditor || !isLikelySqlDocument(activeEditor.document)) {
      this.currentScope = undefined;
      this.publishStateSafely();
      return;
    }

    this.currentScope = this.getScopeForEditor(activeEditor);
    this.publishStateSafely();
  }

  private getScopeForEditor(editor: TextEditor, input = getActiveSqlInput(editor, this.getConfiguration().executeOnSelection)): ActiveParameterScope | undefined {
    if (!input) {
      return undefined;
    }

    const documentUri = editor.document.uri.toString();
    const scopeKey = `${documentUri}:${editor.document.version}:${input.baseOffset}:${input.baseOffset + input.sql.length}`;
    const cached = this.scopeCache.get(scopeKey);
    const parameters = cached ?? getSqlParserBinding().extractNamedParameters(input.sql);

    if (!cached) {
      this.scopeCache.set(scopeKey, parameters);
      while (this.scopeCache.size > MAX_SCOPE_CACHE_ENTRIES) {
        const oldestKey = this.scopeCache.keys().next().value;
        if (!oldestKey) {
          break;
        }
        this.scopeCache.delete(oldestKey);
      }
    }

    return {
      editor,
      input,
      parameters,
      cacheKey: scopeKey,
    };
  }

  private getParameterFields(scope: ActiveParameterScope): readonly QueryParameterFieldState[] {
    return buildParameterFieldState(scope.parameters, this.getReadonlyDocumentState(scope.editor.document.uri));
  }

  private async publishState(): Promise<void> {
    if (!this.webviewView) {
      return;
    }

    const payload: QueryParametersOutboundMessage = {
      type: 'state',
      state: this.buildViewState(),
    };
    await this.webviewView.webview.postMessage(payload);
  }

  private publishStateSafely(): void {
    this.publishState().catch((error: unknown) => {
      console.error('DBeagle: Failed to publish query parameter state.', error);
    });
  }

  private buildViewState(): QueryParametersViewState {
    const activeEditor = window.activeTextEditor;
    if (!activeEditor) {
      return {
        kind: 'noEditor',
        title: 'No SQL editor',
        description: 'Open a SQL file to edit query parameters.',
        hint: DOCK_HINT,
      };
    }

    if (!isLikelySqlDocument(activeEditor.document)) {
      return {
        kind: 'unsupportedEditor',
        title: 'SQL editors only',
        description: 'Named `$parameter` placeholders are available in SQL, Trino, and PostgreSQL editors.',
        hint: DOCK_HINT,
        documentLabel: getDocumentLabel(activeEditor.document),
      };
    }

    const scope = this.currentScope ?? this.getScopeForEditor(activeEditor);
    if (!scope || scope.parameters.length === 0) {
      return {
        kind: 'noParameters',
        title: 'No parameters',
        description:
          scope?.input.selectionUsed
            ? 'Add named `$parameter` placeholders to the current selection.'
            : 'Add named `$parameter` placeholders to the current query.',
        hint: DOCK_HINT,
        documentLabel: getDocumentLabel(activeEditor.document),
        selectionUsed: scope?.input.selectionUsed ?? false,
      };
    }

    const fields = this.getParameterFields(scope);
    return {
      kind: 'parameters',
      title: 'Parameters',
      description:
        scope.input.selectionUsed
          ? 'Selection scope'
          : 'File scope',
      hint: '',
      documentLabel: getDocumentLabel(activeEditor.document),
      selectionUsed: scope.input.selectionUsed,
      hasValidationErrors: fields.some((field) => field.validationMessage !== undefined),
      parameters: fields.map((field) => ({
        name: field.parameter.name,
        placeholder: field.parameter.placeholder,
        occurrenceCount: field.parameter.occurrences.length,
        valueType: field.value.type,
        rawValue: field.value.rawValue,
        validationMessage: field.validationMessage,
      })),
    };
  }

  private getReadonlyDocumentState(uri: Uri): Readonly<Record<string, QueryParameterValueState>> {
    const key = uri.toString();
    if (uri.scheme === 'untitled') {
      return this.untitledState.get(key) ?? {};
    }

    return this.persistedState[key] ?? {};
  }

  private getMutableDocumentState(uri: Uri): Record<string, QueryParameterValueState> {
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

  private pruneDocumentState(uri: Uri): void {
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

  private schedulePersist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
    }

    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.persistPromise = this.context.globalState.update(QUERY_PARAMETER_STATE_KEY, clonePersistedState(this.persistedState));
      void this.persistPromise;
    }, PERSIST_DELAY_MS);
  }

  private async flushPersistedState(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }

    this.persistPromise = this.context.globalState.update(QUERY_PARAMETER_STATE_KEY, clonePersistedState(this.persistedState));
    await this.persistPromise;
    this.persistPromise = undefined;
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

  private async handleFilesRenamed(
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

    this.refreshActiveScope();
  }

  private async handleFilesDeleted(files: readonly Uri[]): Promise<void> {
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

}

function getDocumentLabel(document: TextDocument): string {
  return path.basename(document.uri.fsPath || document.fileName || document.uri.path || 'Query.sql');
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

function normalizeRawValueForType(
  type: QueryParameterValueState['type'],
  rawValue: string,
): string {
  switch (type) {
    case 'null':
      return '';
    case 'boolean':
      return rawValue === 'TRUE' || rawValue === 'FALSE' ? rawValue : '';
    default:
      return rawValue;
  }
}

function isDefaultParameterValue(value: QueryParameterValueState): boolean {
  return value.type === 'string' && value.rawValue.length === 0;
}

function buildBlockedParametersMessage(fields: readonly QueryParameterFieldState[]): string {
  const invalidParameters = fields
    .filter((field) => field.validationMessage !== undefined)
    .map((field) => field.parameter.placeholder);

  if (invalidParameters.length === 0) {
    return 'Fill in the required query parameters before running this SQL.';
  }

  return `Fill in the required query parameters before running this SQL: ${invalidParameters.join(', ')}.`;
}
