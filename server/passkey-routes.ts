import { createHash } from 'node:crypto';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { DEMO_LOCKED } from './demo.ts';
import { HttpError, type AppEnv, type Ctx } from './app.ts';
import { CSRF_COOKIE, CSRF_TTL_S, newCsrfToken, type AuthService, type Session, type SessionOptions } from './auth.ts';
import type { Config } from './config.ts';
import { clean } from './format.ts';
import { log } from './log.ts';
import { PASSKEY_NAME_MAX, PasskeyError, type ChallengeStore, type PasskeyService, type RelyingParty } from './passkeys.ts';

/**
 * The passkey paths of PK95 Core's UI kit (ui-kit/README.md → Passkeys), for the own interface:
 * login with a passkey, and on /account the list to add and remove them. Without PK95_UI_URL
 * (https), and under PK95 Core, every one of them answers 404.
 */

export const PASSKEYS_UNAVAILABLE = 'Passkeys sind hier nicht eingerichtet: Die App braucht dafür ihre Adresse mit HTTPS (PK95_UI_URL).';
const MAX_PASSKEY_BODY_BYTES = 64 * 1024;

type Deps = {
  config: Config;
  auth: AuthService;
  passkeys: PasskeyService;
  challenges: ChallengeStore;
  assertJsonSameOrigin: (c: Ctx, requireJson?: boolean) => void;
  assertCsrf: (c: Ctx) => void;
  cookieSession: (c: Ctx) => Session | null;
  startSession: (c: Ctx, userId: string, options: SessionOptions) => void;
  reserveAttempt: (c: Ctx, scope: string) => () => void;
  checkPassword: <T>(c: Ctx, scope: string, verify: () => Promise<T>) => Promise<{ result: T; refund: () => void }>;
  clientIp: (c: Ctx) => string;
};

const credentialSchema = z.object({ id: z.string().min(1).max(2048), response: z.object({}).passthrough() }).passthrough();
const loginSchema = z.object({ credential: credentialSchema, remember: z.boolean().optional() });
const registerSchema = z.object({ name: z.string(), credential: credentialSchema });
const confirmSchema = z.object({ password: z.string().max(1024) });

export function isPasskeyPath(path: string): boolean {
  return path === '/login/passkey' || path.startsWith('/login/passkey/') || path.startsWith('/account/');
}

/** A wrong body is an invalid passkey to the page (422), not a form with fields. */
async function readJson<T extends z.ZodType>(c: Ctx, schema: T, message: string): Promise<z.output<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(422, message);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError(422, message);
  return parsed.data;
}

/** The browser's login challenge is bound to its CSRF cookie, the one value it has before signing in. */
const loginKey = (csrf: string): string => `login:${createHash('sha256').update(csrf).digest('hex')}`;
const registerKey = (session: Session): string => `register:${session.tokenHash}`;

