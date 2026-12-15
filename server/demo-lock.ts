/*
 * The demo is read-only (ui-kit README → "Demo mode"): visitors of the public demo share one login,
 * and the public status pages need none, so nobody may store, change or delete anything.
 *
 * Deny by default: server/app.ts refuses every request that is not listed here, before any route
 * runs. A route added later is locked without further work.
 */

export type DemoWrite = { method: string; /** As registered in Hono, with ":id". */ path: string; why: string };

/** The only writing requests the demo answers. Each one has to say why it changes nothing. */
export const DEMO_ALLOWED_WRITES: readonly DemoWrite[] = [
  { method: 'POST', path: '/api/auth/login', why: "Starts the visitor's own session. The login limit applies as always." },
  { method: 'POST', path: '/api/auth/logout', why: "Ends the visitor's own session, no other one." },
  { method: 'POST', path: '/api/monitors/test', why: 'Runs the invented checker once and returns the result. Nothing is stored.' },
  { method: 'POST', path: '/api/monitors/:id/check-now', why: 'In the demo it returns an invented result and records no heartbeat (server/app.ts).' },
];

/** Paths that write with every method: cronjobs call push URLs with GET too. */
const WRITES_WITH_ANY_METHOD = ['/api/push/'];

const READING_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const allowed = DEMO_ALLOWED_WRITES.map(({ method, path }) => ({ method, pattern: new RegExp(`^${path.replace(/:[^/]+/g, '[^/]+')}$`) }));

/** True when the demo refuses this request. `path` is the one Hono routes on (c.req.path). */
export function lockedInDemo(method: string, path: string): boolean {
  if (WRITES_WITH_ANY_METHOD.some((prefix) => path.startsWith(prefix))) return true;
  if (READING_METHODS.has(method)) return false;
  return !allowed.some((entry) => entry.method === method && entry.pattern.test(path));
}
