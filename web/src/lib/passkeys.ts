import { browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { getCsrfToken, reportDemoLocked } from './http.ts';

/*
 * Passkeys of the standalone interface, ported 1:1 from PK95 Core's UI kit (ui-kit/src/passkeys.js):
 * the same paths, texts and error handling. The server holds the challenge and checks the answer.
 */

export const PASSKEY_PATHS = {
  loginOptions: '/login/passkey/options',
  login: '/login/passkey',
  list: '/account/passkeys',
  registerOptions: '/account/passkeys/options',
  confirm: '/account/confirm',
} as const;

export class PasskeyHttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function passkeyRequest<T = Record<string, unknown>>(method: string, url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      'X-CSRF-Token': getCsrfToken(),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    reportDemoLocked(response.status, data?.error);
    throw new PasskeyHttpError(response.status, data?.error ?? '');
  }
  return data;
}

/** Passkeys need HTTPS (or localhost) and a browser that has them. */
export const passkeysUsable = (): boolean => window.isSecureContext && browserSupportsWebAuthn();

/** Closed, timed out or replaced by another request: the user knows, no message needed. */
export const passkeyCancelled = (e: unknown): boolean => {
  const error = e as { name?: string; code?: string } | null;
  return ['NotAllowedError', 'AbortError'].includes(error?.name ?? '') || error?.code === 'ERROR_CEREMONY_ABORTED';
};

export function explainPasskeyError(e: unknown, rejected: string): string {
  const error = e as { name?: string; code?: string } | null;
  if (error?.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' || error?.name === 'InvalidStateError') return 'Auf diesem Gerät gibt es schon einen Passkey für dein Konto.';
  if (!(e instanceof PasskeyHttpError)) return 'Das hat nicht geklappt. Bitte versuche es noch einmal.';
  // A 403 with a reason is a refusal the user should read.
  if (e.status === 403 && e.message) return e.message;
  if (e.status === 401 || e.status === 403) return 'Die Sitzung ist abgelaufen. Bitte lade die Seite neu.';
  if (e.status === 429) return 'Zu viele Versuche. Bitte warte einen Moment.';
  return e.status === 422 ? e.message || rejected : 'Die App hat nicht richtig geantwortet. Bitte versuche es noch einmal.';
}

export const passkeyStamp = (seconds: number): string =>
  seconds ? new Date(seconds * 1000).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

export type PasskeyItem = { id: string; name: string; authenticator: string; created_at: number; last_used_at: number };

export function describePasskey(p: PasskeyItem): string {
  return [p.authenticator, p.created_at ? 'angelegt ' + passkeyStamp(p.created_at) : '', p.last_used_at ? 'zuletzt benutzt ' + passkeyStamp(p.last_used_at) : 'noch nicht benutzt']
    .filter(Boolean)
    .join(' · ');
}
