import { DEFAULT_MSSQL_MAX_POOL_SIZE, DEFAULT_MYSQL_MAX_POOL_SIZE } from '../../src/types/connections';
import type {
  ConnectionFormAction,
  ConnectionFormActionLabelSet,
  ConnectionFormDriverOption,
  ConnectionFormFieldPresentation,
  ConnectionFormValues,
} from '../../src/connectionForm/protocol';

export interface BannerState {
  readonly status: 'success' | 'error' | 'running';
  readonly message: string;
  readonly action: ConnectionFormAction;
}

export interface AppState {
  readonly initialized: boolean;
  readonly title: string;
  readonly description: string;
  readonly driverLocked: boolean;
  readonly driverOptions: readonly ConnectionFormDriverOption[];
  readonly fields: ConnectionFormFieldPresentation;
  readonly preferredAction: 'save' | 'saveAndConnect';
  readonly hasStoredPassword: boolean;
  readonly form: ConnectionFormValues;
  readonly advancedExpanded: boolean;
  readonly busyAction?: ConnectionFormAction;
  readonly banner?: BannerState;
  readonly labels: ConnectionFormActionLabelSet;
  readonly showValidation: boolean;
}

export type FieldErrors = Partial<Record<keyof ConnectionFormValues, string>>;

export const fieldErrorKeys = [
  'driver',
  'name',
  'host',
  'port',
  'timeoutSeconds',
  'maxPoolSize',
  'headers',
  'properties',
] as const;

export type FieldErrorKey = (typeof fieldErrorKeys)[number];

export const defaultState: AppState = {
  initialized: false,
  title: 'Connection',
  description: 'Loading connection form...',
  driverLocked: true,
  driverOptions: [],
  fields: {
    catalog: {
      label: 'Catalog',
      visible: false,
    },
    schema: {
      label: 'Schema',
      visible: false,
    },
    sslLabel: 'Use SSL / TLS',
    verifyServerCertificate: {
      label: 'Verify server certificate',
      visible: false,
    },
    headers: {
      label: 'Headers',
      visible: false,
      helpText: 'One entry per line in key=value format.',
    },
    properties: {
      label: 'Session properties',
      visible: false,
      helpText: 'One entry per line in key=value format.',
    },
    trustServerCertificate: {
      label: 'Trust server certificate',
      visible: false,
      helpText:
        'Only enable this when you trust the SQL Server TLS certificate chain but cannot validate it with a local CA bundle.',
    },
    maxPoolSize: {
      label: 'Max pooled connections',
      visible: false,
      helpText: `Leave blank to use the driver default (${DEFAULT_MYSQL_MAX_POOL_SIZE} for MySQL, ${DEFAULT_MSSQL_MAX_POOL_SIZE} for SQL Server).`,
    },
  },
  preferredAction: 'save',
  hasStoredPassword: false,
  form: {
    name: '',
    driver: '',
    host: '',
    port: '',
    catalog: '',
    schema: '',
    user: '',
    password: '',
    passwordMode: 'clear',
    ssl: false,
    verifyServerCertificate: true,
    headers: '',
    properties: '',
    timeoutSeconds: '',
    trustServerCertificate: false,
    maxPoolSize: '',
  },
  advancedExpanded: false,
  labels: {
    test: 'Test Connection',
    save: 'Save Connection',
    saveAndConnect: 'Save and Connect',
  },
  showValidation: false,
};
