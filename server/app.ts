import { existsSync } from 'node:fs';
import { getConnInfo } from '@hono/node-server/conninfo';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { ApiError, AuthState, Channel, GroupRenameResult, MonitorDetail, MonitorInput, MonitorListItem, MonitorSummary, MonitorTestInput, StatusPageConfig, StatusPageInput } from '../shared/api.ts';
import { CSRF_COOKIE, CSRF_HEADER, CSRF_TTL_S, csrfMatches, newCsrfToken, SESSION_COOKIE, SESSION_TTL_MS, type AuthService, type Session, type SessionOptions } from './auth.ts';
import { ChannelValidationError, type ChannelStore } from './channels.ts';
import { runChecker } from './checks/index.ts';
import { DEMO_LOCKED } from './demo.ts';
import { lockedInDemo } from './demo-lock.ts';
import type { Checker } from './checks/common.ts';
import type { Config } from './config.ts';
import { APP_VERSION, bearerMatches, manifest } from './core.ts';
import type { MonitorConfig, TelegramChat } from '../shared/api.ts';
import type { BusEvent, EventBus } from './events.ts';
import { clean } from './format.ts';
import { log } from './log.ts';
import { emptyStatusBars, type MonitorRow, type MonitorStore } from './monitors.ts';
import { testMessage } from './notify/messages.ts';
import type { Notifier } from './notify/index.ts';
import { DeliveryError } from './notify/senders.ts';
import { InvalidTelegramToken } from './notify/telegram-chats.ts';
import { AttemptGuard, BusyError, RateLimiter, type LimitDecision } from './ratelimit.ts';
import type { Scheduler } from './scheduler.ts';
import {
  channelInputSchema,
  groupRenameSchema,
  historyRangeSchema,
  issuesToFields,
  loginSchema,
  monitorInputSchema,
  monitorTestSchema,
  passwordChangeSchema,
  setupSchema,
  STATUS_PAGE_SLUG,
  statusPageSchema,
  telegramChatsSchema,
} from './schemas.ts';
import { MAX_STATUS_PAGES, type StatusPageService } from './statuspage.ts';
import { registerPasskeyRoutes } from './passkey-routes.ts';
import { ChallengeStore, type PasskeyService } from './passkeys.ts';

const MAX_BODY_BYTES = 256 * 1024;
const SSE_MAX_QUEUE = 1000;
const PUSH_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_PUSH_MESSAGE = 200;
const MAX_REPORTED_LATENCY_MS = 3_600_000;

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // Motion writes inline style attributes while animating.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const PUBLIC_API_PATHS = new Set(['/api/health', '/api/public/status', '/api/auth/state', '/api/auth/setup', '/api/auth/login']);
const PUBLIC_STATUS_PREFIX = '/api/public/status/';
/** Own accounts are switched off while PK95 Core manages the instance. */
const CORE_BLOCKED_AUTH_PATHS = new Set(['/api/auth/setup', '/api/auth/login', '/api/auth/logout', '/api/auth/password']);
/** Pages of the web app that stay public in Core mode (same pattern as web/src/main.tsx). */
const PUBLIC_PAGE = /^\/status(?:\/[^/]+)?\/?$/;
/** Requests authenticated with Core's service token act as this session. */
const CORE_SESSION: Session = { tokenHash: 'pk95-core', userId: 'pk95-core', username: 'PK95 Core', renewed: false, persistent: false, passwordConfirmedAt: 0 };

export type AppDeps = {
  config: Config;
  monitors: MonitorStore;
  channels: ChannelStore;
  notifier: Notifier;
  scheduler: Scheduler;
  bus: EventBus;
  auth: AuthService;
  statusPage: StatusPageService;
  passkeys: PasskeyService;
  challenges?: ChallengeStore;
  attempts?: AttemptGuard;
  pushLimiter?: RateLimiter;
  check?: Checker<MonitorConfig>;
  now?: () => number;
  healthy?: () => boolean;
  sseKeepaliveMs?: number;
  /** Makes the database file consistent before PK95 Core backs it up. */
  checkpoint?: () => void;
};

export type AppEnv = { Variables: { session: Session } };
export type Ctx = Context<AppEnv>;

