import type { ApiError } from '../../../shared/api.ts';

/** A failed request: `status` is 0 when the server could not be reached at all. */
export class ApiFailure extends Error {
  status: number;
  fields: Record<string, string>;

  constructor(status: number, message: string, fields: Record<string, string> = {}) {
    super(message);
    this.name = 'ApiFailure';
    this.status = status;
    this.fields = fields;
  }
}

type RequestOptions = { body?: unknown; signal?: AbortSignal };

let onUnauthorized: (() => void) | null = null;
let onDemoLocked: ((message: string) => void) | null = null;

/** The answer of the demo to a locked action (ui-kit README → "Demo mode"): 403 with this text. */
export const DEMO_LOCKED = 'In der Demo nicht möglich.';

/** True for the demo's 403: the page has shown it as a toast already, no second message needed. */
export function isDemoLocked(cause: unknown): boolean {
  return cause instanceof Error && 'status' in cause && cause.status === 403 && cause.message === DEMO_LOCKED;
}

/** The admin app registers this so a locked action in the demo shows a toast. */
export function setDemoLockedHandler(handler: ((message: string) => void) | null): void {
  onDemoLocked = handler;
}

/** Called by every client of the app's API when an answer is the demo's 403. */
export function reportDemoLocked(status: number, message: string | undefined): void {
  if (status === 403 && message === DEMO_LOCKED) onDemoLocked?.(message);
}
let csrfToken: string | null = null;

/** The CSRF token of GET /api/auth/state, sent as X-CSRF-Token on every change. */
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function getCsrfToken(): string {
  return csrfToken ?? '';
}

async function refreshCsrfToken(): Promise<void> {
  const response = await fetch('/api/auth/state', { credentials: 'same-origin' });
  if (response.ok) csrfToken = ((await response.json()) as { csrfToken: string | null }).csrfToken;
}

/** The admin app registers this so an expired session returns to the login screen. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

export async function request<T>(method: string, path: string, options: RequestOptions = {}, retried = false): Promise<T> {
  const isRead = method === 'GET';
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      signal: options.signal,
      // The server requires the content type on every mutating request, even without a body.
      headers: isRead ? undefined : { 'Content-Type': 'application/json', ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}) },
      body: isRead ? undefined : JSON.stringify(options.body ?? {}),
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    throw new ApiFailure(0, 'Der Server ist gerade nicht erreichbar');
  }

  if (response.ok) return (await response.json()) as T;

  let error: ApiError | null = null;
  try {
    error = (await response.json()) as ApiError;
  } catch {
    // A proxy error page, for example. The generic message below covers it.
  }
  // The token went stale (cookie cleared, another tab): fetch it again and try once more.
  if (response.status === 403 && error?.code === 'csrf' && !retried) {
    await refreshCsrfToken().catch(() => undefined);
    return request<T>(method, path, options, true);
  }
  if (response.status === 401 && !path.startsWith('/api/auth/')) onUnauthorized?.();
  reportDemoLocked(response.status, error?.error);
  throw new ApiFailure(response.status, error?.error ?? `Anfrage fehlgeschlagen (${response.status})`, error?.fields);
}

export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : 'Unbekannter Fehler';
}
