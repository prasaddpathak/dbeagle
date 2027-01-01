import type { FieldPacket, Query } from 'mysql2';

import type { QueryRow } from '../interfaces';
import { rowBytes } from '../postgres/batches';

/**
 * A page also ends at about this much row data. Wide rows in 100-row pages live long enough to swell the
 * heap and every buffer downstream: 10 MB pages cost some 200 MB more than these.
 */
export const PAGE_BYTES = 256 * 1024;

/** Roughly the row data a page holds on to. Numbers and nulls are left out: the row limit bounds those. */
export function rowWeight(row: QueryRow): number {
  let weight = 0;
  for (let index = 0; index < row.length; index += 1) {
    const value = row[index];
    if (typeof value === 'string') weight += value.length;
    else if (typeof value === 'object' && value !== null) weight += rowBytes([value]);
  }
  return weight;
}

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
  /** Rows not yet handed over: whole pages first, then the one being filled. */
  private full: Array<{ readonly rows: QueryRow[]; readonly bytes: number }> = [];
  private rows: QueryRow[] = [];
  private bytes = 0;
  private fullBytes = 0;
  private ended = false;
  private paused = false;
  private discarding = false;
  private failure: Error | undefined;
  private wake: (() => void) | undefined;

  constructor(
    query: Query,
    private readonly connection: PausableConnection,
    pageSize: number,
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
      this.bytes += rowWeight(row);
      if (this.full.length > 0) {
        this.notify();
        if (!this.paused && (this.full.length > 1 || this.fullBytes + this.bytes > 2 * PAGE_BYTES)) {
          this.paused = true;
          connection.pause();
        }
      }
      if (this.rows.length >= pageSize || this.bytes >= PAGE_BYTES) {
        this.closePage();
      }
    });
    query.on('error', (error) => this.fail(error));
    query.on('end', () => {
      this.ended = true;
      if (this.rows.length > 0) {
        this.closePage();
      }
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
    this.full = [];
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
    while (!this.failure && !this.ended && (this.full.length === 0 || (this.full.length === 1 && this.rows.length === 0))) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    if (this.failure) {
      throw this.failure;
    }

    const page = this.full.shift();
    this.fullBytes -= page?.bytes ?? 0;
    // Read on as soon as the next take could not be answered from what waits here.
    if (this.paused && (this.full.length === 0 || (this.full.length === 1 && this.rows.length === 0))) {
      this.paused = false;
      // Parses what was held back at once, which may fill the queue and pause again.
      this.connection.resume();
    }

    return { rows: page?.rows ?? [], isLast: this.ended && this.full.length === 0 && this.rows.length === 0 };
  }

  private closePage(): void {
    this.full.push({ rows: this.rows, bytes: this.bytes });
    this.fullBytes += this.bytes;
    this.rows = [];
    this.bytes = 0;
  }

  private notify(): void {
    this.wake?.();
    this.wake = undefined;
  }
}
