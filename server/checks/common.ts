import { isIP } from 'node:net';
import type { CheckResult } from '../../shared/api.ts';
import { clean, formatSeconds } from '../format.ts';

/** A checker never throws. `signal` lets the scheduler stop it mid-flight. */
export type Checker<C> = (config: C, timeoutMs: number, signal?: AbortSignal) => Promise<CheckResult>;

export function failure(message: string, latencyMs: number | null = null, certExpiresAt: number | null = null): CheckResult {
  return { status: 'down', latencyMs, message: clean(message, 300), certExpiresAt };
}

export function timeoutMessage(timeoutMs: number): string {
  return `Zeitüberschreitung nach ${formatSeconds(timeoutMs)}`;
}

/** German text for a network error code, or null if the code is not a familiar one. */
export function netErrorText(code: string | undefined): string | null {
  switch (code) {
    case 'ECONNREFUSED':
      return 'Verbindung abgelehnt';
    case 'ENOTFOUND':
      return 'Host nicht gefunden';
    case 'EAI_AGAIN':
      return 'Namensauflösung vorübergehend fehlgeschlagen';
    case 'ECONNRESET':
      return 'Verbindung vom Gegenüber zurückgesetzt';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
    case 'ENETDOWN':
      return 'Host nicht erreichbar';
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return 'Zeitüberschreitung beim Verbindungsaufbau';
    case 'UND_ERR_HEADERS_TIMEOUT':
    case 'UND_ERR_BODY_TIMEOUT':
      return 'Zeitüberschreitung beim Warten auf die Antwort';
    case 'EPIPE':
    case 'ECONNABORTED':
    case 'UND_ERR_SOCKET':
      return 'Verbindung unerwartet geschlossen';
    case 'HPE_INVALID_CONSTANT':
    case 'HPE_INVALID_VERSION':
      return 'Ungültige HTTP-Antwort';
    case 'CERT_HAS_EXPIRED':
      return 'Zertifikat ist abgelaufen';
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return 'Zertifikat passt nicht zum Host';
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
      return 'Zertifikat ist nicht vertrauenswürdig';
    case 'EPROTO':
      return 'TLS-Verbindung fehlgeschlagen';
  }
  return code?.startsWith('ERR_SSL') ? 'TLS-Verbindung fehlgeschlagen' : null;
}

export function describeNetError(err: unknown): string {
  const known = netErrorText((err as NodeJS.ErrnoException | null)?.code);
  if (known) return known;
  const message = err instanceof Error ? err.message : String(err);
  return `Verbindungsfehler: ${clean(message, 150)}`;
}

/**
 * Runs a callback-style check with a deadline. `start` receives `finish` and returns a
 * cleanup function, which runs exactly once whichever way the check ends: normally, by
 * timeout or by abort. Anything `start` throws becomes a failed result.
 */
export function runWithDeadline(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  start: (finish: (result: CheckResult) => void) => () => void,
): Promise<CheckResult> {
  return new Promise((resolve) => {
    let done = false;
    let cleanup: (() => void) | null = null;

    const runCleanup = (): void => {
      try {
        cleanup?.();
      } catch {
        // Cleanup only destroys sockets; nothing useful can be done about a failure.
      }
      cleanup = null;
    };

    const finish = (result: CheckResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      runCleanup();
      resolve(result);
    };

    const onAbort = (): void => finish(failure('Prüfung abgebrochen'));
    const timer = setTimeout(() => finish(failure(timeoutMessage(timeoutMs))), timeoutMs);

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      cleanup = start(finish);
      if (done) runCleanup();
    } catch (err) {
      finish(failure(describeNetError(err)));
    }
  });
}

/**
 * A leading underscore is normal in DNS (_dmarc.example.com). A leading "-" is what must
 * stay out, because a command line could read it as an option.
 */
const HOSTNAME_PATTERN = /^[A-Za-z0-9_](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9.])?$/;

/** Hostname or IP. An IP literal starts with a hex digit or ":", so never with "-". */
export function isValidHost(host: string): boolean {
  return isIP(host) !== 0 || HOSTNAME_PATTERN.test(host);
}
