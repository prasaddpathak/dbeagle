import {
  TextDocument,
  TextEditor,
} from 'vscode';

import { getSqlParserBinding } from '../sql/sqlParser';
import type { SqlNamedParameter } from '../sql/types';
import { buildParameterFieldState, type QueryParameterFieldState, type QueryParameterValueState } from './parameters';
import { getActiveSqlInput } from './text';
import type { ActiveSqlInput } from './types';

const MAX_SCOPE_CACHE_ENTRIES = 80;

export interface ActiveParameterScope {
  readonly editor: TextEditor;
  readonly input: ActiveSqlInput;
  readonly parameters: readonly SqlNamedParameter[];
  readonly cacheKey: string;
}

export class QueryParameterScopeResolver {
  private readonly scopeCache = new Map<string, readonly SqlNamedParameter[]>();

  getScopeForEditor(
    editor: TextEditor,
    executeOnSelection: boolean,
    input = getActiveSqlInput(editor, executeOnSelection),
  ): ActiveParameterScope | undefined {
    if (!input) {
      return undefined;
    }

    const documentUri = editor.document.uri.toString();
    const scopeKey = `${documentUri}:${editor.document.version}:${executeOnSelection ? 'selection' : 'document'}:${input.baseOffset}:${input.baseOffset + input.sql.length}`;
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

  getParameterFields(
    scope: ActiveParameterScope,
    storedValues: Readonly<Record<string, QueryParameterValueState>>,
  ): readonly QueryParameterFieldState[] {
    return buildParameterFieldState(scope.parameters, storedValues);
  }
}

export function getQueryParameterDocumentLabel(document: TextDocument): string {
  return document.uri.fsPath
    ? document.uri.fsPath.split(/[\\/]/u).pop() ?? 'Query.sql'
    : document.fileName || document.uri.path || 'Query.sql';
}

export function buildBlockedParametersMessage(fields: readonly QueryParameterFieldState[]): string {
  const invalidParameters = fields
    .filter((field) => field.validationMessage !== undefined)
    .map((field) => field.parameter.placeholder);

  if (invalidParameters.length === 0) {
    return 'Fill in the required query parameters before running this SQL.';
  }

  return `Fill in the required query parameters before running this SQL: ${invalidParameters.join(', ')}.`;
}

export function normalizeRawValueForType(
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

export function isDefaultParameterValue(value: QueryParameterValueState): boolean {
  return value.type === 'string' && value.rawValue.length === 0;
}
