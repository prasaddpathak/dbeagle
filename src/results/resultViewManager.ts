import { randomUUID } from 'node:crypto';

import {
  Disposable,
  ExtensionContext,
  TextDocument,
  Uri,
  ViewColumn,
  WebviewPanel,
  WebviewView,
  WebviewViewProvider,
  window,
  workspace,
} from 'vscode';

import type { DBeagleConfiguration } from '../config';
import type { NativeBinding } from '../native/nativeBinding';
import {
  getDocumentLabel,
  QueryResultSession,
} from './session';
import type {
  ResultSessionDescriptor,
  ResultSessionHandle,
  ResultWebviewTarget,
} from './types';
import { handleResultViewMessage } from './resultViewMessageHandler';
import {
  configureResultWebview,
  getResultWebviewHtml,
  isResultWebviewInboundMessage,
} from './webview';

export class ResultViewManager implements WebviewViewProvider {
  private readonly disposables: Disposable[] = [];
  private readonly documentSessions = new Map<string, string>();
  private readonly sessions = new Map<string, QueryResultSession>();
  private readonly detachedPanels = new Map<string, WebviewPanel>();
  private mainView: WebviewView | undefined;

  constructor(
    private readonly context: ExtensionContext,
    private readonly nativeBinding: NativeBinding,
    private readonly getConfiguration: () => DBeagleConfiguration,
  ) {
    this.disposables.push(
      window.onDidChangeActiveTextEditor(() => {
        this.publishMainView();
      }),
      workspace.onDidCloseTextDocument((document) => {
        this.handleClosedDocument(document);
      }),
    );
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }

    for (const session of this.sessions.values()) {
      session.dispose();
    }

