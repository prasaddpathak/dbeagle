import * as net from 'node:net';
import * as tls from 'node:tls';

import type { Client } from 'vertica-nodejs';

import { CANCEL_GRACE_MS, settlesWithin } from '../deadlines';
import type { VerticaConnectionConfig } from './shared';

/**
 * How often a statement that has not ended yet is asked to stop again. The server ignores a request that
 * arrives before it has picked the statement up, and one request ends only one statement of a script.
 */
const CANCEL_RETRY_MS = 250;

const SSL_REQUEST_CODE = 80_877_103;
const CANCEL_REQUEST_CODE = 80_877_102;

export function getVerticaTlsMode(config: VerticaConnectionConfig): 'disable' | 'require' | 'verify-full' {
  if (!config.settings.ssl) {
    return 'disable';
  }

  return (config.settings.verifyServerCertificate ?? true) ? 'verify-full' : 'require';
}

/** The library's own view of a session: what is running, and the key that may cancel it. */
interface BusyClient {
  readonly activeQuery?: unknown;
  readonly processID?: number | null;
  readonly secretKey?: number | null;
  readonly connection: {
    readonly stream?: { readonly remoteAddress?: string; readonly remotePort?: number; resume?(): void };
    once?(event: string, listener: () => void): void;
  };
}

export function isRunningStatement(client: Client): boolean {
  return Boolean((client as unknown as BusyClient).activeQuery);
}

/**
 * Stops the statement running on this client's session, and no other: the request names the session by the
 * process id and secret key the server gave it. The caller must discard the session afterwards, since a
 * request still on its way could otherwise hit the session's next statement. Gives up after CANCEL_GRACE_MS.
 */
export async function cancelRunningStatement(client: Client, config: VerticaConnectionConfig): Promise<void> {
  const { processID, secretKey, connection } = client as unknown as BusyClient;
  const stream = connection.stream;
  if (typeof processID !== 'number' || typeof secretKey !== 'number' || !stream?.remotePort || !connection.once) {
    return;
  }

  const ended = new Promise<void>((resolve) => {
    connection.once?.('readyForQuery', resolve);
    connection.once?.('end', resolve);
  });
  let finished = false;
  void ended.then(() => { finished = true; });
  // A stream paused for backpressure would never deliver the server's answer.
  stream.resume?.();

  const deadline = Date.now() + CANCEL_GRACE_MS;
  // The session's own address, so that a name with several servers cannot send the request elsewhere.
  const target = { host: stream.remoteAddress ?? config.settings.host, port: stream.remotePort };
  while (!finished && Date.now() < deadline) {
    const round = sendCancelRequest(target, config, processID, secretKey, deadline - Date.now())
      .then(() => settlesWithin(ended, CANCEL_RETRY_MS));
    await settlesWithin(Promise.race([ended, round]), deadline - Date.now());
  }
}

/** One cancel request on its own connection, secured like the session's. Never rejects. */
export function sendCancelRequest(
  target: { readonly host: string; readonly port: number },
  config: VerticaConnectionConfig,
  processID: number,
  secretKey: number,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    const socket = net.connect(target.port, target.host);
    let secured: tls.TLSSocket | undefined;
    const finish = () => {
      clearTimeout(timer);
      secured?.destroy();
      socket.destroy();
      resolve();
    };
    const timer = setTimeout(finish, Math.max(timeoutMs, 0));
    // The server closes the connection once it has acted on the request.
    const send = (transport: net.Socket) => {
      transport.on('data', () => undefined);
      transport.once('end', finish);
      transport.write(Buffer.from(Int32Array.of(16, CANCEL_REQUEST_CODE, processID, secretKey).buffer).swap32());
    };

    socket.on('error', finish);
    socket.once('close', finish);
    socket.once('connect', () => {
      const tlsMode = getVerticaTlsMode(config);
      if (tlsMode === 'disable') {
        send(socket);
        return;
      }

      socket.write(Buffer.from(Int32Array.of(8, SSL_REQUEST_CODE).buffer).swap32());
      socket.once('data', (answer) => {
        // Never fall back to plain text: the key would travel unprotected.
        if (answer.toString('latin1') !== 'S') {
          finish();
          return;
        }

        secured = tls.connect(tlsMode === 'require'
          ? { socket, rejectUnauthorized: false, checkServerIdentity: () => undefined }
          : { socket, rejectUnauthorized: true, host: config.settings.host });
        secured.on('error', finish);
        secured.once('secureConnect', () => send(secured!));
      });
    });
  });
}