export class HttpError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422 | 423 | 429 | 502;
  readonly fields?: Record<string, string>;
  readonly retryAfterMs?: number;
  readonly code?: string;
  constructor(status: HttpError['status'], message: string, extra: { fields?: Record<string, string>; retryAfterMs?: number; code?: string } = {}) {
    super(message);
    this.status = status;
    this.fields = extra.fields;
    this.retryAfterMs = extra.retryAfterMs;
    this.code = extra.code;
  }
}

function notFound(what: string): HttpError {
  return new HttpError(404, `${what} wurde nicht gefunden`);
}

function fieldError(fields: Record<string, string>): HttpError {
  return new HttpError(400, 'Bitte die markierten Felder prüfen', { fields });
}

async function readBody<T extends z.ZodType>(c: Ctx, schema: T): Promise<z.output<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, 'Die Anfrage enthält kein gültiges JSON');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw fieldError(issuesToFields(parsed.error));
  return parsed.data;
}

/**
 * IPv4-mapped addresses count as IPv4; IPv6 clients are grouped by their /64 network,
 * because a single customer usually controls a whole one. Spellings of the same address
 * (case, leading zeros, zone) end up in the same bucket.
 */
export function normalizeIp(raw: string): string {
  const address = raw.trim().replace(/^::ffff:/i, '').replace(/%.*$/, '').toLowerCase();
  if (!address.includes(':')) return address;
  const [head = '', tail = ''] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  const network = groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, ''));
  return `${network.join(':')}::/64`;
}

/**
 * The large network behind a normalized address: IPv4 /16, IPv6 /32. Only used to share
 * the login queue fairly. It is deliberately coarse, because addresses are cheap inside a
 * block like that, and a client sharing one with an attacker merely waits its turn.
 */
export function networkOf(ip: string): string {
  const parts = ip.includes(':') ? ip.split(':') : ip.split('.');
  return ip.includes(':') ? `${parts[0]}:${parts[1]}::/32` : `${parts[0]}.${parts[1]}.0.0/16`;
}

function retryAfterText(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return minutes === 1 ? 'in 1 Minute' : `in ${minutes} Minuten`;
}

