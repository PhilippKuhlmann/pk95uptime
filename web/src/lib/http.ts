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

/** The admin app registers this so an expired session returns to the login screen. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

export async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const isRead = method === 'GET';
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      signal: options.signal,
      // The server requires this header on every mutating request, even without a body.
      headers: isRead ? undefined : { 'Content-Type': 'application/json' },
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
  if (response.status === 401 && !path.startsWith('/api/auth/')) onUnauthorized?.();
  throw new ApiFailure(response.status, error?.error ?? `Anfrage fehlgeschlagen (${response.status})`, error?.fields);
}

export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : 'Unbekannter Fehler';
}
