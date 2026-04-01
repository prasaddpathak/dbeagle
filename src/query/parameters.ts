import type { SqlNamedParameter } from '../sql/types';
import type { ActiveSqlInput } from './types';

export const QUERY_PARAMETER_TYPES = ['string', 'number', 'boolean', 'null', 'rawSql'] as const;

export type QueryParameterValueType = (typeof QUERY_PARAMETER_TYPES)[number];

export interface QueryParameterValueState {
  readonly type: QueryParameterValueType;
  readonly rawValue: string;
}

export interface QueryParameterFieldState {
  readonly parameter: SqlNamedParameter;
  readonly value: QueryParameterValueState;
  readonly validationMessage?: string;
}

export interface ResolvedSqlInput extends ActiveSqlInput {
  readonly templateSql: string;
  readonly hasParameters: boolean;
  readonly parameterNames: readonly string[];
}

export interface QueryParameterValidationIssue {
  readonly name: string;
  readonly message: string;
}

export interface QueryParameterResolutionResult {
  readonly resolvedSql?: string;
  readonly validationIssues: readonly QueryParameterValidationIssue[];
}

const NUMBER_LITERAL_PATTERN = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/u;

export function createDefaultParameterValue(): QueryParameterValueState {
  return {
    type: 'string',
    rawValue: '',
  };
}

export function isQueryParameterValueType(value: unknown): value is QueryParameterValueType {
  return typeof value === 'string' && QUERY_PARAMETER_TYPES.includes(value as QueryParameterValueType);
}

export function normalizeParameterValueState(value: unknown): QueryParameterValueState {
  if (!value || typeof value !== 'object') {
    return createDefaultParameterValue();
  }

  const candidate = value as { readonly type?: unknown; readonly rawValue?: unknown };
  if (candidate.type === 'null') {
    return {
      type: 'rawSql',
      rawValue: 'NULL',
    };
  }

  return {
    type: isQueryParameterValueType(candidate.type) ? candidate.type : 'string',
    rawValue: typeof candidate.rawValue === 'string' ? candidate.rawValue : '',
  };
}

export function validateParameterValue(value: QueryParameterValueState): string | undefined {
  switch (value.type) {
    case 'string':
      return value.rawValue.length > 0 ? undefined : 'Enter a value.';
    case 'number':
      if (value.rawValue.trim().length === 0) {
        return 'Enter a numeric literal.';
      }
      return NUMBER_LITERAL_PATTERN.test(value.rawValue.trim()) ? undefined : 'Enter a valid numeric literal.';
    case 'boolean':
      return value.rawValue === 'TRUE' || value.rawValue === 'FALSE' ? undefined : 'Choose TRUE or FALSE.';
    case 'null':
      return undefined;
    case 'rawSql':
      return value.rawValue.trim().length > 0 ? undefined : 'Enter SQL to inject.';
    default:
      return 'Choose a supported parameter type.';
  }
}

export function buildParameterFieldState(
  parameters: readonly SqlNamedParameter[],
  storedValues: Readonly<Record<string, QueryParameterValueState>>,
): readonly QueryParameterFieldState[] {
  return parameters.map((parameter) => {
    const value = storedValues[parameter.name] ?? createDefaultParameterValue();
    return {
      parameter,
      value,
      validationMessage: validateParameterValue(value),
    };
  });
}

export function resolveSqlParameters(
  sql: string,
  fields: readonly QueryParameterFieldState[],
): QueryParameterResolutionResult {
  const validationIssues = fields
    .filter((field) => field.validationMessage !== undefined)
    .map((field) => ({
      name: field.parameter.name,
      message: field.validationMessage as string,
    }));
  if (validationIssues.length > 0) {
    return {
      validationIssues,
    };
  }

  const replacements = fields
    .flatMap((field) =>
      field.parameter.occurrences
        .map((occurrence) => {
          const start = getOccurrenceBoundary(occurrence, 'start');
          const end = getOccurrenceBoundary(occurrence, 'end');
          if (start === undefined || end === undefined) {
            return undefined;
          }

          return {
            start,
            end,
            replacement: formatParameterValue(field.value),
          };
        })
        .filter(
          (
            replacement,
          ): replacement is {
            readonly start: number;
            readonly end: number;
            readonly replacement: string;
          } => replacement !== undefined,
        ),
    )
    .sort((left, right) => left.start - right.start);

  let cursor = 0;
  let resolvedSql = '';

  for (const replacement of replacements) {
    resolvedSql += sql.slice(cursor, replacement.start);
    resolvedSql += replacement.replacement;
    cursor = replacement.end;
  }

  resolvedSql += sql.slice(cursor);

  return {
    resolvedSql,
    validationIssues: [],
  };
}

export function resolveSqlInput(
  input: ActiveSqlInput,
  fields: readonly QueryParameterFieldState[],
): QueryParameterResolutionResult & { readonly input?: ResolvedSqlInput } {
  if (fields.length === 0) {
    return {
      validationIssues: [],
      resolvedSql: input.sql,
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

  const result = resolveSqlParameters(input.sql, fields);
  if (result.validationIssues.length > 0 || result.resolvedSql === undefined) {
    return result;
  }

  return {
    ...result,
    input: {
      sql: result.resolvedSql,
      templateSql: input.sql,
      selectionUsed: input.selectionUsed,
      baseOffset: input.baseOffset,
      hasParameters: true,
      parameterNames: fields.map((field) => field.parameter.name),
    },
  };
}

export function formatParameterValue(value: QueryParameterValueState): string {
  switch (value.type) {
    case 'string':
      return `'${value.rawValue.replaceAll('\'', '\'\'')}'`;
    case 'number':
      return value.rawValue.trim();
    case 'boolean':
      return value.rawValue;
    case 'null':
      return 'NULL';
    case 'rawSql':
      return value.rawValue;
    default:
      return value.rawValue;
  }
}

function getOccurrenceBoundary(
  occurrence: { readonly start?: number; readonly end?: number; readonly startOffset?: number; readonly endOffset?: number },
  edge: 'start' | 'end',
): number | undefined {
  if (edge === 'start') {
    return typeof occurrence.start === 'number'
      ? occurrence.start
      : typeof occurrence.startOffset === 'number'
        ? occurrence.startOffset
        : undefined;
  }

  return typeof occurrence.end === 'number'
    ? occurrence.end
    : typeof occurrence.endOffset === 'number'
      ? occurrence.endOffset
      : undefined;
}
