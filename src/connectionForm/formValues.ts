import type { ConnectionConfig } from '../drivers/interfaces';
import {
  getDriverConnectionFormDescriptor,
  getDefaultConnectionFormDriverId,
  getDriverDescriptor,
  getDriverDisplayName,
  supportsConnectionForm,
} from '../drivers/descriptors';
import type {
  ConnectionDraft,
  ConnectionPasswordUpdate,
  MssqlConnectionSettings,
  MySqlConnectionSettings,
  PostgresConnectionSettings,
  StoredConnectionConfig,
  TrinoConnectionSettings,
  VerticaConnectionSettings,
} from '../types/connections';
import {
  DEFAULT_MSSQL_MAX_POOL_SIZE,
  DEFAULT_MSSQL_TRUST_SERVER_CERTIFICATE,
  DEFAULT_MYSQL_MAX_POOL_SIZE,
  DEFAULT_VERTICA_MAX_POOL_SIZE,
  KNOWN_CONNECTION_DRIVER_IDS,
  getConnectionCatalog,
  getConnectionSchema,
  getConnectionTimeoutSeconds,
} from '../types/connections';
import type {
  ConnectionFormDriverOption,
  ConnectionFormDriverSelection,
  ConnectionFormFieldPresentation,
  ConnectionFormInitializeMessage,
  ConnectionFormMode,
  ConnectionFormPasswordMode,
  ConnectionFormValues,
} from './protocol';

export interface ConnectionFormLaunchOptionsShape {
  readonly mode: ConnectionFormMode;
  readonly title: string;
  readonly description: string;
  readonly sourceConnection?: StoredConnectionConfig;
  readonly passwordMode: ConnectionFormPasswordMode;
  readonly preferredAction: 'save' | 'saveAndConnect';
  readonly hasStoredPassword: boolean;
}

export interface ParsedConnectionForm {
  readonly draft: ConnectionDraft;
  readonly passwordUpdate: ConnectionPasswordUpdate;
  readonly resolvedPassword: string | undefined;
}

function isSelectedDriver(driver: ConnectionFormDriverSelection): driver is Exclude<ConnectionFormDriverSelection, ''> {
  return driver.length > 0;
}

function getLockedConnectionFormDriverOption(driver: Exclude<ConnectionFormDriverSelection, ''>): ConnectionFormDriverOption {
  return {
    value: driver,
    label: getDriverDisplayName(driver),
  };
}

function supportsVerifyServerCertificate(driver: ConnectionFormDriverSelection): boolean {
  return driver === 'trino' || driver === 'postgres' || driver === 'mysql' || driver === 'vertica';
}

function supportsMaxPoolSize(driver: ConnectionFormDriverSelection): boolean {
  return driver === 'postgres' || driver === 'mysql' || driver === 'mssql' || driver === 'vertica';
}

function getDefaultVerifyServerCertificate(driver: ConnectionFormDriverSelection): boolean {
  return supportsVerifyServerCertificate(driver);
}

function getVerifyServerCertificateValue(connection: Partial<StoredConnectionConfig>): boolean {
  const settings = connection.settings;
  if (connection.driver === 'trino') {
    const trinoSettings = settings as TrinoConnectionSettings | undefined;
    return typeof trinoSettings?.verifyServerCertificate === 'boolean'
      ? trinoSettings.verifyServerCertificate
      : true;
  }

  if (connection.driver === 'postgres') {
    const postgresSettings = settings as PostgresConnectionSettings | undefined;
    return typeof postgresSettings?.verifyServerCertificate === 'boolean'
      ? postgresSettings.verifyServerCertificate
      : true;
  }

  if (connection.driver === 'mysql') {
    const mySqlSettings = settings as MySqlConnectionSettings | undefined;
    return typeof mySqlSettings?.verifyServerCertificate === 'boolean'
      ? mySqlSettings.verifyServerCertificate
      : true;
  }

  if (connection.driver === 'vertica') {
    const verticaSettings = settings as VerticaConnectionSettings | undefined;
    return typeof verticaSettings?.verifyServerCertificate === 'boolean'
      ? verticaSettings.verifyServerCertificate
      : true;
  }

  return false;
}

function getMaxPoolSizeValue(connection: Partial<StoredConnectionConfig>): string {
  const settings = connection.settings;

  if (connection.driver === 'postgres') {
    const postgresSettings = settings as PostgresConnectionSettings | undefined;
    return typeof postgresSettings?.maxPoolSize === 'number' ? String(postgresSettings.maxPoolSize) : '';
  }

  if (connection.driver === 'mysql') {
    const mySqlSettings = settings as MySqlConnectionSettings | undefined;
    return typeof mySqlSettings?.maxPoolSize === 'number' ? String(mySqlSettings.maxPoolSize) : '';
  }

  if (connection.driver === 'mssql') {
    const mssqlSettings = settings as MssqlConnectionSettings | undefined;
    return typeof mssqlSettings?.maxPoolSize === 'number' ? String(mssqlSettings.maxPoolSize) : '';
  }

  if (connection.driver === 'vertica') {
    const verticaSettings = settings as VerticaConnectionSettings | undefined;
    return typeof verticaSettings?.maxPoolSize === 'number' ? String(verticaSettings.maxPoolSize) : '';
  }

  return '';
}

