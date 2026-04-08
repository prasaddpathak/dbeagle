import {
  Disposable,
  ExtensionContext,
  TextEditor,
  TextEditorDecorationType,
  Uri,
  window,
} from 'vscode';

import { getSupportedSqlLanguageIds } from '../drivers/descriptors';
import type { QueryExecutionManager } from '../query/executionManager';
import type { QueryExecutionAnnotation } from '../query/types';

function isSupportedSqlEditor(editor: TextEditor): boolean {
  return getSupportedSqlLanguageIds().includes(editor.document.languageId);
}

function toDecorationEntries(annotations: readonly QueryExecutionAnnotation[]) {
  return annotations.map((annotation) => ({
    range: annotation.range,
    hoverMessage: annotation.tooltip,
  }));
}

export class QueryAnnotationGutterDecorator extends Disposable {
  private readonly successDecoration: TextEditorDecorationType;
  private readonly failureDecoration: TextEditorDecorationType;
  private readonly cancelledDecoration: TextEditorDecorationType;

  constructor(
    context: ExtensionContext,
    private readonly queryExecutionManager: QueryExecutionManager,
  ) {
    const successDecoration = window.createTextEditorDecorationType({
      gutterIconPath: Uri.joinPath(context.extensionUri, 'resources', 'icons', 'query-status-success.svg'),
      gutterIconSize: 'contain',
    });
    const failureDecoration = window.createTextEditorDecorationType({
      gutterIconPath: Uri.joinPath(context.extensionUri, 'resources', 'icons', 'query-status-failed.svg'),
      gutterIconSize: 'contain',
    });
    const cancelledDecoration = window.createTextEditorDecorationType({
      gutterIconPath: Uri.joinPath(context.extensionUri, 'resources', 'icons', 'query-status-cancelled.svg'),
      gutterIconSize: 'contain',
    });

    const refreshVisibleEditors = () => {
      this.refresh(window.visibleTextEditors);
    };

    const annotationDisposable = queryExecutionManager.onDidChangeAnnotations(() => {
      refreshVisibleEditors();
    });
    const visibleEditorsDisposable = window.onDidChangeVisibleTextEditors((editors) => {
      this.refresh(editors);
    });

    super(() => {
      annotationDisposable.dispose();
      visibleEditorsDisposable.dispose();
      this.clear(window.visibleTextEditors);
      successDecoration.dispose();
      failureDecoration.dispose();
      cancelledDecoration.dispose();
    });

    this.successDecoration = successDecoration;
    this.failureDecoration = failureDecoration;
    this.cancelledDecoration = cancelledDecoration;

    refreshVisibleEditors();
  }

  private refresh(editors: readonly TextEditor[]): void {
    for (const editor of editors) {
      if (!isSupportedSqlEditor(editor)) {
        this.clear([editor]);
        continue;
      }

      const annotations = this.queryExecutionManager.getExecutionAnnotations(editor.document);
      editor.setDecorations(
        this.successDecoration,
        toDecorationEntries(annotations.filter((annotation) => annotation.kind === 'success')),
      );
      editor.setDecorations(
        this.failureDecoration,
        toDecorationEntries(annotations.filter((annotation) => annotation.kind === 'failed')),
      );
      editor.setDecorations(
        this.cancelledDecoration,
        toDecorationEntries(annotations.filter((annotation) => annotation.kind === 'cancelled')),
      );
    }
  }

  private clear(editors: readonly TextEditor[]): void {
    for (const editor of editors) {
      editor.setDecorations(this.successDecoration, []);
      editor.setDecorations(this.failureDecoration, []);
      editor.setDecorations(this.cancelledDecoration, []);
    }
  }
}
