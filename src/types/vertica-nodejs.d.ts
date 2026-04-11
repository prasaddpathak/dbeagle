declare module 'vertica-nodejs' {
  import { EventEmitter } from 'node:events';

  export interface VerticaField {
    readonly name: string;
    readonly dataTypeID?: number;
    readonly format?: string;
  }

  export interface VerticaQueryResult<Row = unknown> {
    readonly rows: Row[];
    readonly fields: VerticaField[];
    readonly command?: string;
  }

  export interface VerticaQueryConfig {
    readonly text?: string;
    readonly values?: readonly unknown[];
    readonly rowMode?: 'array';
  }

  export class Query<Row = unknown> extends EventEmitter {
    constructor(
      config: VerticaQueryConfig,
      values?: readonly unknown[],
      callback?: (error: Error | null, result: VerticaQueryResult<Row>) => void,
    );
  }

  export class Client extends EventEmitter {
    readonly processID?: number;
    readonly secretKey?: number;
    readonly connection: {
      readonly stream?: {
        pause?(): void;
        resume?(): void;
        destroy(error?: Error): void;
      };
    };

    constructor(config?: Record<string, unknown>);

    connect(callback?: (error?: Error) => void): Promise<void> | void;
    query<Row = unknown>(
      query: string | VerticaQueryConfig,
      values?: readonly unknown[] | ((error: Error | null, result: VerticaQueryResult<Row>) => void),
      callback?: (error: Error | null, result: VerticaQueryResult<Row>) => void,
    ): Promise<VerticaQueryResult<Row> | readonly VerticaQueryResult<Row>[]>;
    query<Row = unknown>(query: Query<Row>): Query<Row>;
    end(callback?: () => void): Promise<void> | void;
  }

  export class DatabaseError extends Error {
    readonly code?: string;
    readonly detail?: string;
    readonly hint?: string;
    readonly position?: string;
  }
}