export function buildFieldPresentation(driver: ConnectionFormDriverSelection): ConnectionFormFieldPresentation {
  if (!isSelectedDriver(driver)) {
    return {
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
      },
      properties: {
        label: 'Session properties',
        visible: false,
      },
      trustServerCertificate: {
        label: 'Trust server certificate',
        visible: false,
      },
      maxPoolSize: {
        label: 'Max pooled connections',
        visible: false,
      },
    };
  }

  const descriptor = getDriverConnectionFormDescriptor(driver);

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
    verifyServerCertificate: {
      label: driver === 'trino' ? 'Verify HTTPS / SSL certificate' : 'Verify server certificate',
      visible: supportsVerifyServerCertificate(driver),
      helpText:
        driver === 'trino'
          ? 'Disable this only for development endpoints with self-signed certificates.'
          : driver === 'postgres' || driver === 'mysql' || driver === 'vertica'
            ? 'Disable this only when you explicitly trust the server certificate chain.'
            : undefined,
    },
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
      visible: driver === 'mssql',
      helpText:
        'Only enable this when you trust the SQL Server TLS certificate chain but cannot validate it with a local CA bundle.',
    },
    maxPoolSize: {
      label: 'Max pooled connections',
      visible: supportsMaxPoolSize(driver),
      helpText:
        driver === 'postgres'
          ? 'Leave blank to use the PostgreSQL pool default.'
          : driver === 'mysql'
            ? `Leave blank to use the MySQL default (${DEFAULT_MYSQL_MAX_POOL_SIZE}).`
            : driver === 'mssql'
              ? `Leave blank to use the SQL Server default (${DEFAULT_MSSQL_MAX_POOL_SIZE}).`
              : driver === 'vertica'
                ? `Leave blank to use the Vertica default (${DEFAULT_VERTICA_MAX_POOL_SIZE}).`
              : undefined,
    },
  };
}

