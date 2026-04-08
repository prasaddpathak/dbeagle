import {
  CodeLens,
  CodeLensProvider,
  Command,
  Disposable,
  Event,
  EventEmitter,
  TextDocument,
} from 'vscode';

import { COMMANDS } from '../constants';
import { getSupportedSqlLanguageIds } from '../drivers/descriptors';
import type { QueryExecutionManager } from '../query/executionManager';

function isSupportedSqlDocument(document: TextDocument): boolean {
  return getSupportedSqlLanguageIds().includes(document.languageId);
}

export class QueryAnnotationCodeLensProvider extends Disposable implements CodeLensProvider {
  private readonly onDidChangeCodeLensesEmitter = new EventEmitter<void>();

  readonly onDidChangeCodeLenses: Event<void> = this.onDidChangeCodeLensesEmitter.event;

  constructor(private readonly queryExecutionManager: QueryExecutionManager) {
    const annotationDisposable = queryExecutionManager.onDidChangeAnnotations(() => {
      this.onDidChangeCodeLensesEmitter.fire();
    });

    super(() => {
      annotationDisposable.dispose();
      this.onDidChangeCodeLensesEmitter.dispose();
    });
  }

  provideCodeLenses(document: TextDocument): CodeLens[] {
    if (!isSupportedSqlDocument(document)) {
      return [];
    }

    return this.queryExecutionManager.getExecutionAnnotations(document).map((annotation) => {
      const command: Command = {
        title: annotation.title,
        tooltip: annotation.tooltip,
        command: COMMANDS.focusResults,
      };

      return new CodeLens(annotation.range, command);
    });
  }
}
