import type { QueryParameterValueType } from './parameters';

export interface QueryParametersViewParameter {
  readonly name: string;
  readonly placeholder: string;
  readonly occurrenceCount: number;
  readonly valueType: QueryParameterValueType;
  readonly rawValue: string;
  readonly validationMessage?: string;
}

export type QueryParametersViewState =
  | {
      readonly kind: 'noEditor' | 'unsupportedEditor' | 'noParameters';
      readonly title: string;
      readonly description: string;
      readonly hint: string;
      readonly documentLabel?: string;
      readonly selectionUsed?: boolean;
    }
  | {
      readonly kind: 'parameters';
      readonly title: string;
      readonly description: string;
      readonly hint: string;
      readonly documentLabel: string;
      readonly selectionUsed: boolean;
      readonly hasValidationErrors: boolean;
      readonly parameters: readonly QueryParametersViewParameter[];
    };

export type QueryParametersOutboundMessage = {
  readonly type: 'state';
  readonly state: QueryParametersViewState;
};

export type QueryParametersInboundMessage =
  | { readonly type: 'ready' }
  | {
      readonly type: 'updateParameter';
      readonly name: string;
      readonly valueType?: QueryParameterValueType;
      readonly rawValue?: string;
    };
