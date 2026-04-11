import { normalizeConnectionSchemaSelections } from '../metadata/schemaScope';
import type {
  ConnectionDraft,
  ConnectionSchemaSelection,
  MssqlConnectionSettings,
  MySqlConnectionSettings,
  PostgresConnectionSettings,
  StoredConnectionConfig,
  TrinoConnectionSettings,
  VerticaConnectionSettings,
} from '../types/connections';
import { isConnectionDriverId } from '../types/connections';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

function sanitizeTrinoSettings(value: unknown): TrinoConnectionSettings | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const {
    host,
    port,
    catalog,
    schema,
    user,
    ssl,
    properties,
    headers,
    verifyServerCertificate,
    timeoutSeconds,
  } = value;

  if (
    typeof host !== 'string' ||
    typeof port !== 'number' ||
    typeof ssl !== 'boolean'
  ) {
    return undefined;
  }

  if (
    (catalog !== undefined && typeof catalog !== 'string') ||
    (schema !== undefined && typeof schema !== 'string') ||
    (user !== undefined && typeof user !== 'string') ||
    (verifyServerCertificate !== undefined && typeof verifyServerCertificate !== 'boolean') ||
    (timeoutSeconds !== undefined && typeof timeoutSeconds !== 'number') ||
    (properties !== undefined && !isStringRecord(properties)) ||
    (headers !== undefined && !isStringRecord(headers))
  ) {
    return undefined;
  }

  return {
    host,
    port,
    catalog,
    schema,
    user,
    ssl,
    verifyServerCertificate,
    properties,
    headers,
    timeoutSeconds,
  };
}

function sanitizeBasicDatabaseSettings(
  value: unknown,
  options: { readonly allowSchema: boolean },
): {
  readonly host: string;
  readonly port: number;
  readonly database?: string;
  readonly schema?: string;
  readonly user?: string;
  readonly ssl: boolean;
  readonly verifyServerCertificate?: boolean;
  readonly maxPoolSize?: number;
  readonly timeoutSeconds?: number;
} | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const {
    host,
    port,
    database,
    schema,
    user,
    ssl,
    verifyServerCertificate,
    maxPoolSize,
    timeoutSeconds,
  } = value;

  if (
    typeof host !== 'string' ||
    typeof port !== 'number' ||
    typeof ssl !== 'boolean'
  ) {
    return undefined;
  }

  if (
    (database !== undefined && typeof database !== 'string') ||
    (user !== undefined && typeof user !== 'string') ||
    (verifyServerCertificate !== undefined && typeof verifyServerCertificate !== 'boolean') ||
    (maxPoolSize !== undefined && (!Number.isInteger(maxPoolSize) || (maxPoolSize as number) < 1)) ||
    (timeoutSeconds !== undefined && typeof timeoutSeconds !== 'number')
  ) {
    return undefined;
  }

  if (options.allowSchema) {
    if (schema !== undefined && typeof schema !== 'string') {
      return undefined;
    }
  } else if (schema !== undefined) {
    return undefined;
  }

  return {
    host,
    port,
    database,
    ...(options.allowSchema ? { schema } : {}),
    user,
    ssl,
    verifyServerCertificate: verifyServerCertificate as boolean | undefined,
    maxPoolSize: maxPoolSize as number | undefined,
    timeoutSeconds,
  };
}

function sanitizePostgresSettings(value: unknown): PostgresConnectionSettings | undefined {
  return sanitizeBasicDatabaseSettings(value, { allowSchema: true }) as PostgresConnectionSettings | undefined;
}

function sanitizeMySqlSettings(value: unknown): MySqlConnectionSettings | undefined {
  return sanitizeBasicDatabaseSettings(value, { allowSchema: false }) as MySqlConnectionSettings | undefined;
}

function sanitizeMssqlSettings(value: unknown): MssqlConnectionSettings | undefined {
  const sanitized = sanitizeBasicDatabaseSettings(value, { allowSchema: true });
  if (!sanitized || !isRecord(value)) {
    return undefined;
  }

  const { trustServerCertificate, maxPoolSize } = value;
  if (
    (trustServerCertificate !== undefined && typeof trustServerCertificate !== 'boolean') ||
    (maxPoolSize !== undefined &&
      (!Number.isInteger(maxPoolSize) || (maxPoolSize as number) < 1))
  ) {
    return undefined;
  }

  return {
    ...sanitized,
    trustServerCertificate: trustServerCertificate as boolean | undefined,
    maxPoolSize: maxPoolSize as number | undefined,
  };
}

function sanitizeVerticaSettings(value: unknown): VerticaConnectionSettings | undefined {
  return sanitizeBasicDatabaseSettings(value, { allowSchema: true }) as VerticaConnectionSettings | undefined;
}

function sanitizeConnectionSettings(candidate: {
  readonly driver: StoredConnectionConfig['driver'];
  readonly settings: unknown;
}): StoredConnectionConfig['settings'] | undefined {
  switch (candidate.driver) {
    case 'trino':
      return sanitizeTrinoSettings(candidate.settings);
    case 'postgres':
      return sanitizePostgresSettings(candidate.settings);
    case 'mysql':
      return sanitizeMySqlSettings(candidate.settings);
    case 'mssql':
      return sanitizeMssqlSettings(candidate.settings);
    case 'vertica':
      return sanitizeVerticaSettings(candidate.settings);
  }
}

export function parseStoredConnections(value: unknown): {
  readonly connections: StoredConnectionConfig[];
  readonly invalidCount: number;
} {
  if (!Array.isArray(value)) {
    return {
      connections: [],
      invalidCount: 0,
    };
  }

  let invalidCount = 0;
  const connections = value.flatMap((item) => {
    if (!item || typeof item !== 'object') {
      invalidCount += 1;
      return [];
    }

    const candidate = item as Partial<StoredConnectionConfig>;
    if (
      typeof candidate.id !== 'string' ||
      typeof candidate.name !== 'string' ||
      !isConnectionDriverId(candidate.driver)
    ) {
      invalidCount += 1;
      return [];
    }

    const settings = sanitizeConnectionSettings({
      driver: candidate.driver,
      settings: candidate.settings,
    });
    if (!settings) {
      invalidCount += 1;
      return [];
    }

    return [
      {
        id: candidate.id,
        name: candidate.name,
        driver: candidate.driver,
        settings,
        activeSchemas: normalizeConnectionSchemaSelections(candidate.activeSchemas),
      } as StoredConnectionConfig,
    ];
  });

  return {
    connections,
    invalidCount,
  };
}

export function buildStoredConnectionConfig(
  connectionId: string,
  draft: ConnectionDraft,
  activeSchemas: readonly ConnectionSchemaSelection[] | undefined,
): StoredConnectionConfig {
  const settings =
    draft.driver === 'trino'
      ? {
          ...draft.settings,
          headers: undefined,
        }
      : draft.settings;

  return {
    id: connectionId,
    name: draft.name,
    driver: draft.driver,
    settings,
    activeSchemas: normalizeConnectionSchemaSelections(activeSchemas),
  } as StoredConnectionConfig;
}
