import { DatabaseError } from 'pg';

import type { PostgresPoolClient } from './shared';

interface ClientInternals {
  readonly connection?: { readonly stream?: { destroy?(): void } };
  end?(): unknown;
}

/**
 * Ends a connection without waiting for the server. `pg` only documents `end`, which asks the server first and
 * so never finishes if that is silent; `connection.stream` is not public. Should it go away, `end` still makes
 * the client unusable. test/postgresCursor.test.ts checks that it is there.
 */
export function destroyPostgresSocket(client: unknown): void {
  const internals = client as ClientInternals;
  const stream = internals.connection?.stream;
  if (typeof stream?.destroy === 'function') {
    stream.destroy();
  } else {
    void Promise.resolve(internals.end?.()).catch(() => undefined);
  }
}

function connectionLostError(cause?: Error): Error {
  const detail = cause?.message ? ` (${cause.message})` : '';
  return new Error(`The connection to PostgreSQL was lost before the query finished${detail}. It was not retried.`);
}

/**
 * Owns a checked-out pool client. The pool stops listening for errors while a client is checked out,
 * so without this a dropped socket ends the Node process. Every wait goes through `run`, which settles
 * when the connection dies even if the driver library never calls back.
 */
export class PostgresClientGuard {
  private failure: Error | undefined;
  private abandoned = false;
  private readonly waiters = new Set<(error: Error) => void>();
  private readonly onError = (error: Error) => this.fail(connectionLostError(error));
  private readonly onEnd = () => this.fail(connectionLostError());

  constructor(readonly client: PostgresPoolClient) {
    client.on('error', this.onError);
    client.on('end', this.onEnd);
  }

  get broken(): boolean {
    return this.failure !== undefined;
  }

  /** Why the connection was lost, unless this side gave up on it. */
  get dropped(): Error | undefined {
    return this.abandoned ? undefined : this.failure;
  }

  run<T>(step: () => PromiseLike<T>): Promise<T> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }

    return new Promise<T>((resolve, reject) => {
      this.waiters.add(reject);
      step().then(
        (value) => {
          this.waiters.delete(reject);
          resolve(value);
        },
        (error: unknown) => {
          this.waiters.delete(reject);
          reject(error);
        },
      );
    });
  }

  /** A FATAL server error closes the session, sometimes before the socket reports it. */
  noteError(error: unknown): void {
    const severity = error instanceof DatabaseError ? (error as { readonly severity?: string }).severity : undefined;
    if (severity === 'FATAL' || severity === 'PANIC') {
      this.failure ??= error as Error;
    }
  }

  /** Stops waiting for the server: pending steps reject with `reason` and the socket is destroyed. */
  abandon(reason: Error): void {
    this.abandoned ||= !this.failure;
    this.fail(reason);
    destroyPostgresSocket(this.client);
  }

  /** Returns a healthy client to the pool; a broken one is released with the error so the pool discards it. */
  release(discard = false): void {
    this.client.release(this.failure ?? (discard ? new Error('Cancelled PostgreSQL session.') : undefined));
    this.client.removeListener('error', this.onError);
    this.client.removeListener('end', this.onEnd);
  }

  private fail(error: Error): void {
    if (this.failure) {
      return;
    }

    this.failure = error;
    for (const reject of this.waiters) {
      reject(error);
    }
    this.waiters.clear();
  }
}
