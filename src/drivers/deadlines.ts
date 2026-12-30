/** Limits for waiting on a server that may never answer. None of them bounds a query that was not cancelled or timed out. */

/** How long a server has to react to a cancel request before its socket is destroyed. */
export const CANCEL_GRACE_MS = 2_000;
/** Longest a whole cancel request (connect, authenticate, cancel) may take on its side connection. */
export const CANCEL_REQUEST_DEADLINE_MS = 5_000;
/** Longest a cursor or connection may take to close cleanly. */
export const CLOSE_DEADLINE_MS = 1_000;
/** Longest a disconnect waits for checked-out connections before destroying them. */
export const DISCONNECT_GRACE_MS = 3_000;

/** Resolves true when the work settles (either way) within the limit. The work is never left unhandled. */
export function settlesWithin(work: PromiseLike<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const settled = () => {
      clearTimeout(timer);
      resolve(true);
    };
    work.then(settled, settled);
  });
}
