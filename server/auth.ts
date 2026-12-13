import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './db.ts';
import { ConcurrencyGate } from './ratelimit.ts';

export const SESSION_COOKIE = 'uptime_session';
/**
 * CSRF token of the browser (double submit): an HttpOnly cookie, and the same value in the body of
 * GET /api/auth/state. Every state-changing request sends it back as X-CSRF-Token. Another site can
 * neither read the cookie nor the answer, and cannot set the header without a CORS preflight.
 */
export const CSRF_COOKIE = 'uptime_csrf';
export const CSRF_HEADER = 'x-csrf-token';
export const CSRF_TTL_S = 400 * 24 * 60 * 60;

export function newCsrfToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Constant-time comparison of the header with the cookie. Both must be present. */
export function csrfMatches(header: string | undefined, cookie: string | undefined): boolean {
  if (!header || !cookie) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(cookie);
  return a.length === b.length && timingSafeEqual(a, b);
}
/** "Angemeldet bleiben": the cookie lives 30 days, and so does the session (sliding). */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Without it the cookie ends with the browser, and the session after 12 hours without use. */
export const SHORT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** Adding or removing a passkey needs the password confirmed within this window. */
export const PASSWORD_CONFIRM_WINDOW_MS = 15 * 60 * 1000;
/** Sliding renewal writes at most once per hour, not on every request. */
const SESSION_REFRESH_AFTER_MS = 60 * 60 * 1000;

const SCRYPT = { N: 2 ** 15, r: 8, p: 3, keyLength: 32, maxmem: 128 * 1024 * 1024 };

