import type { ConnectionConfig } from '../drivers/interfaces';
import {
  getDefaultConnectionFormDriverId,
  getDriverDescriptor,
  getDriverDisplayName,
  supportsConnectionForm,
} from '../drivers/descriptors';
import type { ConnectionDraft, ConnectionPasswordUpdate, StoredConnectionConfig } from '../types/connections';
import type {
  ConnectionFormInitializeMessage,
  ConnectionFormMode,
  ConnectionFormPasswordMode,
  ConnectionFormPasswordOption,
  ConnectionFormValues,
} from './protocol';

export interface ConnectionFormLaunchOptionsShape {
  readonly mode: ConnectionFormMode;
  readonly title: string;
  readonly description: string;
  readonly sourceConnection?: StoredConnectionConfig;
  readonly passwordMode: ConnectionFormPasswordMode;
  readonly passwordOptions: readonly ConnectionFormPasswordOption[];
  readonly preferredAction: 'save' | 'saveAndConnect';
}

export interface ParsedConnectionForm {
  readonly draft: ConnectionDraft;
  readonly passwordUpdate: ConnectionPasswordUpdate;
  readonly resolvedPassword: string | undefined;
}

export function sanitizeOptionalString(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function formatRecordInput(value: Record<string, string> | undefined): string {
  if (!value) {
    return '';
  }

  return Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, recordValue]) => `${key}=${recordValue}`)
    .join('\n');
}

export function parseRecordInput(label: string, value: string): Record<string, string> | undefined {
  const lines = value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return undefined;
  }

  const record: Record<string, string> = {};
  for (const line of lines) {
    const separatorIndex = line.indexOf('=');
    if (separatorIndex <= 0) {
      throw new Error(`${label} entries must use key=value format.`);
    }

    const key = line.slice(0, separatorIndex).trim();
    const entryValue = line.slice(separatorIndex + 1).trim();
    if (key.length === 0) {
      throw new Error(`${label} entries must include a key before '='.`);
    }

    record[key] = entryValue;
  }

  return record;
}

export function parsePort(value: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new Error('Enter a numeric port.');
  }

  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Enter a port between 1 and 65535.');
  }

  return port;
}

export function parseTimeoutSeconds(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  if (!/^\d+$/u.test(trimmed)) {
    throw new Error('Timeout must be a whole number of seconds.');
  }

  return Number(trimmed);
}

export function toConnectionConfig(
  connectionId: string,
  draft: ConnectionDraft,
  password: string | undefined,
): ConnectionConfig {
  return {
    id: connectionId,
    ...draft,
    password,
  };
}

export function buildPasswordOptions(
  mode: ConnectionFormMode,
  hasSavedPassword: boolean,
): readonly ConnectionFormPasswordOption[] {
  if (hasSavedPassword) {
    if (mode === 'duplicate') {
      return [
        {
          value: 'preserve',
          label: 'Copy saved password',
          description: 'Reuse the source connection password without revealing it.',
        },
        {
          value: 'set',
          label: 'Use a new password',
          description: 'Store a different password for the duplicate connection.',
        },
        {
          value: 'clear',
          label: 'No password',
          description: 'Save the duplicate without a stored password.',
        },
      ];
    }

    return [
      {
        value: 'preserve',
        label: 'Keep saved password',
        description: 'Retain the existing SecretStorage password.',
      },
      {
        value: 'set',
        label: 'Replace saved password',
        description: 'Store a new password in SecretStorage.',
      },
      {
        value: 'clear',
        label: 'Remove saved password',
        description: 'Delete the stored password.',
      },
    ];
  }

  return [
    {
      value: 'clear',
      label: 'No password',
      description: 'Leave the password unset for this connection.',
    },
    {
      value: 'set',
      label: 'Store password',
      description: 'Save a password in SecretStorage.',
    },
  ];
}

