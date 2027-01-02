import { EventEmitter } from 'node:events';

import type { Connection, FieldDef, Submittable } from 'pg';

import { POSTGRES_TYPES } from './types';

export interface CursorResult {
  /** Empty for a statement that returns no rows, and until the server has described them. */
  readonly fields: readonly FieldDef[];
}

type Row = unknown[];
type ReadCallback = (error: Error | undefined, rows: Row[], result: CursorResult) => void;

/** Sent by `pg` for COPY; missing from its type declarations. */
type CopyConnection = Connection & { sendCopyFail?(reason: string): void };

let portals = 0;

/**
 * Runs one statement and reads its rows in parts, as a query object of `pg`'s public `Submittable` kind.
 *
 * Rows go to the `row` listeners as they arrive and are then forgotten; only without a listener are they
 * collected for the callback of `read`. That is what the `pg-cursor` package has no option for: it keeps every
 * row of a read until its end, hundreds of MB where wide rows arrive late.
 */
export class PostgresCursor extends EventEmitter<{ row: [row: Row, result: CursorResult] }> implements Submittable {
  private readonly portal = `dbeagle_${++portals}`;
  private connection: Connection | undefined;
  private parsers: ((value: string) => unknown)[] = [];
  private result: CursorResult = { fields: [] };
  private rows: Row[] = [];
  private reading: { readonly size: number; readonly callback: ReadCallback } | undefined;
  private closing: (() => void)[] = [];
  private failure: Error | undefined;
  /** `ending` once the portal is closed or has failed and the server was asked to report that it is ready. */
  private state: 'open' | 'ending' | 'done' = 'open';

  constructor(
    private readonly text: string,
    private readonly values: readonly unknown[] = [],
  ) {
    super();
  }

  /** One read at a time. Fewer rows than asked for means that there are no more. */
  read(size: number, callback: ReadCallback): void {
    if (this.reading) {
      throw new Error('The PostgreSQL cursor is already reading.');
    }

    if (this.failure || this.state !== 'open') {
      setImmediate(callback, this.failure, [], this.result);
      return;
    }

    this.reading = { size, callback };
    if (this.connection) {
      this.execute();
    }
  }

  /** Settles when the connection can run the next query. */
  close(): Promise<void> {
    if (!this.connection || this.state === 'done') {
      return Promise.resolve();
    }

    const closed = new Promise<void>((resolve) => {
      this.closing.push(resolve);
    });
    this.end();
    return closed;
  }

  /** Stops reading the socket; bytes already read are still delivered. */
  pause(): void {
    this.connection?.stream.pause();
  }

  resume(): void {
    this.connection?.stream.resume();
  }

  // `pg` calls everything below.

  submit(connection: Connection): void {
    this.connection = connection;
    connection.parse({ name: '', text: this.text, types: [] }, true);
    connection.bind({
      portal: this.portal,
      values: this.values.map((value) => (value === null || value === undefined ? null : String(value))),
    }, true);
    connection.describe({ type: 'P', name: this.portal }, true);
    if (this.reading) {
      this.execute();
    } else {
      connection.flush();
    }
  }

  handleRowDescription(message: { readonly fields: FieldDef[] }): void {
    this.result = { fields: message.fields };
    this.parsers = message.fields.map((field) => POSTGRES_TYPES.getTypeParser(field.dataTypeID, 'text') as (value: string) => unknown);
  }

  handleDataRow(message: { readonly fields: readonly (string | null)[] }): void {
    const { fields } = message;
    const row: Row = new Array(fields.length);
    for (let index = 0; index < fields.length; index += 1) {
      const value = fields[index];
      if (value === null) {
        row[index] = null;
        continue;
      }
      try {
        row[index] = this.parsers[index]!(value);
      } catch {
        // This callback runs on the socket event path: a parser that throws
        // here (malformed JSON in a json column, an exotic timestamp) escapes
        // every promise guard and terminates the whole runtime. Keep the raw
        // text — it is exactly what the wire carried.
        row[index] = value;
      }
    }
    if (!this.emit('row', row, this.result)) {
      this.rows.push(row);
    }
  }

  handlePortalSuspended(): void {
    this.settle();
  }

  handleCommandComplete(): void {
    // A portal left open can keep tables locked.
    this.end();
  }

  handleEmptyQuery(): void {
    this.end();
  }

  handleReadyForQuery(): void {
    this.state = 'done';
    this.settle();
    for (const resolve of this.closing.splice(0)) {
      resolve();
    }
  }

  handleError(error: Error): void {
    if (this.state === 'done') {
      return;
    }

    this.failure ??= error;
    // After an error `pg` forgets the query and no longer tells it when the connection is ready again.
    this.connection?.once('readyForQuery', () => this.handleReadyForQuery());
    // The server ignores everything after an error until this. Once ending, it has been sent.
    if (this.state === 'open') {
      this.state = 'ending';
      this.connection?.sync();
    }
    this.settle();
  }

  handleCopyInResponse(connection: CopyConnection): void {
    connection.sendCopyFail?.('COPY from the client is not supported.');
  }

  handleCopyData(): void {
    this.failure ??= new Error('COPY to the client is not supported. Use SELECT, then export the result.');
  }

  private execute(): void {
    this.connection!.execute({ portal: this.portal, rows: String(this.reading!.size) }, true);
    this.connection!.flush();
  }

  private end(): void {
    if (this.state === 'open') {
      this.state = 'ending';
      this.connection!.close({ type: 'P', name: this.portal }, true);
      this.connection!.sync();
    }
  }

  private settle(): void {
    const reading = this.reading;
    if (!reading) {
      return;
    }

    this.reading = undefined;
    reading.callback(this.failure, this.rows, this.result);
    this.rows = [];
  }
}
