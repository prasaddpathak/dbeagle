import type { ConnectionDriverId } from '../types/connections';

export type ConnectionFormMode = 'create' | 'edit' | 'duplicate';

export type ConnectionFormAction = 'test' | 'save' | 'saveAndConnect';

export type ConnectionFormPasswordMode = 'preserve' | 'set' | 'clear';
export type ConnectionFormDriverSelection = ConnectionDriverId | '';

export interface ConnectionFormDriverOption {
  readonly value: ConnectionDriverId;
  readonly label: string;
  readonly iconUri?: string;
  readonly disabled?: boolean;
}

export interface ConnectionFormValues {
  readonly name: string;
  readonly driver: ConnectionFormDriverSelection;
  readonly host: string;
  readonly port: string;
  readonly catalog: string;
  readonly schema: string;
  readonly user: string;
  readonly password: string;
  readonly passwordMode: ConnectionFormPasswordMode;
  readonly ssl: boolean;
  readonly verifyServerCertificate: boolean;
  readonly headers: string;
  readonly properties: string;
  readonly timeoutSeconds: string;
  readonly trustServerCertificate: boolean;
  readonly maxPoolSize: string;
}

export interface ConnectionFormActionLabelSet {
  readonly test: string;
  readonly save: string;
  readonly saveAndConnect: string;
}

export interface ConnectionFormFieldDescriptor {
  readonly label: string;
  readonly visible: boolean;
  readonly helpText?: string;
}

export interface ConnectionFormFieldPresentation {
  readonly catalog: ConnectionFormFieldDescriptor;
  readonly schema: ConnectionFormFieldDescriptor;
  readonly sslLabel: string;
  readonly verifyServerCertificate: ConnectionFormFieldDescriptor;
  readonly headers: ConnectionFormFieldDescriptor;
  readonly properties: ConnectionFormFieldDescriptor;
  readonly trustServerCertificate: ConnectionFormFieldDescriptor;
  readonly maxPoolSize: ConnectionFormFieldDescriptor;
}

export interface ConnectionFormInitializeMessage {
  readonly type: 'initialize';
  readonly mode: ConnectionFormMode;
  readonly title: string;
  readonly description: string;
  readonly driverLocked: boolean;
  readonly driverOptions: readonly ConnectionFormDriverOption[];
  readonly preferredAction: Extract<ConnectionFormAction, 'save' | 'saveAndConnect'>;
  readonly hasStoredPassword: boolean;
  readonly actionLabels: ConnectionFormActionLabelSet;
  readonly fields: ConnectionFormFieldPresentation;
  readonly form: ConnectionFormValues;
  readonly advancedInitiallyExpanded: boolean;
}

export interface ConnectionFormActionStateMessage {
  readonly type: 'actionState';
  readonly action: ConnectionFormAction;
  readonly status: 'running' | 'success' | 'error';
  readonly message: string;
}

export type ConnectionFormOutboundMessage =
  | ConnectionFormInitializeMessage
  | ConnectionFormActionStateMessage;

export interface ConnectionFormReadyMessage {
  readonly type: 'ready';
}

export interface ConnectionFormRunActionMessage {
  readonly type: 'runAction';
  readonly action: ConnectionFormAction;
  readonly form: ConnectionFormValues;
}

export type ConnectionFormInboundMessage = ConnectionFormReadyMessage | ConnectionFormRunActionMessage;
