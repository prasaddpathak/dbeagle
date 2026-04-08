import type { TextEditor } from 'vscode';

import { isLikelySqlDocument } from '../commandHandlers/helpers';
import type { QueryParametersViewState } from './parameterProtocol';
import type { QueryParameterFieldState } from './parameters';
import {
  getQueryParameterDocumentLabel,
  type ActiveParameterScope,
} from './queryParameterScope';

export const QUERY_PARAMETER_DOCK_HINT =
  'Move this view to the Secondary Sidebar if you want the parameter panel pinned on the right.';

export function buildQueryParametersViewState(options: {
  readonly activeEditor: TextEditor | undefined;
  readonly currentScope: ActiveParameterScope | undefined;
  readonly getScopeForEditor: (editor: TextEditor) => ActiveParameterScope | undefined;
  readonly getParameterFields: (scope: ActiveParameterScope) => readonly QueryParameterFieldState[];
}): QueryParametersViewState {
  const { activeEditor } = options;

  if (!activeEditor) {
    return {
      kind: 'noEditor',
      title: 'No SQL editor',
      description: 'Open a SQL file to edit query parameters.',
      hint: QUERY_PARAMETER_DOCK_HINT,
    };
  }

  if (!isLikelySqlDocument(activeEditor.document)) {
    return {
      kind: 'unsupportedEditor',
      title: 'SQL editors only',
      description: 'Named `$parameter` placeholders are available in SQL, Trino, and PostgreSQL editors.',
      hint: QUERY_PARAMETER_DOCK_HINT,
      documentLabel: getQueryParameterDocumentLabel(activeEditor.document),
    };
  }

  const scope = options.currentScope ?? options.getScopeForEditor(activeEditor);
  if (!scope || scope.parameters.length === 0) {
    return {
      kind: 'noParameters',
      title: 'No parameters',
      description:
        scope?.input.selectionUsed
          ? 'Add named `$parameter` placeholders to the current selection.'
          : 'Add named `$parameter` placeholders to the current query.',
      hint: QUERY_PARAMETER_DOCK_HINT,
      documentLabel: getQueryParameterDocumentLabel(activeEditor.document),
      selectionUsed: scope?.input.selectionUsed ?? false,
    };
  }

  const fields = options.getParameterFields(scope);
  return {
    kind: 'parameters',
    title: 'Parameters',
    description: scope.input.selectionUsed ? 'Selection scope' : 'File scope',
    hint: '',
    documentLabel: getQueryParameterDocumentLabel(activeEditor.document),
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