function scryptAsync(password: string, salt: Buffer, N: number, r: number, p: number, keyLength: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, { N, r, p, maxmem: SCRYPT.maxmem }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

/** Format: scrypt$N$r$p$salt$hash, so parameters can be raised later. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keyLength);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !N || !r || !p || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64url'), Number(N), Number(r), Number(p), expected.length);
  return timingSafeEqual(actual, expected);
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function hashToken(token: string): string {
  return sha256(token).toString('hex');
}

/** Equal-length digests, so neither the content nor the length leaks through timing. */
export function constantTimeEquals(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

export type Session = {
  tokenHash: string;
  userId: string;
  username: string;
  /** The cookie lifetime was extended, so the cookie should be sent again. */
  renewed: boolean;
  /** "Angemeldet bleiben": the cookie carries Max-Age, otherwise it ends with the browser. */
  persistent: boolean;
  /** Last password login or confirmation in this session (ms), 0 if never. */
  passwordConfirmedAt: number;
};

export type SessionOptions = { persistent: boolean; passwordConfirmed: boolean };

type SessionRow = {
  token_hash: string;
  user_id: string;
  expires_at: number;
  username: string;
  persistent: number;
  password_confirmed_at: number;
};

const ttlOf = (persistent: boolean): number => (persistent ? SESSION_TTL_MS : SHORT_SESSION_TTL_MS);

type UserRow = { id: string; username: string; password_hash: string };

export class AuthService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private setupToken: string | null = null;
  private dummyHash: Promise<string> | null = null;
  /** Every scrypt run on behalf of a request goes through this. Rejects with BusyError when full. */
  private readonly gate: ConcurrencyGate;
  private readonly sessionListeners = new Map<string, Set<() => void>>();

  constructor(db: DatabaseSync, now: () => number = Date.now, gate: ConcurrencyGate = new ConcurrencyGate()) {
    this.db = db;
    this.now = now;
    this.gate = gate;
  }

  setupRequired(): boolean {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
    return row.count === 0;
  }

  /** Creates the one-time token if the instance has no admin yet. Returns it for the log. */
  prepareSetup(): string | null {
    if (!this.setupRequired()) return null;
    this.setupToken = randomBytes(24).toString('base64url');
    return this.setupToken;
  }

  checkSetupToken(candidate: string): boolean {
    const expected = this.setupToken;
    // Compare against a throwaway value when nothing is set, to keep the timing the same.
    const matches = constantTimeEquals(candidate, expected ?? randomBytes(24).toString('base64url'));
    return expected !== null && matches;
  }

  /**
   * Burns the token before the password is hashed, so concurrent setup requests with the
   * valid token cannot both create an admin. Returns the token, for restoring on failure.
   */
  consumeSetupToken(): string | null {
    const token = this.setupToken;
    this.setupToken = null;
    return token;
  }

  restoreSetupToken(token: string): void {
    this.setupToken = token;
  }

  async createAdmin(username: string, password: string): Promise<string> {
    const passwordHash = await this.gate.run(() => hashPassword(password));
    return transaction(this.db, () => {
      if (!this.setupRequired()) throw new Error('admin already exists');
      const id = randomUUID();
      this.db
        .prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
        .run(id, username, passwordHash, this.now());
      return id;
    });
  }

  /** Computes the dummy hash ahead of time, so the first unknown login is not slower. */
  warmUp(): void {
    void this.dummy();
  }

  // Runs once per process and stays outside the gate, so that a full queue can never
  // leave a rejected promise behind in this cache.
  private dummy(): Promise<string> {
    this.dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
    return this.dummyHash;
  }

  /** Spends the same work for an unknown user, so usernames cannot be guessed by timing. */
  async verifyLogin(username: string, password: string, network?: string): Promise<string | null> {
    const user = this.db.prepare('SELECT id, username, password_hash FROM users WHERE username = ?').get(username) as unknown as
      | UserRow
      | undefined;
    const matches = await this.gate.run(async () => verifyPassword(password, user?.password_hash ?? (await this.dummy())), network);
    return user && matches ? user.id : null;
  }

  createSession(userId: string, options: SessionOptions): string {
    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    this.db
      .prepare(
        'INSERT INTO sessions (token_hash, user_id, created_at, expires_at, persistent, password_confirmed_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(hashToken(token), userId, now, now + ttlOf(options.persistent), options.persistent ? 1 : 0, options.passwordConfirmed ? now : 0);
    return token;
  }

  private lookup(token: string): SessionRow | null {
    const row = this.db
      .prepare(
        `SELECT s.token_hash, s.user_id, s.expires_at, s.persistent, s.password_confirmed_at, u.username
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`,
      )
      .get(hashToken(token), this.now()) as SessionRow | undefined;
    return row ?? null;
  }

  /** Resolves a cookie value and extends the session (30 days or 12 hours, sliding). */
  authenticate(token: string): Session | null {
    const row = this.lookup(token);
    if (!row) return null;
    const now = this.now();
    const persistent = row.persistent === 1;
    const ttl = ttlOf(persistent);
    let renewed = false;
    if (row.expires_at - now < ttl - SESSION_REFRESH_AFTER_MS) {
      this.db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(now + ttl, row.token_hash);
      renewed = true;
    }
    return {
      tokenHash: row.token_hash,
      userId: row.user_id,
      username: row.username,
      renewed,
      persistent,
      passwordConfirmedAt: row.password_confirmed_at,
    };
  }

  /** The password was entered again in this session (POST /account/confirm). */
  confirmPassword(tokenHash: string): void {
    this.db.prepare('UPDATE sessions SET password_confirmed_at = ? WHERE token_hash = ?').run(this.now(), tokenHash);
  }

  passwordConfirmedRecently(session: Session): boolean {
    return session.passwordConfirmedAt > 0 && this.now() - session.passwordConfirmedAt < PASSWORD_CONFIRM_WINDOW_MS;
  }

  /** The id of the one interface user, for passkey logins. */
  userById(userId: string): { id: string; username: string } | null {
    return (this.db.prepare('SELECT id, username FROM users WHERE id = ?').get(userId) as { id: string; username: string } | undefined) ?? null;
  }

  /** Read-only variant for checks that must not extend the session. */
  peekUsername(token: string): string | null {
    return this.lookup(token)?.username ?? null;
  }

  sessionActive(tokenHash: string): boolean {
    return (
      this.db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?').get(tokenHash, this.now()) !== undefined
    );
  }

  deleteSession(tokenHash: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    this.notifySessionEnded(tokenHash);
  }

  /**
   * Calls `listener` as soon as this session is deleted, so that a live stream does not
   * outlast its logout. Natural expiry does not fire this. Returns the unsubscribe function.
   */
  onSessionEnded(tokenHash: string, listener: () => void): () => void {
    const listeners = this.sessionListeners.get(tokenHash) ?? new Set();
    listeners.add(listener);
    this.sessionListeners.set(tokenHash, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.sessionListeners.get(tokenHash) === listeners) this.sessionListeners.delete(tokenHash);
    };
  }

  private notifySessionEnded(tokenHash: string): void {
    for (const listener of [...(this.sessionListeners.get(tokenHash) ?? [])]) listener();
  }

  async verifyCurrentPassword(userId: string, password: string): Promise<boolean> {
    const row = this.db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId) as { password_hash: string } | undefined;
    return row ? this.gate.run(() => verifyPassword(password, row.password_hash)) : false;
  }

  /** Changes the password and ends every session except the one making the change. */
  async changePassword(userId: string, newPassword: string, keepTokenHash: string): Promise<void> {
    const passwordHash = await this.gate.run(() => hashPassword(newPassword));
    const ended = transaction(this.db, () => {
      this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId);
      return this.db
        .prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ? RETURNING token_hash')
        .all(userId, keepTokenHash) as { token_hash: string }[];
    });
    for (const { token_hash } of ended) this.notifySessionEnded(token_hash);
  }
}
