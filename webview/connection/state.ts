import { DEFAULT_DRIVER_ID, getDriverDisplayName } from '../../src/drivers/descriptors';
import type {
  ConnectionFormAction,
  ConnectionFormActionLabelSet,
  ConnectionFormDriverOption,
  ConnectionFormFieldPresentation,
  ConnectionFormPasswordOption,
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
  readonly driverLabel: string;
  readonly driverLocked: boolean;
  readonly driverOptions: readonly ConnectionFormDriverOption[];
  readonly fields: ConnectionFormFieldPresentation;
  readonly preferredAction: 'save' | 'saveAndConnect';
  readonly passwordOptions: readonly ConnectionFormPasswordOption[];
  readonly form: ConnectionFormValues;
  readonly advancedExpanded: boolean;
  readonly busyAction?: ConnectionFormAction;
  readonly banner?: BannerState;
  readonly labels: ConnectionFormActionLabelSet;
  readonly showValidation: boolean;
}

export type FieldErrors = Partial<Record<keyof ConnectionFormValues, string>>;

export const fieldErrorKeys = [
  'name',
  'host',
  'port',
  'password',
  'timeoutSeconds',
  'headers',
  'properties',
] as const;

export type FieldErrorKey = (typeof fieldErrorKeys)[number];

export const defaultState: AppState = {
  initialized: false,
  title: 'Connection',
  description: 'Loading connection form...',
  driverLabel: getDriverDisplayName(DEFAULT_DRIVER_ID),
  driverLocked: true,
  driverOptions: [
    {
      value: DEFAULT_DRIVER_ID,
      label: getDriverDisplayName(DEFAULT_DRIVER_ID),
    },
  ],
  fields: {
    catalog: {
      label: 'Catalog',
      visible: true,
    },
    schema: {
      label: 'Schema',
      visible: true,
    },
    sslLabel: 'Use HTTPS / SSL',
    headers: {
      label: 'Headers',
      visible: true,
      helpText: 'One entry per line in key=value format.',
    },
    properties: {
      label: 'Session properties',
      visible: true,
      helpText: 'One entry per line in key=value format.',
    },
  },
  preferredAction: 'save',
  passwordOptions: [],
  form: {
    name: '',
    driver: DEFAULT_DRIVER_ID,
    host: '',
    port: '8080',
    catalog: '',
    schema: '',
    user: '',
    password: '',
    passwordMode: 'clear',
    ssl: true,
    headers: '',
    properties: '',
    timeoutSeconds: '',
  },
  advancedExpanded: false,
  labels: {
    test: 'Test Connection',
    save: 'Save Connection',
    saveAndConnect: 'Save and Connect',
  },
  showValidation: false,
};
