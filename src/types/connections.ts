export const KNOWN_CONNECTION_DRIVER_IDS = [
  'trino',
  'postgres',
  'mysql',
  'mssql',
  'vertica',
] as const;

export const DEFAULT_MSSQL_TRUST_SERVER_CERTIFICATE = false;
export const DEFAULT_MSSQL_MAX_POOL_SIZE = 6;
export const DEFAULT_MYSQL_MAX_POOL_SIZE = 6;
export const DEFAULT_VERTICA_MAX_POOL_SIZE = 6;

export type ConnectionDriverId = (typeof KNOWN_CONNECTION_DRIVER_IDS)[number];

export interface ConnectionSchemaSelection {
  readonly catalog: string;
  readonly schema: string;
}

interface SharedNetworkConnectionSettings {
  readonly host: string;
  readonly port: number;
  readonly user?: string;
  readonly ssl: boolean;
  readonly timeoutSeconds?: number;
}

export interface TrinoConnectionSettings extends SharedNetworkConnectionSettings {
  readonly catalog?: string;
  readonly schema?: string;
  readonly properties?: Record<string, string>;
  readonly headers?: Record<string, string>;
  readonly verifyServerCertificate?: boolean;
}

export interface PostgresConnectionSettings extends SharedNetworkConnectionSettings {
  readonly database?: string;
  readonly schema?: string;
  readonly verifyServerCertificate?: boolean;
  readonly maxPoolSize?: number;
}

export interface MySqlConnectionSettings extends SharedNetworkConnectionSettings {
  readonly database?: string;
  readonly verifyServerCertificate?: boolean;
  readonly maxPoolSize?: number;
}

export interface MssqlConnectionSettings extends SharedNetworkConnectionSettings {
  readonly database?: string;
  readonly schema?: string;
  readonly trustServerCertificate?: boolean;
  readonly maxPoolSize?: number;
}

export interface VerticaConnectionSettings extends SharedNetworkConnectionSettings {
  readonly database?: string;
  readonly schema?: string;
  readonly verifyServerCertificate?: boolean;
  readonly maxPoolSize?: number;
}

export interface StoredConnectionConfigBase {
  readonly id: string;
  readonly name: string;
  readonly driver: ConnectionDriverId;
  readonly activeSchemas?: readonly ConnectionSchemaSelection[];
}

export interface TrinoStoredConnectionConfig extends StoredConnectionConfigBase {
  readonly driver: 'trino';
  readonly settings: TrinoConnectionSettings;
}

export interface PostgresStoredConnectionConfig extends StoredConnectionConfigBase {
  readonly driver: 'postgres';
  readonly settings: PostgresConnectionSettings;
}

export interface MySqlStoredConnectionConfig extends StoredConnectionConfigBase {
  readonly driver: 'mysql';
  readonly settings: MySqlConnectionSettings;
}

export interface MssqlStoredConnectionConfig extends StoredConnectionConfigBase {
  readonly driver: 'mssql';
  readonly settings: MssqlConnectionSettings;
}

export interface VerticaStoredConnectionConfig extends StoredConnectionConfigBase {
  readonly driver: 'vertica';
  readonly settings: VerticaConnectionSettings;
}

export type StoredConnectionConfig =
  | TrinoStoredConnectionConfig
  | PostgresStoredConnectionConfig
  | MySqlStoredConnectionConfig
  | MssqlStoredConnectionConfig
  | VerticaStoredConnectionConfig;

export interface TrinoConnectionDraft {
  readonly name: string;
  readonly driver: 'trino';
  readonly activeSchemas?: readonly ConnectionSchemaSelection[];
  readonly settings: TrinoConnectionSettings;
  readonly password?: string;
}

export interface PostgresConnectionDraft {
  readonly name: string;
  readonly driver: 'postgres';
  readonly activeSchemas?: readonly ConnectionSchemaSelection[];
  readonly settings: PostgresConnectionSettings;
  readonly password?: string;
}

export interface MySqlConnectionDraft {
  readonly name: string;
  readonly driver: 'mysql';
  readonly activeSchemas?: readonly ConnectionSchemaSelection[];
  readonly settings: MySqlConnectionSettings;
  readonly password?: string;
}

export interface MssqlConnectionDraft {
  readonly name: string;
  readonly driver: 'mssql';
  readonly activeSchemas?: readonly ConnectionSchemaSelection[];
  readonly settings: MssqlConnectionSettings;
  readonly password?: string;
}

export interface VerticaConnectionDraft {
  readonly name: string;
  readonly driver: 'vertica';
  readonly activeSchemas?: readonly ConnectionSchemaSelection[];
  readonly settings: VerticaConnectionSettings;
  readonly password?: string;
}

export type ConnectionDraft =
  | TrinoConnectionDraft
  | PostgresConnectionDraft
  | MySqlConnectionDraft
  | MssqlConnectionDraft
  | VerticaConnectionDraft;

