import { PAGE_BYTES, TARGET_BATCH_BYTES } from './batches';
import type { PostgresClientGuard } from './guard';
import type { toColumns } from './shared';

/** Once a page is ready, this many bytes of waiting rows leave the socket unread. */
export const MAX_QUEUED_BYTES = TARGET_BATCH_BYTES / 2;

/**
 * Rows between the cursor and the consumer. They are handed on while their read is still arriving, and TCP
 * holds the rest back while the consumer is behind, so a read of wide rows is never collected here whole.
 */
export class RowQueue {
  /** The columns, known from the first row on. */
  fields: Parameters<typeof toColumns>[0];
  /** Settles once the rows dropped after `close` are more than a read is meant to hold. */
  readonly overrun: Promise<void>;

  /** Kept as the pages to hand over, so that taking one does not shift all the rows behind it. */
  private pages: { readonly rows: (readonly unknown[])[]; bytes: number }[] = [];
  private count = 0;
  private bytes = 0;
  private paused = false;
  private closed = false;
  private dropped = 0;
  /** Of the read in flight: how many rows it asked for and how many have arrived. */
  private requested = 0;
  private received = 0;
  private reportOverrun: () => void = () => undefined;
  private waiter: (() => void) | undefined;

  constructor(
    private readonly pageSize: number,
    private readonly socket: Pick<PostgresClientGuard, 'pause' | 'resume'>,
  ) {
    this.overrun = new Promise((resolve) => {
      this.reportOverrun = resolve;
    });
  }

  get length(): number {
    return this.count;
  }

  /**
   * A page and the row after it can be handed on now. Near the end of a read they are awaited with it,
   * unless earlier reads brought them, so that the next read is on its way before the consumer starts.
   * A page that wide rows filled does not wait: a read of them may be shorter than one page of rows.
   */
  get ready(): boolean {
    return (this.pages.length > 1 && this.pages[0]!.bytes >= PAGE_BYTES)
      || this.count - this.received > this.pageSize
      || (this.count > this.pageSize && this.requested - this.received > this.pageSize);
  }

  /** Notes the size of the read about to be sent. */
  expect(rows: number): void {
    this.requested = rows;
    this.received = 0;
  }

  push(row: readonly unknown[], size: number): void {
    this.received += 1;
    if (this.closed) {
      this.dropped += size;
      if (this.dropped > TARGET_BATCH_BYTES) {
        this.reportOverrun();
      }
      return;
    }

    let page = this.pages.at(-1);
    if (!page || page.rows.length >= this.pageSize || page.bytes >= PAGE_BYTES) {
      page = { rows: [], bytes: 0 };
      this.pages.push(page);
    }
    page.rows.push(row);
    page.bytes += size;
    this.count += 1;
    this.bytes += size;
    // Paused only while the consumer has a page to take, which is what reads the socket again.
    if (!this.ready) {
      this.resume();
      return;
    }

    this.wake();
    if (!this.paused && this.bytes >= MAX_QUEUED_BYTES) {
      this.paused = true;
      this.socket.pause();
    }
  }

  take(): (readonly unknown[])[] {
    const page = this.pages.shift();
    if (!page) {
      return [];
    }

    this.count -= page.rows.length;
    this.bytes -= page.bytes;
    if (this.bytes < MAX_QUEUED_BYTES / 2 || !this.ready) {
      this.resume();
    }
    return page.rows;
  }

  /** Settles on the next `wake`: a page became ready or the read ended. */
  changed(): Promise<void> {
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  wake(): void {
    this.waiter?.();
    this.waiter = undefined;
  }

  /** Nothing more is handed on: waiting and arriving rows are dropped and the socket is read again. */
  close(): void {
    this.closed = true;
    this.pages = [];
    this.count = 0;
    this.bytes = 0;
    this.resume();
  }

  private resume(): void {
    if (this.paused) {
      this.paused = false;
      this.socket.resume();
    }
  }
}
