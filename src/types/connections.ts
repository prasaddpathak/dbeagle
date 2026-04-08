export const KNOWN_CONNECTION_DRIVER_IDS = [
  'trino',
  'postgres',
  'mysql',
  'mssql',
  'vertica',
] as const;

export type ConnectionDriverId = (typeof KNOWN_CONNECTION_DRIVER_IDS)[number];

export interface ConnectionSchemaSelection {
  readonly catalog: string;
  readonly schema: string;
}

export interface TrinoConnectionSettings {
  readonly host: string;
  readonly port: number;
  readonly catalog?: string;
  readonly schema?: string;
  readonly user?: string;
  readonly ssl: boolean;
  readonly properties?: Record<string, string>;
  readonly headers?: Record<string, string>;
  readonly timeoutSeconds?: number;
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

export interface FutureStoredConnectionConfig extends StoredConnectionConfigBase {
  readonly driver: Exclude<ConnectionDriverId, 'trino'>;
  readonly settings: Record<string, unknown>;
}

export type StoredConnectionConfig = TrinoStoredConnectionConfig | FutureStoredConnectionConfig;

export interface TrinoConnectionDraft {
  readonly name: string;
  readonly driver: 'trino';
  readonly activeSchemas?: readonly ConnectionSchemaSelection[];
  readonly settings: TrinoConnectionSettings;
  readonly password?: string;
}

export interface FutureConnectionDraft {
  readonly name: string;
  readonly driver: Exclude<ConnectionDriverId, 'trino'>;
  readonly activeSchemas?: readonly ConnectionSchemaSelection[];
  readonly settings: Record<string, unknown>;
  readonly password?: string;
}

export type ConnectionDraft = TrinoConnectionDraft | FutureConnectionDraft;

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
  connection: Pick<StoredConnectionConfig, 'settings'> | Pick<ConnectionDraft, 'settings'>,
): string | undefined {
  return getOptionalStringSetting(connection, 'catalog');
}

export function getConnectionSchema(
  connection: Pick<StoredConnectionConfig, 'settings'> | Pick<ConnectionDraft, 'settings'>,
): string | undefined {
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
