export type ConnectionDriverId = 'trino';

export interface ConnectionSchemaSelection {
  readonly catalog: string;
  readonly schema: string;
}

export interface StoredConnectionConfig {
  readonly id: string;
  readonly name: string;
  readonly driver: ConnectionDriverId;
  readonly host: string;
  readonly port: number;
  readonly catalog?: string;
  readonly schema?: string;
  readonly activeSchemas?: readonly ConnectionSchemaSelection[];
  readonly user?: string;
  readonly ssl: boolean;
  readonly properties?: Record<string, string>;
  readonly headers?: Record<string, string>;
  readonly timeoutSeconds?: number;
}

export interface ConnectionDraft {
  readonly name: string;
  readonly driver: ConnectionDriverId;
  readonly host: string;
  readonly port: number;
  readonly catalog?: string;
  readonly schema?: string;
  readonly activeSchemas?: readonly ConnectionSchemaSelection[];
  readonly user?: string;
  readonly password?: string;
  readonly ssl: boolean;
  readonly properties?: Record<string, string>;
  readonly headers?: Record<string, string>;
  readonly timeoutSeconds?: number;
}

export type ConnectionPasswordUpdate =
  | { readonly kind: 'preserve' }
  | { readonly kind: 'clear' }
  | { readonly kind: 'set'; readonly value: string };
