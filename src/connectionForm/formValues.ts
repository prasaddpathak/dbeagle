import type { ConnectionConfig } from '../drivers/interfaces';
import {
  getDriverConnectionFormDescriptor,
  getDefaultConnectionFormDriverId,
  getDriverDescriptor,
  getDriverDisplayName,
  getSupportedConnectionFormDriverIds,
  supportsConnectionForm,
} from '../drivers/descriptors';
import type {
  ConnectionDraft,
  ConnectionPasswordUpdate,
  MssqlConnectionSettings,
  StoredConnectionConfig,
} from '../types/connections';
import {
  DEFAULT_MSSQL_MAX_POOL_SIZE,
  DEFAULT_MSSQL_TRUST_SERVER_CERTIFICATE,
  getConnectionCatalog,
  getConnectionSchema,
  getConnectionTimeoutSeconds,
} from '../types/connections';
import type {
  ConnectionFormDriverOption,
  ConnectionFormFieldPresentation,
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

function getLockedConnectionFormDriverOption(driver: ConnectionFormValues['driver']): ConnectionFormDriverOption {
  return {
    value: driver,
    label: getDriverDisplayName(driver),
  };
}

export function buildFieldPresentation(driver: ConnectionFormValues['driver']): ConnectionFormFieldPresentation {
  const descriptor = getDriverConnectionFormDescriptor(driver);
  const isMssql = driver === 'mssql';
  return {
    catalog: {
      label: descriptor.catalogLabel,
      visible: descriptor.showCatalog,
    },
    schema: {
      label: descriptor.schemaLabel,
      visible: descriptor.showSchema,
    },
    sslLabel: descriptor.sslLabel,
    headers: {
      label: descriptor.headersLabel,
      visible: descriptor.showHeaders,
      helpText: descriptor.headersHelpText,
    },
    properties: {
      label: descriptor.propertiesLabel,
      visible: descriptor.showProperties,
      helpText: descriptor.propertiesHelpText,
    },
    trustServerCertificate: {
      label: 'Trust server certificate',
      visible: isMssql,
      helpText:
        'Only enable this when you trust the SQL Server TLS certificate chain but cannot validate it with a local CA bundle.',
    },
    maxPoolSize: {
      label: 'Max pooled connections',
      visible: isMssql,
      helpText: `Leave blank to use the SQL Server default (${DEFAULT_MSSQL_MAX_POOL_SIZE}).`,
    },
  };
}

export function getConnectionFormDriverOptions(): readonly ConnectionFormDriverOption[] {
  return getSupportedConnectionFormDriverIds().map((driverId) => ({
    value: driverId,
    label: getDriverDisplayName(driverId),
  }));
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

export function parseMaxPoolSize(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  if (!/^\d+$/u.test(trimmed)) {
    throw new Error('Max pooled connections must be a whole number.');
  }

  const maxPoolSize = Number(trimmed);
  if (!Number.isInteger(maxPoolSize) || maxPoolSize < 1) {
    throw new Error('Max pooled connections must be at least 1.');
  }

  return maxPoolSize;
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
  const driver = connection.driver ?? getDefaultConnectionFormDriverId();
  const descriptor = getDriverDescriptor(driver);
  const settings = connection.settings;
  const trinoSettings = connection.driver === 'trino' ? connection.settings : undefined;
  const mssqlSettings =
    connection.driver === 'mssql' ? (connection.settings as MssqlConnectionSettings | undefined) : undefined;

  return {
    name: connection.name ?? '',
    driver,
    host: typeof settings?.host === 'string' ? settings.host : '',
    port:
      typeof settings?.port === 'number'
        ? String(settings.port)
        : String(descriptor.defaultPort),
    catalog: connection.driver ? getConnectionCatalog(connection as StoredConnectionConfig) ?? '' : '',
    schema: connection.driver ? getConnectionSchema(connection as StoredConnectionConfig) ?? '' : '',
    user: typeof settings?.user === 'string' ? settings.user : '',
    password: '',
    passwordMode,
    ssl: typeof settings?.ssl === 'boolean' ? settings.ssl : descriptor.defaultSsl,
    headers: formatRecordInput(trinoSettings?.headers),
    properties: formatRecordInput(trinoSettings?.properties),
    timeoutSeconds:
      connection.driver && typeof getConnectionTimeoutSeconds(connection as StoredConnectionConfig) === 'number'
        ? String(getConnectionTimeoutSeconds(connection as StoredConnectionConfig))
        : '',
    trustServerCertificate:
      typeof mssqlSettings?.trustServerCertificate === 'boolean'
        ? mssqlSettings.trustServerCertificate
        : DEFAULT_MSSQL_TRUST_SERVER_CERTIFICATE,
    maxPoolSize:
      typeof mssqlSettings?.maxPoolSize === 'number'
        ? String(mssqlSettings.maxPoolSize)
        : '',
  };
}

export function applyConnectionFormDriver(
  form: ConnectionFormValues,
  driver: ConnectionFormValues['driver'],
): ConnectionFormValues {
  const previousDescriptor = getDriverDescriptor(form.driver);
  const nextDescriptor = getDriverDescriptor(driver);
  const previousPort = String(previousDescriptor.defaultPort);
  const nextPort = String(nextDescriptor.defaultPort);

  return {
    ...form,
    driver,
    port:
      form.port.trim().length === 0 || form.port.trim() === previousPort
        ? nextPort
        : form.port,
    ssl: form.ssl === previousDescriptor.defaultSsl ? nextDescriptor.defaultSsl : form.ssl,
    catalog: nextDescriptor.connectionForm.showCatalog ? form.catalog : '',
    schema: nextDescriptor.connectionForm.showSchema ? form.schema : '',
    headers: nextDescriptor.connectionForm.showHeaders ? form.headers : '',
    properties: nextDescriptor.connectionForm.showProperties ? form.properties : '',
    trustServerCertificate:
      driver === 'mssql' && form.driver === 'mssql'
        ? form.trustServerCertificate
        : DEFAULT_MSSQL_TRUST_SERVER_CERTIFICATE,
    maxPoolSize: driver === 'mssql' && form.driver === 'mssql' ? form.maxPoolSize : '',
  };
}

export function buildInitializeMessage(
  options: ConnectionFormLaunchOptionsShape,
  form: ConnectionFormValues,
): ConnectionFormInitializeMessage {
  const driverOptions =
    options.mode === 'create'
      ? getConnectionFormDriverOptions()
      : [getLockedConnectionFormDriverOption(form.driver)];

  return {
    type: 'initialize',
    mode: options.mode,
    title: options.title,
    description: options.description,
    driverLabel: getDriverDisplayName(form.driver),
    driverLocked: options.mode !== 'create' || driverOptions.length < 2,
    driverOptions,
    preferredAction: options.preferredAction,
    passwordOptions: options.passwordOptions,
    actionLabels: {
      test: 'Test Connection',
      save: options.mode === 'edit' ? 'Save Changes' : options.mode === 'duplicate' ? 'Save Duplicate' : 'Save Connection',
      saveAndConnect: 'Save and Connect',
    },
    fields: buildFieldPresentation(form.driver),
    form,
    advancedInitiallyExpanded:
      form.headers.trim().length > 0 ||
      form.properties.trim().length > 0 ||
      form.timeoutSeconds.trim().length > 0 ||
      form.trustServerCertificate ||
      form.maxPoolSize.trim().length > 0,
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

  const catalog = sanitizeOptionalString(form.catalog);
  const schema = sanitizeOptionalString(form.schema);
  const user = sanitizeOptionalString(form.user);
  const timeoutSeconds = parseTimeoutSeconds(form.timeoutSeconds);
  const maxPoolSize = form.driver === 'mssql' ? parseMaxPoolSize(form.maxPoolSize) : undefined;
  const trustServerCertificate =
    form.driver === 'mssql' ? form.trustServerCertificate : undefined;

  return {
    draft: toConnectionDraft(form, {
      name,
      host,
      port: parsePort(form.port),
      catalog,
      schema,
      user,
      ssl: form.ssl,
      timeoutSeconds,
      trustServerCertificate,
      maxPoolSize,
    }),
    passwordUpdate,
    resolvedPassword,
  };
}

function toConnectionDraft(
  form: Pick<ConnectionFormValues, 'driver' | 'headers' | 'properties'>,
  values: {
    readonly name: string;
    readonly host: string;
    readonly port: number;
    readonly catalog?: string;
    readonly schema?: string;
    readonly user?: string;
    readonly ssl: boolean;
    readonly timeoutSeconds?: number;
    readonly trustServerCertificate?: boolean;
    readonly maxPoolSize?: number;
  },
): ConnectionDraft {
  switch (form.driver) {
    case 'trino':
      return {
        name: values.name,
        driver: form.driver,
        settings: {
          host: values.host,
          port: values.port,
          catalog: values.catalog,
          schema: values.schema,
          user: values.user,
          ssl: values.ssl,
          headers: parseRecordInput('Header', form.headers),
          properties: parseRecordInput('Session property', form.properties),
          timeoutSeconds: values.timeoutSeconds,
        },
      };
    case 'postgres':
      return {
        name: values.name,
        driver: form.driver,
        settings: {
          host: values.host,
          port: values.port,
          database: values.catalog,
          schema: values.schema,
          user: values.user,
          ssl: values.ssl,
          timeoutSeconds: values.timeoutSeconds,
        },
      };
    case 'mysql':
      return {
        name: values.name,
        driver: form.driver,
        settings: {
          host: values.host,
          port: values.port,
          database: values.catalog,
          user: values.user,
          ssl: values.ssl,
          timeoutSeconds: values.timeoutSeconds,
        },
      };
    case 'mssql':
      return {
        name: values.name,
        driver: form.driver,
        settings: {
          host: values.host,
          port: values.port,
          database: values.catalog,
          schema: values.schema,
          user: values.user,
          ssl: values.ssl,
          timeoutSeconds: values.timeoutSeconds,
          trustServerCertificate: values.trustServerCertificate,
          maxPoolSize: values.maxPoolSize,
        },
      };
    case 'vertica':
      return {
        name: values.name,
        driver: form.driver,
        settings: {
          host: values.host,
          port: values.port,
          database: values.catalog,
          schema: values.schema,
          user: values.user,
          ssl: values.ssl,
          timeoutSeconds: values.timeoutSeconds,
        },
      };
  }
}
