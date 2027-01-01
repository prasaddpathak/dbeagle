import type { FieldPacket, Query } from 'mysql2';

import type { QueryRow } from '../interfaces';

interface PausableConnection {
  pause(): void;
  resume(): void;
}

/**
 * The rows of one streaming query, cut into pages as mysql2 parses them. A page is handed over once one
 * further row (or the end) shows whether it is the last. The socket is paused while about two pages wait.
 */
export class MySqlRowPages {
  fields: readonly FieldPacket[] | undefined;
  private rows: QueryRow[] = [];
  private ended = false;
  private paused = false;
  private discarding = false;
  private failure: Error | undefined;
  private wake: (() => void) | undefined;

  constructor(
    query: Query,
    private readonly connection: PausableConnection,
    private readonly pageSize: number,
    onEnd: () => void,
  ) {
    // mysql2 declares one packet here but emits the whole list.
    query.on('fields', (fields: unknown) => {
      this.fields ??= fields as readonly FieldPacket[] | undefined;
    });
    query.on('result', (row) => {
      // A statement without a result set reports its status here, as an object rather than a row.
      if (!Array.isArray(row) || this.discarding) {
        return;
      }
      this.rows.push(row);
      if (this.rows.length > pageSize) {
        this.notify();
        if (!this.paused && this.rows.length > 2 * pageSize) {
          this.paused = true;
          connection.pause();
        }
      }
    });
    query.on('error', (error) => this.fail(error));
    query.on('end', () => {
      this.ended = true;
      onEnd();
      this.notify();
    });
  }

  fail(error: Error): void {
    this.failure ??= error;
    this.notify();
  }

  /** Reads on without keeping rows, until the statement ends or fails. */
  async discard(): Promise<void> {
    this.discarding = true;
    this.rows = [];
    if (this.paused) {
      this.paused = false;
      this.connection.resume();
    }
    while (!this.failure && !this.ended) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  async take(): Promise<{ readonly rows: QueryRow[]; readonly isLast: boolean }> {
    while (!this.failure && !this.ended && this.rows.length <= this.pageSize) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    if (this.failure) {
      throw this.failure;
    }

    const rows = this.rows.splice(0, this.pageSize);
    if (this.paused && this.rows.length <= this.pageSize) {
      this.paused = false;
      // Parses what was held back at once, which may fill the queue and pause again.
      this.connection.resume();
    }

    return { rows, isLast: this.ended && this.rows.length === 0 };
  }

  private notify(): void {
    this.wake?.();
    this.wake = undefined;
  }
}