function rateLimited(decision: LimitDecision, message: string): HttpError {
  return new HttpError(429, message, { retryAfterMs: decision.retryAfterMs });
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const { config, monitors, channels, notifier, scheduler, bus, auth, statusPage } = deps;
  const now = deps.now ?? Date.now;
  const attempts = deps.attempts ?? new AttemptGuard({ now });
  const pushLimiter = deps.pushLimiter ?? new RateLimiter({ limit: 60, windowMs: 60_000, now });
  const check = deps.check ?? runChecker;
  const sseKeepaliveMs = deps.sseKeepaliveMs ?? 25_000;
  const publicOrigin = config.publicUrl ? new URL(config.publicUrl).origin : null;

  const app = new Hono<AppEnv>();

  // ── Helpers bound to the deployment's configuration ──────────────────

  const clientIp = (c: Ctx): string => {
    if (config.trustProxy) {
      // The rightmost entry is the one our own proxy added. Everything to its left
      // comes from the client and can say anything.
      const forwarded = c.req.header('x-forwarded-for')?.split(',').pop()?.trim();
      if (forwarded) return normalizeIp(forwarded);
    }
    try {
      return normalizeIp(getConnInfo(c).remote.address ?? 'unknown');
    } catch {
      return 'unknown';
    }
  };

  const baseUrl = (c: Ctx): string => config.publicUrl ?? new URL(c.req.url).origin;

  const startSession = (c: Ctx, userId: string, options: SessionOptions): void => {
    writeSessionCookie(c, auth.createSession(userId, options), options.persistent);
  };

  /** "Angemeldet bleiben": Max-Age of 30 days. Otherwise a session cookie that ends with the browser. */
  const writeSessionCookie = (c: Ctx, token: string, persistent: boolean): void => {
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: config.secureCookies,
      path: '/',
      ...(persistent ? { maxAge: Math.floor(SESSION_TTL_MS / 1000) } : {}),
    });
  };

  /** A cross-site form can only send a few content types, and a browser always names the origin of a cross-site fetch. */
  const assertJsonSameOrigin = (c: Ctx, requireJson = true): void => {
    const contentType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
    if (requireJson && contentType !== 'application/json') {
      throw new HttpError(415, 'Die Anfrage muss als application/json gesendet werden');
    }
    const origin = c.req.header('origin');
    if (origin !== undefined) {
      let allowed = false;
      try {
        const parsed = new URL(origin);
        allowed = parsed.origin === publicOrigin || parsed.origin === config.uiUrl?.origin || parsed.host === (c.req.header('host') ?? '').toLowerCase();
      } catch {
        allowed = false;
      }
      if (!allowed) throw new HttpError(403, 'Anfrage von fremder Herkunft abgelehnt');
    }
  };

  const assertCsrf = (c: Ctx): void => {
    if (!csrfMatches(c.req.header(CSRF_HEADER), getCookie(c, CSRF_COOKIE))) {
      throw new HttpError(403, 'Die Sitzung ist abgelaufen. Bitte die Seite neu laden.', { code: 'csrf' });
    }
  };

  /** The session of the cookie, extended and re-sent when renewed; null without one. */
  const cookieSession = (c: Ctx): Session | null => {
    const token = getCookie(c, SESSION_COOKIE);
    const session = token ? auth.authenticate(token) : null;
    if (token && session?.renewed) writeSessionCookie(c, token, session.persistent);
    return session;
  };

  const reserveAttempt = (c: Ctx, scope: string): (() => void) => {
    const reservation = attempts.reserve(scope, clientIp(c));
    if (!reservation.allowed) {
      throw rateLimited(reservation, `Zu viele Fehlversuche. Bitte ${retryAfterText(reservation.retryAfterMs)} erneut versuchen.`);
    }
    return reservation.refund;
  };

  /**
   * Reserves an attempt, then runs a password check. A check that never gave a verdict,
   * because the queue was full, costs the client nothing: otherwise an attack by others
   * would use up the budget of whoever tries to log in meanwhile.
   */
  const checkPassword = async <T>(c: Ctx, scope: string, verify: () => Promise<T>): Promise<{ result: T; refund: () => void }> => {
    const refund = reserveAttempt(c, scope);
    try {
      return { result: await verify(), refund };
    } catch (err) {
      refund();
      throw err;
    }
  };

  const requireMonitor = (c: Ctx): MonitorRow => {
    const row = monitors.get(c.req.param('id') as string);
    if (!row) throw notFound('Der Monitor');
    return row;
  };

  const requireChannelIds = (ids: string[]): void => {
    const fields: Record<string, string> = {};
    ids.forEach((id, index) => {
      if (!channels.exists(id)) fields[`channelIds.${index}`] = 'Dieser Kanal existiert nicht';
    });
    if (Object.keys(fields).length > 0) throw fieldError(fields);
  };

  const publishMonitor = (row: MonitorRow): void => {
    bus.publish({ event: 'monitor', data: monitors.summary(row, now()) });
  };

  const detail = (c: Ctx, row: MonitorRow): MonitorDetail => monitors.detail(row, now(), baseUrl(c));

  // ── Cross-cutting ────────────────────────────────────────────────────

  app.onError((err, c) => {
    if (err instanceof BusyError) {
      c.header('Retry-After', String(Math.ceil(err.retryAfterMs / 1000)));
      return c.json<ApiError>({ error: 'Der Server ist gerade ausgelastet. Bitte in ein paar Sekunden erneut versuchen.' }, 429);
    }
    if (err instanceof HttpError) {
      if (err.retryAfterMs !== undefined) c.header('Retry-After', String(Math.ceil(err.retryAfterMs / 1000)));
      const body: ApiError = { error: err.message };
      if (err.fields) body.fields = err.fields;
      if (err.code) body.code = err.code;
      return c.json(body, err.status);
    }
    if (err instanceof ChannelValidationError) {
      const body: ApiError = { error: 'Bitte die markierten Felder prüfen', fields: err.fields };
      return c.json(body, 400);
    }
    log.error(`${c.req.method} ${c.req.routePath} fehlgeschlagen`, err);
    return c.json<ApiError>({ error: 'Interner Serverfehler' }, 500);
  });

  app.use('*', async (c, next) => {
    await next();
    c.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin');
    c.header('X-Frame-Options', 'DENY');
  });

  app.use('/api/*', async (c, next) => {
    await next();
    if (!c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'no-store');
  });

  // Demo mode is read-only. Before every route, also /account, /login and /core, so that a new
  // one is locked by default. What stays open is listed in server/demo-lock.ts.
  if (config.demo) {
    app.use('*', async (c, next) => {
      if (lockedInDemo(c.req.method, c.req.path)) throw new HttpError(403, DEMO_LOCKED);
      return next();
    });
  }

  // CSRF: a cross-site form can only send a few content types, and a browser always
  // names the origin of a cross-site fetch.
  app.use('/api/*', async (c, next) => {
    const method = c.req.method;
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || c.req.path.startsWith('/api/push/')) {
      return next();
    }
    assertJsonSameOrigin(c);
    return next();
  });

  // Deny by default: only the allowlisted paths work without a session, so a route added
  // later cannot end up public by accident.
  app.use('/api/*', async (c, next) => {
    const path = c.req.path;
    const core = config.core;
    if (core && CORE_BLOCKED_AUTH_PATHS.has(path)) {
      throw new HttpError(403, 'Diese Instanz wird über PK95 Core verwaltet');
    }
    if (PUBLIC_API_PATHS.has(path) || path.startsWith(PUBLIC_STATUS_PREFIX) || path.startsWith('/api/push/')) return next();
    if (core) {
      // Core mode: only PK95 Core's service token, no cookie sessions.
      if (!bearerMatches(c.req.header('authorization'), core.token)) throw new HttpError(401, 'Diese Instanz wird über PK95 Core verwaltet');
      c.set('session', CORE_SESSION);
      return next();
    }
    const session = cookieSession(c);
    if (!session) throw new HttpError(401, 'Bitte zuerst anmelden');
    c.set('session', session);
    return next();
  });

  // CSRF token (own accounts only; Core's service token is no browser session). Push URLs are
  // called by cronjobs and carry their own secret.
  app.use('/api/*', async (c, next) => {
    const method = c.req.method;
    if (config.core || method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || c.req.path.startsWith('/api/push/')) return next();
    assertCsrf(c);
    return next();
  });

  app.use(
    '/api/*',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: () => {
        throw new HttpError(413, 'Die Anfrage ist zu groß');
      },
    }),
  );

  // ── Public ───────────────────────────────────────────────────────────

  const health = (c: Ctx, extra: Record<string, unknown> = {}): Response => {
    const ok = deps.healthy ? deps.healthy() : true;
    const schedulerRunning = scheduler.running;
    return c.json({ ok: ok && schedulerRunning, schedulerRunning, ...extra }, ok && schedulerRunning ? 200 : 503);
  };
  app.get('/api/health', (c) => health(c));

  app.get('/api/public/status', (c) => {
    c.header('Cache-Control', 'public, max-age=30');
    return c.json(statusPage.getPublic());
  });

  app.get('/api/public/status/:slug', (c) => {
    c.header('Cache-Control', 'public, max-age=30');
    const slug = c.req.param('slug').toLowerCase();
    // An address no page could have is answered like an unknown one, without a lookup.
    if (slug.length > 60 || !STATUS_PAGE_SLUG.test(slug)) return c.json({ enabled: false });
    return c.json(statusPage.getPublic(slug));
  });

  const handlePush = (c: Ctx): Response => {
    const token = c.req.param('token') as string;
    if (!PUSH_TOKEN_PATTERN.test(token)) throw notFound('Der Monitor');

    const decision = pushLimiter.consume(token);
    if (!decision.allowed) throw rateLimited(decision, 'Zu viele Anfragen für diesen Push-Monitor');

    const row = monitors.getByPushToken(token);
    if (!row) throw notFound('Der Monitor');

    const status = c.req.query('status') ?? 'up';
    if (status !== 'up' && status !== 'down') {
      throw new HttpError(400, 'status muss up oder down sein');
    }
    if (row.status === 'paused') return c.json({ ok: true, paused: true });

    const fallback = status === 'up' ? 'Signal empfangen' : 'Störung gemeldet';
    const message = clean(c.req.query('msg') ?? '', MAX_PUSH_MESSAGE) || fallback;
    const ping = Number(c.req.query('ping'));
    const latencyMs = c.req.query('ping') !== undefined && Number.isFinite(ping) && ping >= 0 ? Math.min(Math.round(ping), MAX_REPORTED_LATENCY_MS) : null;

    scheduler.recordPush(row.id, { status, message, latencyMs });
    return c.json({ ok: true });
  };
  app.get('/api/push/:token', handlePush);
  app.post('/api/push/:token', handlePush);

  // ── Auth ─────────────────────────────────────────────────────────────

  app.get('/api/auth/state', (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const username = token ? auth.peekUsername(token) : null;
    let csrfToken: string | null = null;
    if (!config.core) {
      csrfToken = getCookie(c, CSRF_COOKIE) ?? null;
      if (!csrfToken || csrfToken.length < 32) {
        csrfToken = newCsrfToken();
        setCookie(c, CSRF_COOKIE, csrfToken, { httpOnly: true, sameSite: 'Strict', secure: config.secureCookies, path: '/', maxAge: CSRF_TTL_S });
      }
    }
    return c.json<AuthState>({ setupRequired: !config.core && auth.setupRequired(), authenticated: username !== null, username, csrfToken, version: APP_VERSION, demo: config.demo });
  });

  app.post('/api/auth/setup', async (c) => {
    if (!auth.setupRequired()) throw new HttpError(403, 'Die Einrichtung ist bereits abgeschlossen');
    const input = await readBody(c, setupSchema);
    const refund = reserveAttempt(c, 'setup');
    if (!auth.checkSetupToken(input.setupToken)) throw new HttpError(401, 'Der Setup-Token ist ungültig');
    refund();

    const token = auth.consumeSetupToken() as string;
    let userId: string;
    try {
      userId = await auth.createAdmin(input.username, input.password);
    } catch (err) {
      auth.restoreSetupToken(token);
      throw err;
    }
    startSession(c, userId, { persistent: false, passwordConfirmed: true });
    log.info('Ersteinrichtung abgeschlossen');
    return c.json<AuthState>({ setupRequired: false, authenticated: true, username: input.username, csrfToken: getCookie(c, CSRF_COOKIE) ?? null, version: APP_VERSION, demo: config.demo });
  });

  app.post('/api/auth/login', async (c) => {
    const input = await readBody(c, loginSchema);
    const { result: userId, refund } = await checkPassword(c, 'login', () => auth.verifyLogin(input.username, input.password, networkOf(clientIp(c))));
    if (!userId) {
      // The address that counts for the rate limit. Never the username or the password.
      log.warn(`Anmeldung fehlgeschlagen von ${clean(clientIp(c), 64)}`);
      throw new HttpError(401, 'Benutzername oder Passwort ist falsch');
    }
    refund();
    startSession(c, userId, { persistent: input.remember === true, passwordConfirmed: true });
    return c.json<AuthState>({ setupRequired: false, authenticated: true, username: input.username, csrfToken: getCookie(c, CSRF_COOKIE) ?? null, version: APP_VERSION, demo: config.demo });
  });

  app.post('/api/auth/logout', (c) => {
    auth.deleteSession(c.get('session').tokenHash);
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure: config.secureCookies, sameSite: 'Strict', httpOnly: true });
    return c.json({ ok: true });
  });

  app.post('/api/auth/password', async (c) => {
    const input = await readBody(c, passwordChangeSchema);
    const session = c.get('session');
    const { result: correct, refund } = await checkPassword(c, 'password', () => auth.verifyCurrentPassword(session.userId, input.currentPassword));
    if (!correct) {
      throw new HttpError(400, 'Bitte die markierten Felder prüfen', {
        fields: { currentPassword: 'Das aktuelle Passwort ist falsch' },
      });
    }
    refund();
    await auth.changePassword(session.userId, input.newPassword, session.tokenHash);
    return c.json({ ok: true });
  });

  // ── Monitors ─────────────────────────────────────────────────────────

  app.get('/api/monitors', (c) => {
    const at = now();
    const bars = monitors.statusBars(at);
    return c.json<MonitorListItem[]>(
      monitors.list().map((row) => ({ ...monitors.summary(row, at), bars24h: bars.get(row.id) ?? emptyStatusBars(at) })),
    );
  });

  app.post('/api/monitors', async (c) => {
    const input: MonitorInput = await readBody(c, monitorInputSchema);
    requireChannelIds(input.channelIds);
    const row = monitors.create(input, now());
    publishMonitor(row);
    scheduler.monitorChanged(row.id);
    return c.json(detail(c, row), 201);
  });

  // Registered before the ":id" routes on purpose.
  app.post('/api/monitors/test', async (c) => {
    const input: MonitorTestInput = await readBody(c, monitorTestSchema);
    if (input.config.type === 'push') {
      throw new HttpError(400, 'Push-Monitore lassen sich nicht aktiv testen: Sie warten auf ein Signal von außen');
    }
    return c.json(await check(input.config, input.timeoutSeconds * 1000));
  });

  // Also before the ":id" routes.
  app.post('/api/monitors/groups/rename', async (c) => {
    const { from, to } = await readBody(c, groupRenameSchema);
    const renamed = monitors.renameGroup(from, to);
    if (!renamed) throw notFound('Die Gruppe');
    const at = now();
    const summaries = renamed.rows.map((row) => monitors.summary(row, at));
    for (const summary of summaries) bus.publish({ event: 'monitor', data: summary });
    return c.json<GroupRenameResult>({ group: renamed.group, monitors: summaries });
  });

  app.get('/api/monitors/:id', (c) => c.json(detail(c, requireMonitor(c))));

  app.put('/api/monitors/:id', async (c) => {
    const id = requireMonitor(c).id;
    const input: MonitorInput = await readBody(c, monitorInputSchema);
    requireChannelIds(input.channelIds);
    const row = monitors.update(id, input, now());
    if (!row) throw notFound('Der Monitor');
    statusPage.invalidate();
    publishMonitor(row);
    scheduler.monitorChanged(id);
    return c.json(detail(c, row));
  });

  app.delete('/api/monitors/:id', (c) => {
    const id = requireMonitor(c).id;
    scheduler.monitorStopped(id);
    monitors.delete(id);
    statusPage.removeMonitor(id);
    bus.publish({ event: 'deleted', data: { id } });
    return c.json({ ok: true });
  });

  app.post('/api/monitors/:id/pause', (c) => {
    const id = requireMonitor(c).id;
    scheduler.monitorStopped(id);
    const row = monitors.pause(id, now());
    if (!row) throw notFound('Der Monitor');
    statusPage.invalidate();
    publishMonitor(row);
    return c.json(detail(c, row));
  });

  app.post('/api/monitors/:id/resume', (c) => {
    const id = requireMonitor(c).id;
    const row = monitors.resume(id, now());
    if (!row) throw notFound('Der Monitor');
    statusPage.invalidate();
    publishMonitor(row);
    scheduler.monitorChanged(id);
    return c.json(detail(c, row));
  });

  app.post('/api/monitors/:id/check-now', async (c) => {
    const row = requireMonitor(c);
    if (row.status === 'paused') throw new HttpError(409, 'Der Monitor ist pausiert');
    if (row.type === 'push') {
      throw new HttpError(400, 'Push-Monitore lassen sich nicht aktiv prüfen: Sie warten auf ein Signal von außen');
    }
    if (config.demo) {
      // Read-only: the visitor sees an invented result, the stored history stays as it is.
      const current = detail(c, row);
      const result = await check(current.config, row.timeout_seconds * 1000);
      return c.json<MonitorDetail>({ ...current, lastCheckAt: now(), lastLatencyMs: result.latencyMs, lastMessage: result.message });
    }
    await scheduler.checkNow(row.id);
    const updated = monitors.get(row.id);
    if (!updated) throw notFound('Der Monitor');
    return c.json(detail(c, updated));
  });

  app.get('/api/monitors/:id/history', (c) => {
    const row = requireMonitor(c);
    const range = historyRangeSchema.safeParse(c.req.query('range') ?? '24h');
    if (!range.success) throw new HttpError(400, 'Ungültiger Zeitraum');
    return c.json(monitors.history(row.id, range.data, now()));
  });

  app.get('/api/monitors/:id/incidents', (c) => {
    const row = requireMonitor(c);
    const raw = c.req.query('limit');
    const limit = raw === undefined ? 50 : Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new HttpError(400, 'limit muss zwischen 1 und 500 liegen');
    return c.json(monitors.incidents(row.id, limit));
  });

  // ── Channels ─────────────────────────────────────────────────────────

  app.get('/api/channels', (c) => c.json<Channel[]>(channels.list()));

  app.post('/api/channels', async (c) => {
    const input = await readBody(c, channelInputSchema);
    return c.json<Channel>(channels.create(input, now()), 201);
  });

  app.put('/api/channels/:id', async (c) => {
    const input = await readBody(c, channelInputSchema);
    const channel = channels.update(c.req.param('id'), input);
    if (!channel) throw notFound('Der Kanal');
    return c.json<Channel>(channel);
  });

  app.delete('/api/channels/:id', (c) => {
    if (!channels.delete(c.req.param('id'))) throw notFound('Der Kanal');
    return c.json({ ok: true });
  });

  app.post('/api/channels/telegram/chats', async (c) => {
    const input = await readBody(c, telegramChatsSchema);
    let token = input.botToken;
    if (!token && input.channelId) {
      const stored = channels.getStored(input.channelId);
      if (!stored) throw notFound('Der Kanal');
      if (stored.config.type === 'telegram') token = stored.config.botToken;
    }
    if (!token) throw fieldError({ 'config.botToken': 'Bitte zuerst den Bot-Token eintragen' });
    try {
      return c.json<TelegramChat[]>(await notifier.telegramChats(token));
    } catch (err) {
      if (err instanceof InvalidTelegramToken) throw fieldError({ 'config.botToken': err.message });
      if (err instanceof DeliveryError) throw new HttpError(502, err.message);
      throw err;
    }
  });

  app.post('/api/channels/:id/test', async (c) => {
    const stored = channels.getStored(c.req.param('id'));
    if (!stored) throw notFound('Der Kanal');
    const error = await notifier.sendTest(stored, testMessage(stored.name));
    if (error) throw new HttpError(502, error);
    return c.json<Channel>(channels.get(stored.id) as Channel);
  });

  // ── Status page ──────────────────────────────────────────────────────

  const checkStatusPage = (input: StatusPageInput, exceptId?: string): void => {
    const fields: Record<string, string> = {};
    if (statusPage.slugTaken(input.slug, exceptId)) fields.slug = 'Diese Adresse hat schon eine andere Statusseite';
    const seen = new Set<string>();
    input.monitors.forEach((entry, index) => {
      if (!monitors.get(entry.monitorId)) fields[`monitors.${index}.monitorId`] = 'Dieser Monitor existiert nicht';
      else if (seen.has(entry.monitorId)) fields[`monitors.${index}.monitorId`] = 'Dieser Monitor ist bereits ausgewählt';
      seen.add(entry.monitorId);
    });
    if (Object.keys(fields).length > 0) throw fieldError(fields);
  };

  const requireStatusPage = (c: Ctx): StatusPageConfig => {
    const page = statusPage.get(c.req.param('id') as string);
    if (!page) throw notFound('Die Statusseite');
    return page;
  };

  app.get('/api/status-pages', (c) => c.json<StatusPageConfig[]>(statusPage.list()));

  app.get('/api/status-pages/:id', (c) => c.json<StatusPageConfig>(requireStatusPage(c)));

  app.post('/api/status-pages', async (c) => {
    const input: StatusPageInput = await readBody(c, statusPageSchema);
    if (statusPage.count() >= MAX_STATUS_PAGES) throw new HttpError(400, `Mehr als ${MAX_STATUS_PAGES} Statusseiten sind nicht möglich`);
    checkStatusPage(input);
    return c.json<StatusPageConfig>(statusPage.create(input, now()), 201);
  });

  app.put('/api/status-pages/:id', async (c) => {
    const id = requireStatusPage(c).id;
    const input: StatusPageInput = await readBody(c, statusPageSchema);
    checkStatusPage(input, id);
    const page = statusPage.update(id, input);
    if (!page) throw notFound('Die Statusseite');
    return c.json<StatusPageConfig>(page);
  });

  app.delete('/api/status-pages/:id', (c) => {
    if (!statusPage.delete(requireStatusPage(c).id)) throw notFound('Die Statusseite');
    return c.json({ ok: true });
  });

  // ── Live events ──────────────────────────────────────────────────────

  app.get('/api/events', (c) => {
    // Hono runs a GET handler for HEAD and drops the body without cancelling it. A stream
    // opened here would never see an abort, so its subscription would stay behind.
    if (c.req.method === 'HEAD') return c.body(null, 200, { 'Content-Type': 'text/event-stream' });

    const session = c.get('session');
    return streamSSE(c, async (stream) => {
      const queue: BusEvent[] = [{ event: 'ping', data: {} }];
      let closed = false;
      let wake: (() => void) | null = null;

      // Aborting also frees a write that is stuck on a client that stopped reading.
      const close = (): void => {
        closed = true;
        stream.abort();
        wake?.();
      };
      const push = (event: BusEvent): void => {
        if (queue.length >= SSE_MAX_QUEUE) {
          // The client stopped reading. It reconnects and reloads when it comes back.
          close();
          return;
        }
        queue.push(event);
        wake?.();
      };

      const unsubscribe = bus.subscribe(push, close);
      // Logging out or changing the password ends streams already open, at once.
      const stopWatching = auth.onSessionEnded(session.tokenHash, close);
      // The session may have ended between the auth check and this point. Core's service
      // token is no stored session: it stays valid as long as the instance runs.
      const sessionGone = (): boolean => session !== CORE_SESSION && !auth.sessionActive(session.tokenHash);
      if (sessionGone()) close();
      const keepalive = setInterval(() => {
        // Only natural expiry gets here: no one deletes that session, it just runs out.
        if (sessionGone()) close();
        else push({ event: 'ping', data: {} });
      }, sseKeepaliveMs);
      keepalive.unref();
      stream.onAbort(close);

      try {
        while (!closed) {
          const next = queue.shift();
          if (next) {
            await stream.writeSSE({ event: next.event, data: JSON.stringify(next.data) });
          } else {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = null;
          }
        }
      } finally {
        clearInterval(keepalive);
        stopWatching();
        unsubscribe();
      }
    });
  });

  // ── PK95 Core (app protocol v1) ──────────────────────────────────────

  const requireCore = (c: Ctx): void => {
    if (!config.core) throw new HttpError(404, 'Diese Instanz läuft nicht unter PK95 Core');
    if (!bearerMatches(c.req.header('authorization'), config.core.token)) throw new HttpError(401, 'Ungültiger Service-Token');
  };

  app.use('/core/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  app.get('/core/health', (c) => {
    if (!config.core) throw new HttpError(404, 'Diese Instanz läuft nicht unter PK95 Core');
    // Only here, not on the public /api/health: Core reads the running version after an update.
    return health(c, { version: APP_VERSION });
  });

  app.get('/core/manifest', (c) => {
    requireCore(c);
    return c.json(manifest());
  });

  app.post('/core/backup/prepare', (c) => {
    requireCore(c);
    deps.checkpoint?.();
    return c.body(null, 204);
  });

  app.all('/core/*', () => {
    throw new HttpError(404, 'Diese Route gibt es nicht');
  });

  // ── Passkeys (own interface only) ────────────────────────────────────

  registerPasskeyRoutes(app, {
    config,
    auth,
    passkeys: deps.passkeys,
    challenges: deps.challenges ?? new ChallengeStore(now),
    assertJsonSameOrigin,
    assertCsrf,
    cookieSession,
    startSession,
    reserveAttempt,
    checkPassword,
    clientIp,
  });

  // ── Fallthrough ──────────────────────────────────────────────────────

  app.all('/api/*', () => {
    throw new HttpError(404, 'Diese API-Route gibt es nicht');
  });

  if (config.core) {
    // The admin interface lives in PK95 Core now. Public status pages and the files they
    // load (hashed assets, icons in the web root, theme script and logo of the UI kit under /ui)
    // stay reachable.
    app.use('*', async (c, next) => {
      const path = c.req.path;
      if (PUBLIC_PAGE.test(path) || path.startsWith('/assets/') || /^\/(?:ui\/(?:logos\/)?)?[^/]+\.[a-z0-9]+$/i.test(path)) return next();
      return c.text('PK95 Uptime wird über PK95 Core verwaltet.', 404);
    });
  }

  if (existsSync(config.webRoot)) {
    app.use(
      '*',
      serveStatic({
        root: config.webRoot,
        onFound: (path, c) => {
          // Vite puts a content hash into every file name under /assets.
          const isHashed = c.req.path.startsWith('/assets/');
          c.header('Cache-Control', isHashed && !path.endsWith('index.html') ? 'public, max-age=31536000, immutable' : 'no-cache');
        },
      }),
    );
    // SPA fallback: client-side routes get the app. A missing asset stays a 404, because
    // HTML under a script URL only causes a confusing MIME error.
    app.use('*', async (c, next) => {
      if (c.req.path.startsWith('/assets/')) return c.text('Nicht gefunden', 404);
      return next();
    });
    app.use(
      '*',
      serveStatic({
        root: config.webRoot,
        path: 'index.html',
        onFound: (_path, c) => {
          c.header('Cache-Control', 'no-cache');
        },
      }),
    );
  }

  app.notFound((c) => c.text('Nicht gefunden', 404));

  return app;
}
