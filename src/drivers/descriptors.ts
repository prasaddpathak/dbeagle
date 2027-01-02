import type { SqlDialect } from '../sql/types';
import type { ConnectionDriverId } from '../types/connections';

export interface DriverConnectionFormDescriptor {
  readonly supported: boolean;
  readonly catalogLabel: string;
  readonly schemaLabel: string;
  readonly sslLabel: string;
  readonly showCatalog: boolean;
  readonly showSchema: boolean;
  readonly showHeaders: boolean;
  readonly headersLabel: string;
  readonly headersHelpText?: string;
  readonly showProperties: boolean;
  readonly propertiesLabel: string;
  readonly propertiesHelpText?: string;
}

export interface DriverDescriptor {
  readonly id: ConnectionDriverId;
  readonly displayName: string;
  readonly sqlDialect: SqlDialect;
  readonly defaultPort: number;
  readonly defaultSsl: boolean;
  readonly supportedLanguageIds: readonly string[];
  readonly connectionForm: DriverConnectionFormDescriptor;
}

const DRIVER_DESCRIPTOR_LIST: readonly DriverDescriptor[] = [
  {
    id: 'trino',
    displayName: 'Trino',
    sqlDialect: 'trino',
    defaultPort: 8080,
    defaultSsl: false,
    supportedLanguageIds: ['sql', 'trino'],
    connectionForm: {
      supported: true,
      catalogLabel: 'Catalog',
      schemaLabel: 'Schema',
      sslLabel: 'Use HTTPS / SSL',
      showCatalog: true,
      showSchema: true,
      showHeaders: true,
      headersLabel: 'Headers',
      headersHelpText: 'One entry per line in key=value format.',
      showProperties: true,
      propertiesLabel: 'Session properties',
      propertiesHelpText: 'One entry per line in key=value format.',
    },
  },
  {
    id: 'postgres',
    displayName: 'PostgreSQL',
    sqlDialect: 'postgres',
    defaultPort: 5432,
    defaultSsl: false,
    supportedLanguageIds: ['sql', 'postgres'],
    connectionForm: {
      supported: true,
      catalogLabel: 'Database',
      schemaLabel: 'Schema',
      sslLabel: 'Use SSL / TLS',
      showCatalog: true,
      showSchema: true,
      showHeaders: false,
      headersLabel: 'Headers',
      showProperties: false,
      propertiesLabel: 'Session properties',
    },
  },
  {
    id: 'mysql',
    displayName: 'MySQL',
    sqlDialect: 'mysql',
    defaultPort: 3306,
    defaultSsl: false,
    supportedLanguageIds: ['sql', 'mysql'],
    connectionForm: {
      supported: true,
      catalogLabel: 'Database',
      schemaLabel: 'Schema',
      sslLabel: 'Use SSL / TLS',
      showCatalog: true,
      showSchema: false,
      showHeaders: false,
      headersLabel: 'Headers',
      showProperties: false,
      propertiesLabel: 'Session properties',
    },
  },
  {
    id: 'mssql',
    displayName: 'Microsoft SQL Server',
    sqlDialect: 'mssql',
    defaultPort: 1433,
    defaultSsl: false,
    supportedLanguageIds: ['sql', 'mssql', 'tsql'],
    connectionForm: {
      supported: true,
      catalogLabel: 'Database',
      schemaLabel: 'Schema',
      sslLabel: 'Use encrypted / TLS connection',
      showCatalog: true,
      showSchema: true,
      showHeaders: false,
      headersLabel: 'Headers',
      showProperties: false,
      propertiesLabel: 'Session properties',
    },
  },
  {
    id: 'vertica',
    displayName: 'Vertica',
    sqlDialect: 'vertica',
    defaultPort: 5433,
    defaultSsl: false,
    supportedLanguageIds: ['sql'],
    connectionForm: {
      supported: true,
      catalogLabel: 'Database',
      schemaLabel: 'Schema',
      sslLabel: 'Use SSL / TLS',
      showCatalog: true,
      showSchema: true,
      showHeaders: false,
      headersLabel: 'Headers',
      showProperties: false,
      propertiesLabel: 'Session properties',
    },
  },
];

const DRIVER_DESCRIPTORS = new Map<ConnectionDriverId, DriverDescriptor>(
  DRIVER_DESCRIPTOR_LIST.map((descriptor): [ConnectionDriverId, DriverDescriptor] => [descriptor.id, descriptor]),
);

export const DEFAULT_DRIVER_ID: ConnectionDriverId = 'trino';
export const DEFAULT_SQL_DIALECT: SqlDialect = 'ansi';

export function getDefaultConnectionFormDriverId(): ConnectionDriverId {
  return DRIVER_DESCRIPTOR_LIST.find((descriptor) => descriptor.connectionForm.supported)?.id ?? DEFAULT_DRIVER_ID;
}

export function getSupportedConnectionFormDriverIds(): readonly ConnectionDriverId[] {
  return DRIVER_DESCRIPTOR_LIST
    .filter((descriptor) => descriptor.connectionForm.supported)
    .map((descriptor) => descriptor.id);
}

export function getDriverDescriptor(driverId: ConnectionDriverId): DriverDescriptor {
  const descriptor = DRIVER_DESCRIPTORS.get(driverId);
  if (!descriptor) {
    throw new Error(`No driver descriptor is registered for '${driverId}'.`);
  }

  return descriptor;
}

export function getDriverDisplayName(driverId: ConnectionDriverId): string {
  return getDriverDescriptor(driverId).displayName;
}

export function getDriverSqlDialect(driverId: ConnectionDriverId): SqlDialect {
  return getDriverDescriptor(driverId).sqlDialect;
}

export function supportsConnectionForm(driverId: ConnectionDriverId): boolean {
  return getDriverDescriptor(driverId).connectionForm.supported;
}

export function getDriverConnectionFormDescriptor(driverId: ConnectionDriverId): DriverConnectionFormDescriptor {
  return getDriverDescriptor(driverId).connectionForm;
}

export function getSupportedSqlLanguageIds(): readonly string[] {
  return [...new Set(
    [...DRIVER_DESCRIPTORS.values()].flatMap((descriptor) => descriptor.supportedLanguageIds),
  )];
}

export function resolveSqlDialectForLanguageId(languageId: string): SqlDialect {
  for (const descriptor of DRIVER_DESCRIPTORS.values()) {
    if (descriptor.supportedLanguageIds.includes(languageId) && languageId !== 'sql') {
      return descriptor.sqlDialect;
    }
  }

  return DEFAULT_SQL_DIALECT;
}
