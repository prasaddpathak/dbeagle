import type { ConnectionConfig, DatabaseConnection } from '../interfaces';

export type TrinoConnectionConfig = Extract<ConnectionConfig, { readonly driver: 'trino' }>;
export type TrinoDatabaseConnection = DatabaseConnection & {
  readonly driver: 'trino';
  readonly config: TrinoConnectionConfig;
};

export function requireTrinoConnectionConfig(config: ConnectionConfig): TrinoConnectionConfig {
  if (config.driver !== 'trino') {
    throw new Error(`Expected a Trino connection config, received '${config.driver}'.`);
  }

  return config;
}

export function requireTrinoDatabaseConnection(connection: DatabaseConnection): TrinoDatabaseConnection {
  if (connection.driver !== 'trino' || connection.config.driver !== 'trino') {
    throw new Error(`Expected a Trino runtime connection, received '${connection.driver}'.`);
  }

  return connection as TrinoDatabaseConnection;
}