export function buildInitialValues(
  connection: Partial<StoredConnectionConfig>,
  passwordMode: ConnectionFormPasswordMode,
): ConnectionFormValues {
  const driver =
    connection.driver && supportsConnectionForm(connection.driver)
      ? connection.driver
      : getDefaultConnectionFormDriverId();
  const descriptor = getDriverDescriptor(driver);
  const settings = connection.driver === 'trino' ? connection.settings : undefined;

  return {
    name: connection.name ?? '',
    driver,
    host: connection.driver === 'trino' ? settings?.host ?? '' : '',
    port:
      connection.driver === 'trino' && typeof settings?.port === 'number'
        ? String(settings.port)
        : String(descriptor.defaultPort),
    catalog: connection.driver === 'trino' ? settings?.catalog ?? '' : '',
    schema: connection.driver === 'trino' ? settings?.schema ?? '' : '',
    user: connection.driver === 'trino' ? settings?.user ?? '' : '',
    password: '',
    passwordMode,
    ssl: connection.driver === 'trino' ? settings?.ssl ?? descriptor.defaultSsl : descriptor.defaultSsl,
    headers: connection.driver === 'trino' ? formatRecordInput(settings?.headers) : '',
    properties: connection.driver === 'trino' ? formatRecordInput(settings?.properties) : '',
    timeoutSeconds:
      connection.driver === 'trino' && typeof settings?.timeoutSeconds === 'number'
        ? String(settings.timeoutSeconds)
        : '',
  };
}

export function buildInitializeMessage(
  options: ConnectionFormLaunchOptionsShape,
  form: ConnectionFormValues,
): ConnectionFormInitializeMessage {
  return {
    type: 'initialize',
    mode: options.mode,
    title: options.title,
    description: options.description,
    driverLabel: getDriverDisplayName(form.driver),
    driverLocked: true,
    preferredAction: options.preferredAction,
    passwordOptions: options.passwordOptions,
    actionLabels: {
      test: 'Test Connection',
      save: options.mode === 'edit' ? 'Save Changes' : options.mode === 'duplicate' ? 'Save Duplicate' : 'Save Connection',
      saveAndConnect: 'Save and Connect',
    },
    form,
    advancedInitiallyExpanded:
      form.headers.trim().length > 0 || form.properties.trim().length > 0 || form.timeoutSeconds.trim().length > 0,
  };
}

export function parseConnectionForm(
  form: ConnectionFormValues,
  existingPassword: string | undefined,
): ParsedConnectionForm {
  if (!supportsConnectionForm(form.driver)) {
    throw new Error(`${getDriverDisplayName(form.driver)} connections are not supported by the current form yet.`);
  }

  const name = form.name.trim();
  if (name.length === 0) {
    throw new Error('A connection name is required.');
  }

  const host = form.host.trim();
  if (host.length === 0) {
    throw new Error('A host is required.');
  }
  if (/^https?:\/\//i.test(host)) {
    throw new Error('Enter a host name without http:// or https://.');
  }

  const passwordMode = form.passwordMode;
  const typedPassword = form.password.trim();

  let passwordUpdate: ConnectionPasswordUpdate;
  let resolvedPassword: string | undefined;
  switch (passwordMode) {
    case 'preserve':
      passwordUpdate = { kind: 'preserve' };
      resolvedPassword = existingPassword;
      break;
    case 'set':
      if (typedPassword.length === 0) {
        throw new Error('Enter a password or choose a password option that does not store one.');
      }
      passwordUpdate = { kind: 'set', value: typedPassword };
      resolvedPassword = typedPassword;
      break;
    case 'clear':
      passwordUpdate = { kind: 'clear' };
      resolvedPassword = undefined;
      break;
    default:
      throw new Error('Choose how the password should be handled.');
  }

  return {
    draft: {
      name,
      driver: form.driver,
      settings: {
        host,
        port: parsePort(form.port),
        catalog: sanitizeOptionalString(form.catalog),
        schema: sanitizeOptionalString(form.schema),
        user: sanitizeOptionalString(form.user),
        ssl: form.ssl,
        headers: parseRecordInput('Header', form.headers),
        properties: parseRecordInput('Session property', form.properties),
        timeoutSeconds: parseTimeoutSeconds(form.timeoutSeconds),
      },
    },
    passwordUpdate,
    resolvedPassword,
  };
}
