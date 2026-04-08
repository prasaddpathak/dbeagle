import {
  commands,
  Disposable,
  ExtensionContext,
  TextEditor,
  WebviewView,
  WebviewViewProvider,
  window,
  workspace,
} from 'vscode';

import type { DBeagleConfiguration } from '../config';
import { VIEW_IDS } from '../constants';
import { isLikelySqlDocument } from '../commandHandlers/helpers';
import type { QueryParametersInboundMessage, QueryParametersOutboundMessage } from './parameterProtocol';
import { createDefaultParameterValue, resolveSqlInput, type QueryParameterFieldState, type QueryParameterValueState, type ResolvedSqlInput } from './parameters';
import { configureQueryParametersWebview, getQueryParametersWebviewHtml, isQueryParametersInboundMessage } from './parameterWebview';
import { getActiveSqlInput } from './text';
import type { ActiveSqlInput } from './types';
import {
  QueryParameterScopeResolver,
  buildBlockedParametersMessage,
  isDefaultParameterValue,
  normalizeRawValueForType,
  type ActiveParameterScope,
} from './queryParameterScope';
import { QueryParameterStateStore } from './queryParameterStateStore';
import { buildQueryParametersViewState } from './queryParameterViewState';

const DOCUMENT_REFRESH_DELAY_MS = 150;
const SELECTION_REFRESH_DELAY_MS = 100;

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
  private readonly stateStore: QueryParameterStateStore;
  private readonly scopeResolver = new QueryParameterScopeResolver();

  private webviewView: WebviewView | undefined;
  private currentScope: ActiveParameterScope | undefined;
  private documentRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private selectionRefreshTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly context: ExtensionContext,
    private readonly getConfiguration: () => DBeagleConfiguration,
  ) {
    const stateStore = new QueryParameterStateStore(context);
    const subscriptions: Disposable[] = [];
    super(() => {
      if (this.documentRefreshTimer) {
        clearTimeout(this.documentRefreshTimer);
      }
      if (this.selectionRefreshTimer) {
        clearTimeout(this.selectionRefreshTimer);
      }
      stateStore.dispose();
      for (const subscription of subscriptions) {
        subscription.dispose();
      }
    });

    this.stateStore = stateStore;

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
        void this.stateStore.handleFilesRenamed(event.files).then(() => {
          this.refreshActiveScope();
        });
      }),
      workspace.onDidDeleteFiles((event) => {
        void this.stateStore.handleFilesDeleted(event.files);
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

    const values = this.stateStore.getMutableDocumentState(editor.document.uri);
    for (const parameter of scope.parameters) {
      delete values[parameter.name];
    }
    this.stateStore.pruneDocumentState(editor.document.uri);
    if (editor.document.uri.scheme !== 'untitled') {
      await this.stateStore.flushPersistedState();
    }
    this.refreshActiveScope();
  }

  async resolveExecutableInput(
    editor: TextEditor,
    configuration: DBeagleConfiguration,
  ): Promise<QueryParametersResolveResult> {
    if (editor.document.uri.scheme !== 'untitled') {
      await this.stateStore.flushPersistedState();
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

    const values = this.stateStore.getMutableDocumentState(scope.editor.document.uri);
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

    this.stateStore.pruneDocumentState(scope.editor.document.uri);
    if (scope.editor.document.uri.scheme !== 'untitled') {
      this.stateStore.schedulePersist();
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
    return this.scopeResolver.getScopeForEditor(editor, this.getConfiguration().executeOnSelection, input);
  }

  private getParameterFields(scope: ActiveParameterScope): readonly QueryParameterFieldState[] {
    return this.scopeResolver.getParameterFields(
      scope,
      this.stateStore.getReadonlyDocumentState(scope.editor.document.uri),
    );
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
 
  private buildViewState() {
    return buildQueryParametersViewState({
      activeEditor: window.activeTextEditor,
      currentScope: this.currentScope,
      getScopeForEditor: (editor) => this.getScopeForEditor(editor),
      getParameterFields: (scope) => this.getParameterFields(scope),
    });
  }
}