    for (const panel of this.detachedPanels.values()) {
      panel.dispose();
    }
  }

  resolveWebviewView(webviewView: WebviewView): void {
    this.mainView = webviewView;
    configureResultWebview(this.context, webviewView.webview);
    webviewView.webview.html = getResultWebviewHtml(this.context, webviewView.webview, true);

    const messageDisposable = webviewView.webview.onDidReceiveMessage((message: unknown) => {
      void this.handleMessage({ kind: 'main', webview: webviewView.webview }, message);
    });
    const disposeDisposable = webviewView.onDidDispose(() => {
      messageDisposable.dispose();
      if (this.mainView === webviewView) {
        this.mainView = undefined;
      }
    });

    this.disposables.push(messageDisposable, disposeDisposable);
    this.publishMainView();
  }

  createSession(descriptor: ResultSessionDescriptor): ResultSessionHandle {
    const documentKey = descriptor.editor.document.uri.toString();
    const existingSessionId = this.documentSessions.get(documentKey);
    if (existingSessionId) {
      const existingSession = this.sessions.get(existingSessionId);
      if (existingSession?.canBeDiscarded()) {
        this.disposeSession(existingSessionId);
      }
    }

    const session = new QueryResultSession(
      randomUUID(),
      descriptor,
      () => {
        this.publishSession(session.id);
      },
      this.nativeBinding,
      this.getConfiguration(),
    );

    this.sessions.set(session.id, session);
    this.documentSessions.set(documentKey, session.id);
    this.publishMainView();

    return {
      appendPage: (page) => {
        session.appendPage(page);
      },
      complete: (result) => {
        session.complete(result);
      },
      fail: (message) => {
        session.fail(message);
      },
      cancel: (message) => {
        session.cancel(message);
      },
    };
  }

  async detachActiveSession(configuration: DBeagleConfiguration): Promise<void> {
    const session = this.getActiveSession();
    if (!session) {
      await window.showInformationMessage('Run a query first to detach a DBeagle result view.');
      return;
    }

    this.openDetachedPanel(session, configuration);
  }

  private getActiveSession(): QueryResultSession | undefined {
    const editor = window.activeTextEditor;
    if (!editor) {
      return undefined;
    }

    const sessionId = this.documentSessions.get(editor.document.uri.toString());
    return sessionId ? this.sessions.get(sessionId) : undefined;
  }

  private handleClosedDocument(document: TextDocument): void {
    const documentKey = document.uri.toString();
    const sessionId = this.documentSessions.get(documentKey);
    if (!sessionId) {
      return;
    }

    this.documentSessions.delete(documentKey);
    const session = this.sessions.get(sessionId);
    if (session?.canBeDiscarded()) {
      this.disposeSession(sessionId);
    }
  }

  private disposeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    for (const [documentKey, mappedSessionId] of this.documentSessions.entries()) {
      if (mappedSessionId === sessionId) {
        this.documentSessions.delete(documentKey);
      }
    }

    this.sessions.delete(sessionId);
    session.dispose();
  }

  private async handleMessage(target: ResultWebviewTarget, rawMessage: unknown): Promise<void> {
    if (!isResultWebviewInboundMessage(rawMessage)) {
      return;
    }

    const session = target.kind === 'panel' && target.sessionId
      ? this.sessions.get(target.sessionId)
      : this.getActiveSession();

    if (rawMessage.type === 'ready') {
      this.publishTarget(target);
      return;
    }

    if (!session) {
      return;
    }

    await handleResultViewMessage({
      session,
      message: rawMessage,
      detachActiveSession: async () => {
        await this.detachActiveSession(this.getConfiguration());
      },
    });
  }

  private publishSession(sessionId: string): void {
    const panel = this.detachedPanels.get(sessionId);
    if (panel) {
      this.publishTarget({
        kind: 'panel',
        webview: panel.webview,
        panel,
        sessionId,
      });
    }

    const activeSession = this.getActiveSession();
    if (activeSession?.id === sessionId) {
      this.publishMainView();
    }
  }

  private publishMainView(): void {
    if (!this.mainView) {
      return;
    }

    this.publishTarget({ kind: 'main', webview: this.mainView.webview });
  }

  private publishTarget(target: ResultWebviewTarget): void {
    const session = target.kind === 'panel' && target.sessionId
      ? this.sessions.get(target.sessionId)
      : this.getActiveSession();

    void target.webview.postMessage({
      type: 'state',
      session: session?.toViewModel(),
      mainView: target.kind === 'main',
    });
  }

  private openDetachedPanel(session: QueryResultSession, configuration: DBeagleConfiguration): void {
    const existingPanel = this.detachedPanels.get(session.id);
    if (existingPanel) {
      existingPanel.reveal(configuration.resultGridDetachPosition === 'beside' ? ViewColumn.Beside : undefined);
      return;
    }

    const panel = window.createWebviewPanel(
      'dbeagle.results.panel',
      `DBeagle Results: ${getDocumentLabel(session.getEditor())}`,
      configuration.resultGridDetachPosition === 'beside' ? ViewColumn.Beside : ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [Uri.joinPath(this.context.extensionUri, 'dist', 'webview')],
      },
    );

    session.markDetached(true);
    panel.webview.html = getResultWebviewHtml(this.context, panel.webview, false);

    const messageDisposable = panel.webview.onDidReceiveMessage((message: unknown) => {
      void this.handleMessage({ kind: 'panel', webview: panel.webview, panel, sessionId: session.id }, message);
    });
    const disposeDisposable = panel.onDidDispose(() => {
      this.detachedPanels.delete(session.id);
      session.markDetached(false);
      messageDisposable.dispose();
      if (session.canBeDiscarded()) {
        const activeSession = this.getActiveSession();
        if (activeSession?.id !== session.id) {
          this.disposeSession(session.id);
        }
      }
    });

    this.detachedPanels.set(session.id, panel);
    this.disposables.push(disposeDisposable, messageDisposable);
    this.publishTarget({ kind: 'panel', webview: panel.webview, panel, sessionId: session.id });
  }
}