export type ConnectionPasswordUpdate =
  | { readonly kind: 'preserve' }
  | { readonly kind: 'clear' }
  | { readonly kind: 'set'; readonly value: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isConnectionDriverId(value: unknown): value is ConnectionDriverId {
  return (
    typeof value === 'string' &&
    (KNOWN_CONNECTION_DRIVER_IDS as readonly string[]).includes(value)
  );
}

export function isTrinoConnectionConfig(
  connection: Pick<StoredConnectionConfig, 'driver'> | Pick<ConnectionDraft, 'driver'>,
): connection is TrinoStoredConnectionConfig | TrinoConnectionDraft {
  return connection.driver === 'trino';
}

export function usesDatabaseNameAsCatalog(
  connection: Pick<StoredConnectionConfig, 'driver'> | Pick<ConnectionDraft, 'driver'>,
): connection is
  | PostgresStoredConnectionConfig
  | PostgresConnectionDraft
  | MySqlStoredConnectionConfig
  | MySqlConnectionDraft
  | MssqlStoredConnectionConfig
  | MssqlConnectionDraft
  | VerticaStoredConnectionConfig
  | VerticaConnectionDraft {
  return (
    connection.driver === 'postgres' ||
    connection.driver === 'mysql' ||
    connection.driver === 'mssql' ||
    connection.driver === 'vertica'
  );
}

export function getConnectionSettingsRecord(
  connection: Pick<StoredConnectionConfig, 'settings'> | Pick<ConnectionDraft, 'settings'>,
): Readonly<Record<string, unknown>> {
  return isRecord(connection.settings) ? connection.settings : {};
}

function getOptionalStringSetting(
  connection: Pick<StoredConnectionConfig, 'settings'> | Pick<ConnectionDraft, 'settings'>,
  key: string,
): string | undefined {
  const settings = getConnectionSettingsRecord(connection);
  return typeof settings[key] === 'string' ? (settings[key] as string) : undefined;
}

function getOptionalNumberSetting(
  connection: Pick<StoredConnectionConfig, 'settings'> | Pick<ConnectionDraft, 'settings'>,
  key: string,
): number | undefined {
  const settings = getConnectionSettingsRecord(connection);
  return typeof settings[key] === 'number' ? (settings[key] as number) : undefined;
}

export function getConnectionHost(
  connection: Pick<StoredConnectionConfig, 'settings'> | Pick<ConnectionDraft, 'settings'>,
): string | undefined {
  return getOptionalStringSetting(connection, 'host');
}

export function getConnectionPort(
  connection: Pick<StoredConnectionConfig, 'settings'> | Pick<ConnectionDraft, 'settings'>,
): number | undefined {
  return getOptionalNumberSetting(connection, 'port');
}

export function getConnectionCatalog(
  connection:
    | Pick<StoredConnectionConfig, 'driver' | 'settings'>
    | Pick<ConnectionDraft, 'driver' | 'settings'>,
): string | undefined {
  if (isTrinoConnectionConfig(connection)) {
    return getOptionalStringSetting(connection, 'catalog');
  }

  if (usesDatabaseNameAsCatalog(connection)) {
    return getOptionalStringSetting(connection, 'database');
  }

  return undefined;
}

export function getConnectionDatabase(
  connection:
    | Pick<StoredConnectionConfig, 'driver' | 'settings'>
    | Pick<ConnectionDraft, 'driver' | 'settings'>,
): string | undefined {
  return usesDatabaseNameAsCatalog(connection)
    ? getOptionalStringSetting(connection, 'database')
    : undefined;
}

export function getConnectionSchema(
  connection:
    | Pick<StoredConnectionConfig, 'driver' | 'settings'>
    | Pick<ConnectionDraft, 'driver' | 'settings'>,
): string | undefined {
  if (connection.driver === 'mysql') {
    return undefined;
  }

  return getOptionalStringSetting(connection, 'schema');
}

export function getConnectionUser(
  connection: Pick<StoredConnectionConfig, 'settings'> | Pick<ConnectionDraft, 'settings'>,
): string | undefined {
  return getOptionalStringSetting(connection, 'user');
}

export function getConnectionTimeoutSeconds(
  connection: Pick<StoredConnectionConfig, 'settings'> | Pick<ConnectionDraft, 'settings'>,
): number | undefined {
  return getOptionalNumberSetting(connection, 'timeoutSeconds');
}

export function getConnectionNetworkLocation(
  connection: Pick<StoredConnectionConfig, 'settings'> | Pick<ConnectionDraft, 'settings'>,
): string | undefined {
  const host = getConnectionHost(connection);
  const port = getConnectionPort(connection);
  if (!host || port === undefined) {
    return undefined;
  }

  return `${host}:${port}`;
}
