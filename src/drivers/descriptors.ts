import type { SqlDialect } from '../sql/types';
import type { ConnectionDriverId } from '../types/connections';

export interface DriverDescriptor {
  readonly id: ConnectionDriverId;
  readonly displayName: string;
  readonly sqlDialect: SqlDialect;
  readonly defaultPort: number;
  readonly defaultSsl: boolean;
  readonly supportedLanguageIds: readonly string[];
}

const DRIVER_DESCRIPTOR_LIST: readonly DriverDescriptor[] = [
  {
    id: 'trino',
    displayName: 'Trino',
    sqlDialect: 'trino',
    defaultPort: 8080,
    defaultSsl: true,
    supportedLanguageIds: ['sql', 'trino'],
  },
  {
    id: 'postgres',
    displayName: 'PostgreSQL',
    sqlDialect: 'ansi',
    defaultPort: 5432,
    defaultSsl: true,
    supportedLanguageIds: ['sql', 'postgres'],
  },
  {
    id: 'mysql',
    displayName: 'MySQL',
    sqlDialect: 'ansi',
    defaultPort: 3306,
    defaultSsl: true,
    supportedLanguageIds: ['sql'],
  },
  {
    id: 'mssql',
    displayName: 'Microsoft SQL Server',
    sqlDialect: 'ansi',
    defaultPort: 1433,
    defaultSsl: true,
    supportedLanguageIds: ['sql'],
  },
  {
    id: 'vertica',
    displayName: 'Vertica',
    sqlDialect: 'ansi',
    defaultPort: 5433,
    defaultSsl: true,
    supportedLanguageIds: ['sql'],
  },
];

const DRIVER_DESCRIPTORS = new Map<ConnectionDriverId, DriverDescriptor>(
  DRIVER_DESCRIPTOR_LIST.map((descriptor): [ConnectionDriverId, DriverDescriptor] => [descriptor.id, descriptor]),
);

export const DEFAULT_DRIVER_ID: ConnectionDriverId = 'trino';
export const DEFAULT_SQL_DIALECT: SqlDialect = 'ansi';
const CONNECTION_FORM_DRIVER_IDS: readonly ConnectionDriverId[] = ['trino'];

export function getDefaultDriverDescriptor(): DriverDescriptor {
  return getDriverDescriptor(DEFAULT_DRIVER_ID);
}

export function getDefaultConnectionFormDriverId(): ConnectionDriverId {
  return CONNECTION_FORM_DRIVER_IDS[0] ?? DEFAULT_DRIVER_ID;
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
  return CONNECTION_FORM_DRIVER_IDS.includes(driverId);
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