export function registerPasskeyRoutes(app: Hono<AppEnv>, deps: Deps): void {
  const { config, auth, passkeys, challenges } = deps;
  const relyingParty = (): RelyingParty => {
    const ui = config.uiUrl as { origin: string; rpId: string };
    return { origin: ui.origin, rpId: ui.rpId, name: 'PK95 Uptime' };
  };

  app.use('*', async (c, next) => {
    const path = c.req.path;
    if (!isPasskeyPath(path)) return next();
    if (config.core) throw new HttpError(404, 'Diese Instanz wird über PK95 Core verwaltet');
    if (!config.uiUrl && !config.demo) throw new HttpError(404, PASSKEYS_UNAVAILABLE);
    const method = c.req.method;
    if (method !== 'GET' && method !== 'HEAD') {
      deps.assertJsonSameOrigin(c, method !== 'DELETE');
      deps.assertCsrf(c);
    }
    if (path.startsWith('/account/')) {
      const session = deps.cookieSession(c);
      if (!session) throw new HttpError(401, 'Bitte zuerst anmelden');
      c.set('session', session);
    }
    // Demo mode: the list shows none, and the options for a new or existing passkey are refused too.
    // Writing requests do not get here (server/demo-lock.ts).
    if (config.demo) {
      c.header('Cache-Control', 'no-store');
      if (method === 'GET' && path === '/account/passkeys') return c.json([]);
      throw new HttpError(403, DEMO_LOCKED);
    }
    await next();
    c.header('Cache-Control', 'no-store');
  });

  const limit = bodyLimit({
    maxSize: MAX_PASSKEY_BODY_BYTES,
    onError: () => {
      throw new HttpError(413, 'Die Anfrage ist zu groß');
    },
  });
  app.use('*', (c, next) => (isPasskeyPath(c.req.path) ? limit(c, next) : next()));

  /** Adding and removing need the password confirmed in the last 15 minutes. */
  const requireConfirmed = (c: Ctx): Session => {
    const session = c.get('session');
    if (!auth.passwordConfirmedRecently(session)) throw new HttpError(423, 'Bitte bestätige zuerst dein Passwort.');
    return session;
  };

  // ── Login ────────────────────────────────────────────────────────────

  app.get('/login/passkey/options', async (c) => {
    let csrf = getCookie(c, CSRF_COOKIE);
    if (!csrf || csrf.length < 32) {
      csrf = newCsrfToken();
      setCookie(c, CSRF_COOKIE, csrf, { httpOnly: true, sameSite: 'Strict', secure: config.secureCookies, path: '/', maxAge: CSRF_TTL_S });
    }
    const options = await passkeys.authenticationOptions(relyingParty());
    challenges.put(loginKey(csrf), options.challenge);
    return c.json({ options });
  });

  app.post('/login/passkey', async (c) => {
    const refund = deps.reserveAttempt(c, 'login');
    const input = await readJson(c, loginSchema, 'Der Passkey ließ sich nicht prüfen. Bitte versuche es noch einmal.');
    const challenge = challenges.take(loginKey(getCookie(c, CSRF_COOKIE) as string));
    if (!challenge) throw new HttpError(422, 'Die Anmeldung mit Passkey ist abgelaufen. Bitte versuche es noch einmal.');
    let userId: string;
    try {
      userId = await passkeys.authenticate(relyingParty(), input.credential as unknown as AuthenticationResponseJSON, challenge);
    } catch (err) {
      if (!(err instanceof PasskeyError)) throw err;
      // The address that counts for the rate limit. Never the credential or the challenge.
      log.warn(`Anmeldung mit Passkey fehlgeschlagen von ${clean(deps.clientIp(c), 64)}`);
      throw new HttpError(422, err.message);
    }
    refund();
    deps.startSession(c, userId, { persistent: input.remember === true, passwordConfirmed: false });
    return c.json({ redirect: '/' });
  });

  // ── /account ─────────────────────────────────────────────────────────

  app.get('/account/passkeys', (c) => c.json(passkeys.list(c.get('session').userId)));

  app.get('/account/passkeys/options', async (c) => {
    const session = requireConfirmed(c);
    const options = await passkeys.registrationOptions(relyingParty(), session.userId, session.username);
    challenges.put(registerKey(session), options.challenge);
    return c.json({ options });
  });

  app.post('/account/passkeys', async (c) => {
    const session = requireConfirmed(c);
    const input = await readJson(c, registerSchema, 'Der Passkey ließ sich nicht anlegen. Bitte versuche es noch einmal.');
    const name = input.name.trim();
    if (name.length < 1 || name.length > PASSKEY_NAME_MAX) throw new HttpError(422, `Bitte gib einen Namen mit 1 bis ${PASSKEY_NAME_MAX} Zeichen an.`);
    const challenge = challenges.take(registerKey(session));
    if (!challenge) throw new HttpError(422, 'Das Anlegen ist abgelaufen. Bitte versuche es noch einmal.');
    try {
      const item = await passkeys.register(relyingParty(), session.userId, name, input.credential as unknown as RegistrationResponseJSON, challenge);
      return c.json(item, 201);
    } catch (err) {
      if (err instanceof PasskeyError) throw new HttpError(422, err.message);
      throw err;
    }
  });

  app.delete('/account/passkeys/:id', (c) => {
    const session = requireConfirmed(c);
    if (!passkeys.delete(session.userId, c.req.param('id'))) throw new HttpError(404, 'Diesen Passkey gibt es nicht.');
    return c.body(null, 204);
  });

  app.post('/account/confirm', async (c) => {
    const session = c.get('session');
    const input = await readJson(c, confirmSchema, 'Das Passwort ist falsch.');
    const { result: correct, refund } = await deps.checkPassword(c, 'confirm', () => auth.verifyCurrentPassword(session.userId, input.password));
    if (!correct) throw new HttpError(422, 'Das Passwort ist falsch.');
    refund();
    auth.confirmPassword(session.tokenHash);
    return c.body(null, 204);
  });

  // Unknown paths below them; "/account" itself is a page of the interface.
  app.all('*', (c, next) => {
    if (!isPasskeyPath(c.req.path)) return next();
    throw new HttpError(404, 'Diese Route gibt es nicht');
  });
}