export function getConnectionFormDriverOptions(): readonly ConnectionFormDriverOption[] {
  return KNOWN_CONNECTION_DRIVER_IDS.map((driverId) => ({
    value: driverId,
    label: getDriverDisplayName(driverId),
    disabled: !supportsConnectionForm(driverId),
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

export function buildInitialValues(
  connection: Partial<StoredConnectionConfig>,
  passwordMode: ConnectionFormPasswordMode,
  options: { readonly allowUnselectedDriver?: boolean } = {},
): ConnectionFormValues {
  const driver: ConnectionFormDriverSelection =
    options.allowUnselectedDriver && !connection.driver
      ? ''
      : (connection.driver ?? getDefaultConnectionFormDriverId());
  const descriptor = isSelectedDriver(driver) ? getDriverDescriptor(driver) : undefined;
  const settings = connection.settings;
  const mssqlSettings =
    connection.driver === 'mssql' ? (connection.settings as MssqlConnectionSettings | undefined) : undefined;

  return {
    name: connection.name ?? '',
    driver,
    host: typeof settings?.host === 'string' ? settings.host : '',
    port:
      typeof settings?.port === 'number'
        ? String(settings.port)
        : descriptor
          ? String(descriptor.defaultPort)
          : '',
    catalog: connection.driver ? getConnectionCatalog(connection as StoredConnectionConfig) ?? '' : '',
    schema: connection.driver ? getConnectionSchema(connection as StoredConnectionConfig) ?? '' : '',
    user: typeof settings?.user === 'string' ? settings.user : '',
    password: '',
    passwordMode,
    ssl: typeof settings?.ssl === 'boolean' ? settings.ssl : descriptor?.defaultSsl ?? false,
    verifyServerCertificate: getVerifyServerCertificateValue(connection),
    headers:
      connection.driver === 'trino'
        ? formatRecordInput((connection.settings as TrinoConnectionSettings | undefined)?.headers)
        : '',
    properties:
      connection.driver === 'trino'
        ? formatRecordInput((connection.settings as TrinoConnectionSettings | undefined)?.properties)
        : '',
    timeoutSeconds:
      connection.driver && typeof getConnectionTimeoutSeconds(connection as StoredConnectionConfig) === 'number'
        ? String(getConnectionTimeoutSeconds(connection as StoredConnectionConfig))
        : '',
    trustServerCertificate:
      typeof mssqlSettings?.trustServerCertificate === 'boolean'
        ? mssqlSettings.trustServerCertificate
        : DEFAULT_MSSQL_TRUST_SERVER_CERTIFICATE,
    maxPoolSize: getMaxPoolSizeValue(connection),
  };
}

export function applyConnectionFormDriver(
  form: ConnectionFormValues,
  driver: ConnectionFormDriverSelection,
): ConnectionFormValues {
  if (!isSelectedDriver(driver)) {
    return {
      ...form,
      driver,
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
      trustServerCertificate: DEFAULT_MSSQL_TRUST_SERVER_CERTIFICATE,
      maxPoolSize: '',
    };
  }

  const previousDescriptor = isSelectedDriver(form.driver) ? getDriverDescriptor(form.driver) : undefined;
  const nextDescriptor = getDriverDescriptor(driver);
  const previousPort = previousDescriptor ? String(previousDescriptor.defaultPort) : '';
  const nextPort = String(nextDescriptor.defaultPort);
  const canPreserveVerify = supportsVerifyServerCertificate(driver) && supportsVerifyServerCertificate(form.driver);

  return {
    ...form,
    driver,
    port:
      form.port.trim().length === 0 || (previousPort.length > 0 && form.port.trim() === previousPort)
        ? nextPort
        : form.port,
    ssl: previousDescriptor ? (form.ssl === previousDescriptor.defaultSsl ? nextDescriptor.defaultSsl : form.ssl) : nextDescriptor.defaultSsl,
    verifyServerCertificate: canPreserveVerify ? form.verifyServerCertificate : getDefaultVerifyServerCertificate(driver),
    catalog: nextDescriptor.connectionForm.showCatalog ? form.catalog : '',
    schema: nextDescriptor.connectionForm.showSchema ? form.schema : '',
    headers: nextDescriptor.connectionForm.showHeaders ? form.headers : '',
    properties: nextDescriptor.connectionForm.showProperties ? form.properties : '',
    trustServerCertificate:
      driver === 'mssql' && form.driver === 'mssql'
        ? form.trustServerCertificate
        : DEFAULT_MSSQL_TRUST_SERVER_CERTIFICATE,
    maxPoolSize: driver === form.driver && supportsMaxPoolSize(driver) ? form.maxPoolSize : '',
  };
}

export function buildInitializeMessage(
  options: ConnectionFormLaunchOptionsShape,
  form: ConnectionFormValues,
): ConnectionFormInitializeMessage {
  const driverOptions =
    options.mode === 'create'
      ? getConnectionFormDriverOptions()
      : isSelectedDriver(form.driver)
        ? [getLockedConnectionFormDriverOption(form.driver)]
        : [];

  return {
    type: 'initialize',
    mode: options.mode,
    title: options.title,
    description: options.description,
    driverLocked: options.mode !== 'create' || driverOptions.length < 2,
    driverOptions,
    preferredAction: options.preferredAction,
    hasStoredPassword: options.hasStoredPassword,
    actionLabels: {
      test: 'Test Connection',
      save: options.mode === 'edit' ? 'Save Changes' : options.mode === 'duplicate' ? 'Save Duplicate' : 'Save Connection',
      saveAndConnect: 'Save and Connect',
    },
    fields: buildFieldPresentation(form.driver),
    form,
    advancedInitiallyExpanded:
      form.ssl ||
      form.headers.trim().length > 0 ||
      form.properties.trim().length > 0 ||
      form.timeoutSeconds.trim().length > 0 ||
      (supportsVerifyServerCertificate(form.driver) && !form.verifyServerCertificate) ||
      form.trustServerCertificate ||
      form.maxPoolSize.trim().length > 0,
  };
}

export function parseConnectionForm(
  form: ConnectionFormValues,
  existingPassword: string | undefined,
): ParsedConnectionForm {
  if (!isSelectedDriver(form.driver)) {
    throw new Error('Choose a driver before testing or saving the connection.');
  }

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

  const typedPassword = form.password.trim();

  let passwordUpdate: ConnectionPasswordUpdate;
  let resolvedPassword: string | undefined;
  switch (form.passwordMode) {
    case 'preserve':
      passwordUpdate = { kind: 'preserve' };
      resolvedPassword = existingPassword;
      break;
    case 'set':
      if (typedPassword.length === 0) {
        throw new Error('Enter a password or clear the stored password.');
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
  const maxPoolSize = supportsMaxPoolSize(form.driver) ? parseMaxPoolSize(form.maxPoolSize) : undefined;
  const trustServerCertificate = form.driver === 'mssql' ? form.trustServerCertificate : undefined;
  const verifyServerCertificate = supportsVerifyServerCertificate(form.driver)
    ? form.verifyServerCertificate
    : undefined;

  return {
    draft: toConnectionDraft(form, {
      name,
      host,
      port: parsePort(form.port),
      catalog,
      schema,
      user,
      ssl: form.ssl,
      verifyServerCertificate,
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
    readonly verifyServerCertificate?: boolean;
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
          verifyServerCertificate: values.verifyServerCertificate,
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
          verifyServerCertificate: values.verifyServerCertificate,
          timeoutSeconds: values.timeoutSeconds,
          maxPoolSize: values.maxPoolSize,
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
          verifyServerCertificate: values.verifyServerCertificate,
          timeoutSeconds: values.timeoutSeconds,
          maxPoolSize: values.maxPoolSize,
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
          verifyServerCertificate: values.verifyServerCertificate,
          timeoutSeconds: values.timeoutSeconds,
          maxPoolSize: values.maxPoolSize,
        },
      };
    case '':
      throw new Error('Choose a driver before saving the connection.');
  }
}
