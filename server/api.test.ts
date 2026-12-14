import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, describe, test } from 'node:test';
import type { ApiError, AuthState, Channel, MonitorDetail, MonitorInput, MonitorListItem, MonitorSummary, PublicStatusResponse, StatusPageConfig, StatusPageInput } from '../shared/api.ts';
import type { Checker } from './checks/common.ts';
import type { MonitorConfig } from '../shared/api.ts';
import { DAY_MS, dayKey } from './format.ts';
import { AttemptGuard, BusyError, ConcurrencyGate, RateLimiter } from './ratelimit.ts';
import { networkOf, normalizeIp } from './app.ts';
import { loadConfig } from './config.ts';
import { APP_VERSION } from './core.ts';
import { emptyStatusBars, STATUS_BAR_COUNT, STATUS_BAR_MS } from './monitors.ts';
import { Client, TEST_PASSWORD, monitorInput, setupAdmin, sleep, startServer, tempDir, waitFor, type TestServer } from './test-helpers.ts';

const stubCheck: Checker<MonitorConfig> = async () => ({ status: 'up', latencyMs: 9, message: 'ok', certExpiresAt: null });

const HTTP_CONFIG = {
  type: 'http',
  url: 'https://intern.example.org/geheim',
  method: 'GET',
  acceptedStatus: '200-299',
  followRedirects: true,
  ignoreTlsErrors: false,
  certWarnDays: 14,
} as const;

function freshServer(extra: Parameters<typeof startServer>[0] = {}): Promise<TestServer> {
  return startServer({
    ...extra,
    overrides: {
      ...extra.overrides,
      scheduler: { check: stubCheck, startJitterMs: () => 0, shutdownGraceMs: 100, ...extra.overrides?.scheduler },
      app: { check: stubCheck, ...extra.overrides?.app },
    },
  });
}

describe('first-time setup', () => {
  test('requires the token, compares it, and is locked for good afterwards', async () => {
    const server = await freshServer();
    const token = server.runtime.auth.prepareSetup() as string;
    assert.ok(token);
    const client = new Client(server.url);

    const state = await client.json<AuthState>('GET', '/api/auth/state');
    assert.ok(state.body.csrfToken && state.body.csrfToken === client.csrf);
    assert.deepEqual(state.body, { setupRequired: true, authenticated: false, username: null, csrfToken: client.csrf, version: APP_VERSION, demo: false });

    const wrong = await client.json('POST', '/api/auth/setup', { setupToken: 'falsch', username: 'admin', password: TEST_PASSWORD });
    assert.equal(wrong.status, 401);
    assert.ok(wrong.body.error);

    const noToken = await client.json('POST', '/api/auth/setup', { username: 'admin', password: TEST_PASSWORD });
    assert.equal(noToken.status, 400);
    assert.ok(noToken.body.fields.setupToken);

    const shortPassword = await client.json('POST', '/api/auth/setup', { setupToken: token, username: 'admin', password: 'kurz' });
    assert.equal(shortPassword.status, 400);
    assert.match(shortPassword.body.fields.password, /mindestens 10 Zeichen/);
    assert.equal(server.runtime.auth.setupRequired(), true);

    const ok = await client.json<AuthState>('POST', '/api/auth/setup', { setupToken: token, username: 'admin', password: TEST_PASSWORD });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { setupRequired: false, authenticated: true, username: 'admin', csrfToken: client.csrf, version: APP_VERSION, demo: false });
    assert.ok(client.cookie);

    const again = await new Client(server.url).json('POST', '/api/auth/setup', { setupToken: token, username: 'mallory', password: TEST_PASSWORD });
    assert.equal(again.status, 403);
    const count = server.runtime.db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
    assert.equal(count.count, 1);
  });

  test('parallel setup requests with the valid token create only one admin', async () => {
    const server = await freshServer();
    const token = server.runtime.auth.prepareSetup() as string;
    const results = await Promise.all(
      ['a', 'b', 'c'].map((name) =>
        new Client(server.url).json('POST', '/api/auth/setup', { setupToken: token, username: name, password: TEST_PASSWORD }),
      ),
    );
    assert.equal(results.filter((result) => result.status === 200).length, 1);
    const count = server.runtime.db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
    assert.equal(count.count, 1);
  });

  test('wrong setup tokens are rate limited', async () => {
    const server = await freshServer();
    const token = server.runtime.auth.prepareSetup() as string;
    const client = new Client(server.url);
    for (let attempt = 0; attempt < 5; attempt++) {
      assert.equal((await client.json('POST', '/api/auth/setup', { setupToken: 'falsch', username: 'a', password: TEST_PASSWORD })).status, 401);
    }
    const blocked = await client.json('POST', '/api/auth/setup', { setupToken: token, username: 'a', password: TEST_PASSWORD });
    assert.equal(blocked.status, 429);
  });

  test('a restart with an existing admin creates no token', async () => {
    const server = await freshServer();
    await setupAdmin(server);
    assert.equal(server.runtime.auth.prepareSetup(), null);
  });
});

describe('sessions and passwords', () => {
  let server: TestServer;
  let admin: Client;

  before(async () => {
    server = await freshServer();
    admin = await setupAdmin(server);
  });

  test('every protected route refuses without a session, including unknown ones', async () => {
    const anonymous = new Client(server.url);
    const paths: [string, string][] = [
      ['GET', '/api/monitors'],
      ['POST', '/api/monitors'],
      ['GET', '/api/monitors/x'],
      ['POST', '/api/monitors/test'],
      ['POST', '/api/monitors/groups/rename'],
      ['GET', '/api/channels'],
      ['GET', '/api/status-pages'],
      ['POST', '/api/status-pages'],
      ['DELETE', '/api/status-pages/x'],
      ['GET', '/api/events'],
      ['POST', '/api/auth/logout'],
      ['POST', '/api/auth/password'],
      ['GET', '/api/gibt-es-nicht'],
    ];
    for (const [method, path] of paths) {
      const { status, body } = await anonymous.json(method, path);
      assert.equal(status, 401, `${method} ${path}`);
      assert.ok(body.error);
    }
  });

  test('the cookie is HttpOnly and SameSite=Strict, and the database only holds a hash', async () => {
    const client = new Client(server.url);
    const { response } = await client.json('POST', '/api/auth/login', { username: 'admin', password: TEST_PASSWORD, remember: true });
    const cookie = response.headers.get('set-cookie') ?? '';
    assert.match(cookie, /^uptime_session=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Path=\//);
    assert.match(cookie, /Max-Age=2592000/, '"Angemeldet bleiben": 30 days');
    assert.doesNotMatch(cookie, /Secure/);

    const token = (client.cookie as string).split('=')[1] as string;
    const rows = server.runtime.db.prepare('SELECT token_hash FROM sessions').all() as { token_hash: string }[];
    assert.ok(rows.length > 0);
    assert.ok(rows.every((row) => row.token_hash !== token && /^[0-9a-f]{64}$/.test(row.token_hash)));
  });

  test('passwords are stored as scrypt hashes', () => {
    const row = server.runtime.db.prepare('SELECT password_hash FROM users').get() as { password_hash: string };
    assert.match(row.password_hash, /^scrypt\$/);
    assert.ok(!row.password_hash.includes(TEST_PASSWORD));
  });

  test('wrong password and unknown user give the identical answer', async () => {
    const client = new Client(server.url);
    const headers = { 'X-Forwarded-For': '203.0.113.50' };
    const wrong = await client.json('POST', '/api/auth/login', { username: 'admin', password: 'falsches-passwort' }, headers);
    const unknown = await client.json('POST', '/api/auth/login', { username: 'niemand', password: 'falsches-passwort' }, headers);
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(wrong.body, unknown.body);
  });

  test('logout ends the session', async () => {
    const client = new Client(server.url);
    await client.json('POST', '/api/auth/login', { username: 'admin', password: TEST_PASSWORD });
    const cookie = client.cookie as string;
    assert.equal((await client.json<AuthState>('GET', '/api/auth/state')).body.authenticated, true);
    const out = await client.json('POST', '/api/auth/logout');
    assert.equal(out.status, 200);
    assert.equal(client.cookie, null);

    const stale = new Client(server.url);
    stale.cookie = cookie;
    assert.equal((await stale.json('GET', '/api/monitors')).status, 401);
  });

  test('changing the password ends all other sessions and needs the current one', async () => {
    const other = new Client(server.url);
    await other.json('POST', '/api/auth/login', { username: 'admin', password: TEST_PASSWORD });
    const self = new Client(server.url);
    await self.json('POST', '/api/auth/login', { username: 'admin', password: TEST_PASSWORD });

    const wrong = await self.json('POST', '/api/auth/password', { currentPassword: 'falsch-falsch', newPassword: 'neues-langes-passwort' });
    assert.equal(wrong.status, 400);
    assert.ok(wrong.body.fields.currentPassword);

    const short = await self.json('POST', '/api/auth/password', { currentPassword: TEST_PASSWORD, newPassword: 'kurz' });
    assert.equal(short.status, 400);
    assert.ok(short.body.fields.newPassword);

    assert.equal((await self.json('POST', '/api/auth/password', { currentPassword: TEST_PASSWORD, newPassword: 'neues-langes-passwort' })).status, 200);
    assert.equal((await self.json('GET', '/api/monitors')).status, 200, 'the current session stays');
    assert.equal((await other.json('GET', '/api/monitors')).status, 401, 'other sessions end');
    assert.equal((await admin.json('GET', '/api/monitors')).status, 401);

    assert.equal((await new Client(server.url).json('POST', '/api/auth/login', { username: 'admin', password: TEST_PASSWORD })).status, 401);
    const fresh = new Client(server.url);
    assert.equal((await fresh.json('POST', '/api/auth/login', { username: 'admin', password: 'neues-langes-passwort' })).status, 200);
    admin = fresh;
  });

  test('sessions slide: an old session is extended and the cookie is sent again', async () => {
    const client = new Client(server.url);
    await client.json('POST', '/api/auth/login', { username: 'admin', password: 'neues-langes-passwort', remember: true });
    const db = server.runtime.db;
    db.prepare('UPDATE sessions SET expires_at = ?').run(Date.now() + 10 * DAY_MS);
    const { response } = await client.json('GET', '/api/monitors');
    assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=2592000/);
    const row = db.prepare('SELECT MAX(expires_at) AS expires_at FROM sessions').get() as { expires_at: number };
    assert.ok(row.expires_at > Date.now() + 29 * DAY_MS);
  });

  test('without "Angemeldet bleiben" the cookie ends with the browser and the session after 12 hours without use', async () => {
    const client = new Client(server.url);
    const { response } = await client.json('POST', '/api/auth/login', { username: 'admin', password: 'neues-langes-passwort' });
    const cookie = response.headers.get('set-cookie') ?? '';
    assert.match(cookie, /^uptime_session=/);
    assert.doesNotMatch(cookie, /Max-Age|Expires/);
    const db = server.runtime.db;
    const token = (client.cookie as string).split('=')[1] as string;
    const hash = createHash('sha256').update(token).digest('hex');
    const row = db.prepare('SELECT expires_at, persistent FROM sessions WHERE token_hash = ?').get(hash) as { expires_at: number; persistent: number };
    assert.equal(row.persistent, 0);
    assert.ok(row.expires_at <= Date.now() + 12 * 60 * 60 * 1000 && row.expires_at > Date.now() + 11 * 60 * 60 * 1000);

    // Sliding: renewed for 12 hours, the cookie again without Max-Age.
    db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(Date.now() + 60 * 60 * 1000, hash);
    const renewed = await client.json('GET', '/api/monitors');
    assert.equal(renewed.status, 200);
    assert.doesNotMatch(renewed.response.headers.get('set-cookie') ?? '', /Max-Age/);
    const after = db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(hash) as { expires_at: number };
    assert.ok(after.expires_at > Date.now() + 11 * 60 * 60 * 1000 && after.expires_at <= Date.now() + 12 * 60 * 60 * 1000);

    db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(Date.now() - 1, hash);
    assert.equal((await client.json('GET', '/api/monitors')).status, 401);
  });

  test('"Angemeldet bleiben" survives a restart; the database holds only the SHA-256 of the cookie', async () => {
    const dataDir = tempDir();
    const first = await freshServer({ config: { dataDir } });
    await setupAdmin(first);
    const client = new Client(first.url);
    assert.equal((await client.json('POST', '/api/auth/login', { username: 'admin', password: TEST_PASSWORD, remember: true })).status, 200);
    const token = (client.cookie as string).split('=')[1] as string;
    const hash = createHash('sha256').update(token).digest('hex');
    const rows = first.runtime.db.prepare('SELECT token_hash FROM sessions').all() as { token_hash: string }[];
    assert.ok(rows.some((row) => row.token_hash === hash), 'the hash of the cookie is stored');
    assert.ok(rows.every((row) => row.token_hash !== token && !row.token_hash.includes(token)), 'the cookie value itself is not');
    await first.close();

    // Same data volume, new process: the browser keeps its cookie and is still signed in.
    const second = await freshServer({ config: { dataDir } });
    const again = new Client(second.url);
    again.cookie = client.cookie;
    const state = await again.json<AuthState>('GET', '/api/auth/state');
    assert.equal(state.body.authenticated, true);
    assert.equal((await again.json('GET', '/api/monitors')).status, 200);
  });

  test('expired sessions are refused', async () => {
    const client = new Client(server.url);
    await client.json('POST', '/api/auth/login', { username: 'admin', password: 'neues-langes-passwort' });
    server.runtime.db.prepare('UPDATE sessions SET expires_at = ?').run(Date.now() - 1);
    assert.equal((await client.json('GET', '/api/monitors')).status, 401);
    assert.equal((await client.json<AuthState>('GET', '/api/auth/state')).body.authenticated, false);
  });

  test('the Secure flag follows PUBLIC_URL', async () => {
    const secure = await freshServer({ config: { publicUrl: 'https://status.example.org', secureCookies: true } });
    const client = new Client(secure.url);
    const token = secure.runtime.auth.prepareSetup() as string;
    const { response } = await client.json('POST', '/api/auth/setup', { setupToken: token, username: 'a', password: TEST_PASSWORD });
    assert.match(response.headers.get('set-cookie') ?? '', /Secure/);
  });
});

describe('login rate limit', () => {
  const wrongLogin = (client: Client, headers: Record<string, string> = {}) =>
    client.json('POST', '/api/auth/login', { username: 'admin', password: 'falsches-passwort' }, headers);

  test('5 failures per IP block even the correct password, with Retry-After', async () => {
    const server = await freshServer();
    await setupAdmin(server);
    const client = new Client(server.url);
    for (let attempt = 0; attempt < 5; attempt++) assert.equal((await wrongLogin(client)).status, 401);

    const blocked = await client.json('POST', '/api/auth/login', { username: 'admin', password: TEST_PASSWORD });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.response.headers.get('retry-after')) > 0);
    assert.match(blocked.body.error, /Zu viele Fehlversuche/);
  });

  test('a successful login does not count as a failure', async () => {
    const server = await freshServer();
    await setupAdmin(server);
    for (let attempt = 0; attempt < 7; attempt++) {
      const ok = await new Client(server.url).json('POST', '/api/auth/login', { username: 'admin', password: TEST_PASSWORD });
      assert.equal(ok.status, 200);
    }
  });

  test('parallel guesses cannot slip past the limit', async () => {
    const server = await freshServer();
    await setupAdmin(server);
    const results = await Promise.all(Array.from({ length: 12 }, () => wrongLogin(new Client(server.url))));
    assert.equal(results.filter((result) => result.status === 401).length, 5);
    assert.equal(results.filter((result) => result.status === 429).length, 7);
  });

  test('without TRUST_PROXY a forged X-Forwarded-For changes nothing', async () => {
    const server = await freshServer();
    await setupAdmin(server);
    const client = new Client(server.url);
    for (let attempt = 0; attempt < 5; attempt++) {
      await wrongLogin(client, { 'X-Forwarded-For': `198.51.100.${attempt}` });
    }
    assert.equal((await wrongLogin(client, { 'X-Forwarded-For': '198.51.100.200' })).status, 429);
  });

  test('with TRUST_PROXY clients are told apart by the entry the proxy added', async () => {
    const server = await freshServer({ config: { trustProxy: true } });
    await setupAdmin(server);
    const client = new Client(server.url);
    for (let attempt = 0; attempt < 5; attempt++) await wrongLogin(client, { 'X-Forwarded-For': '198.51.100.1' });
    assert.equal((await wrongLogin(client, { 'X-Forwarded-For': '198.51.100.1' })).status, 429);
    assert.equal((await wrongLogin(client, { 'X-Forwarded-For': '198.51.100.2' })).status, 401);
    // Whatever the client prepends cannot get it a fresh counter.
    assert.equal((await wrongLogin(client, { 'X-Forwarded-For': '10.9.9.9, 198.51.100.1' })).status, 429);
  });

  test('failures from other IPs never use up the budget of a new IP', () => {
    const guard = new AttemptGuard();
    for (let ip = 0; ip < 1000; ip++) {
      for (let attempt = 0; attempt < 5; attempt++) assert.equal(guard.reserve('login', `ip-${ip}`).allowed, true);
      assert.equal(guard.reserve('login', `ip-${ip}`).allowed, false);
    }
    assert.equal(guard.reserve('login', 'neu').allowed, true);
  });

  test('a login with the correct password gets through an attack from many other IPs', async () => {
    const gate = new ConcurrencyGate({ concurrency: 1, maxQueued: 3, retryAfterMs: 2000 });
    const server = await freshServer({ config: { trustProxy: true }, overrides: { credentialGate: gate } });
    await setupAdmin(server);
    const correct = (ip: string) => new Client(server.url).json('POST', '/api/auth/login', { username: 'admin', password: TEST_PASSWORD }, { 'X-Forwarded-For': ip });

    // Holding the only slot stands for a scrypt run that takes its time, so that the
    // flood sees a queue that cannot drain.
    let freeSlot = (): void => {};
    const held = gate.run(() => new Promise<void>((resolve) => {
      freeSlot = resolve;
    }));
    let answered = 0;
    const flood = Array.from({ length: 30 }, (_, index) =>
      wrongLogin(new Client(server.url), { 'X-Forwarded-For': `${index + 1}.2.3.4` }).then((result) => {
        answered += 1;
        return result;
      }),
    );
    await waitFor(() => answered === 27, 3000, 'everyone beyond the queue to be refused');
    assert.equal(gate.queued, 3);

    // Full queue: refused at once and told when to come back, with no attempt used up.
    for (let attempt = 0; attempt < 7; attempt++) {
      const refused = await correct('203.0.113.7');
      assert.equal(refused.status, 429);
      assert.equal(refused.response.headers.get('retry-after'), '2');
      assert.match(refused.body.error, /ausgelastet/);
    }
    assert.equal(gate.queued, 3, 'the queue did not grow');

    freeSlot();
    await held;
    const statuses = (await Promise.all(flood)).map((result) => result.status);
    assert.equal(statuses.filter((status) => status === 401).length, 3);
    assert.equal(statuses.filter((status) => status === 429).length, 27);

    assert.equal((await correct('203.0.113.7')).status, 200, 'the first free slot belongs to whoever asks');

    // And a place in the queue is good too: the login waits behind the attacker's guess.
    const heldAgain = gate.run(() => new Promise<void>((resolve) => {
      freeSlot = resolve;
    }));
    const guess = wrongLogin(new Client(server.url), { 'X-Forwarded-For': '198.51.100.200' });
    await waitFor(() => gate.queued === 1, 3000, 'the guess in the queue');
    const login = correct('203.0.113.8');
    await waitFor(() => gate.queued === 2, 3000, 'the login in the queue');
    freeSlot();
    await heldAgain;
    assert.equal((await guess).status, 401);
    assert.equal((await login).status, 200);
  });

  /** Hammers the login until told to stop, with a new /64 every time, so the per-IP limit never bites. */
  function sustainedFlood(server: TestServer, networks: number) {
    let attacking = true;
    let counter = 0;
    const statuses: Record<number, number> = {};
    const attacker = async (): Promise<void> => {
      while (attacking) {
        counter += 1;
        const network = (counter % networks).toString(16);
        const { status } = await wrongLogin(new Client(server.url), { 'X-Forwarded-For': `2001:${network}:${counter.toString(16)}::1` });
        statuses[status] = (statuses[status] ?? 0) + 1;
      }
    };
    const attackers = Array.from({ length: 40 }, attacker);
    return {
      statuses,
      stop: async (): Promise<void> => {
        attacking = false;
        await Promise.all(attackers);
      },
    };
  }

  for (const networks of [1, 30]) {
    test(`a sustained flood from ${networks} network(s) on ever new addresses cannot keep the correct password out`, async () => {
      const server = await freshServer({ config: { trustProxy: true } });
      await setupAdmin(server);
      const flood = sustainedFlood(server, networks);
      // Long enough for every attacking network to have been served at least once.
      await waitFor(() => (flood.statuses[401] ?? 0) >= networks, 15_000, 'the flood to be in full swing');

      const login = await new Client(server.url).json('POST', '/api/auth/login', { username: 'admin', password: TEST_PASSWORD }, { 'X-Forwarded-For': '203.0.113.7' });
      await flood.stop();
      assert.equal(login.status, 200, 'on the very first try');
      assert.ok((flood.statuses[429] ?? 0) > 0, 'the flood really was refused meanwhile');
    });
  }

  test('a full queue makes room for a network that has not been served, at the cost of one that has', async () => {
    const gate = new ConcurrencyGate({ concurrency: 1, maxQueued: 2, retryAfterMs: 1000 });
    const order: string[] = [];
    const task = (name: string) => async (): Promise<string> => {
      order.push(name);
      return name;
    };
    await gate.run(task('a0'), 'a');
    await gate.run(task('b0'), 'b');

    let freeSlot = (): void => {};
    const held = gate.run(() => new Promise<void>((resolve) => {
      freeSlot = resolve;
    }));
    const servedLongAgo = gate.run(task('a1'), 'a');
    const servedLately = gate.run(task('b1'), 'b');
    assert.equal(gate.queued, 2);

    // Same standing, or a more recent one: no place, and nobody loses theirs.
    await assert.rejects(gate.run(task('b2'), 'b'), BusyError);
    assert.equal(gate.queued, 2);

    const fresh = gate.run(task('c0'), 'c');
    assert.equal(gate.queued, 2, 'the bound holds');
    await assert.rejects(servedLately, BusyError);

    const anotherFresh = gate.run(task('d0'), 'd');
    await assert.rejects(servedLongAgo, BusyError);
    // Everyone left is new: there is nobody left to displace.
    await assert.rejects(gate.run(task('e0'), 'e'), BusyError);

    freeSlot();
    await held;
    assert.equal(await fresh, 'c0');
    assert.equal(await anotherFresh, 'd0');
    assert.deepEqual(order, ['a0', 'b0', 'c0', 'd0'], 'first come, first served among those who stayed');
    assert.equal(gate.queued, 0);
    assert.equal(gate.running, 0);
  });

  test('work without a network, like a password change, is never displaced', async () => {
    const gate = new ConcurrencyGate({ concurrency: 1, maxQueued: 1 });
    let freeSlot = (): void => {};
    const held = gate.run(() => new Promise<void>((resolve) => {
      freeSlot = resolve;
    }));
    const change = gate.run(async () => 'geändert');
    await assert.rejects(gate.run(async () => 'neu', 'neues-netz'), BusyError);
    freeSlot();
    await held;
    assert.equal(await change, 'geändert');
  });

  test('the gate remembers a bounded number of networks', async () => {
    const gate = new ConcurrencyGate();
    for (let index = 0; index < 5000; index++) await gate.run(async () => {}, `netz-${index}`);
    assert.ok(gate.rememberedGroups <= 4096);
    await gate.run(async () => {}, 'netz-4999');
    assert.ok(gate.rememberedGroups <= 4096);
  });

  test('networks are coarse: IPv4 /16, IPv6 /32', () => {
    assert.equal(networkOf('203.0.113.7'), '203.0.0.0/16');
    assert.equal(networkOf('203.0.200.9'), networkOf('203.0.113.7'));
    assert.notEqual(networkOf('203.1.113.7'), networkOf('203.0.113.7'));
    assert.equal(networkOf(normalizeIp('2001:db8:1:2::1')), '2001:db8::/32');
    assert.equal(networkOf(normalizeIp('2001:DB8:ffff:2::1')), networkOf(normalizeIp('2001:db8:1:2::1')));
    assert.notEqual(networkOf(normalizeIp('2001:db9:1:2::1')), networkOf(normalizeIp('2001:db8:1:2::1')));
  });

  test('a refused request leaves no trace in the attempt counter', () => {
    const limiter = new RateLimiter({ limit: 5, windowMs: 60_000, maxKeys: 2 });
    limiter.hit('echter-fehlversuch');
    for (let index = 0; index < 100; index++) {
      limiter.hit(`abgewiesen-${index}`);
      limiter.refund(`abgewiesen-${index}`);
    }
    assert.equal(limiter.size, 1);
    for (let attempt = 0; attempt < 4; attempt++) limiter.hit('echter-fehlversuch');
    assert.equal(limiter.peek('echter-fehlversuch').allowed, false, 'the flood did not push the real failures out');
  });

  test('the gate keeps its bound and runs tasks in order', async () => {
    const gate = new ConcurrencyGate({ concurrency: 2, maxQueued: 4 });
    const finish: (() => void)[] = [];
    const started: number[] = [];
    let refused = 0;
    const runs: Promise<unknown>[] = [];
    for (let index = 0; index < 5000; index++) {
      runs.push(
        gate
          .run(() => {
            started.push(index);
            return new Promise<void>((resolve) => finish.push(resolve));
          })
          .catch((err: unknown) => {
            assert.ok(err instanceof BusyError);
            assert.ok(err.retryAfterMs > 0);
            refused += 1;
          }),
      );
      assert.ok(gate.queued <= 4);
      assert.ok(gate.running <= 2);
    }
    await sleep(0);
    assert.equal(refused, 5000 - 6);
    assert.deepEqual(started, [0, 1]);

    while (finish.length > 0) {
      finish.shift()?.();
      await sleep(0);
    }
    await Promise.all(runs);
    assert.deepEqual(started, [0, 1, 2, 3, 4, 5]);
    assert.equal(gate.queued, 0);
    assert.equal(gate.running, 0, 'all slots were given back');
  });

  test('a task that throws gives its slot back', async () => {
    const gate = new ConcurrencyGate({ concurrency: 1, maxQueued: 0 });
    await assert.rejects(gate.run(async () => {
      throw new Error('kaputt');
    }), /kaputt/);
    assert.equal(await gate.run(async () => 'frei'), 'frei');
  });

  test('a full queue during a password change costs no attempt and changes nothing', async () => {
    const gate = new ConcurrencyGate({ concurrency: 1, maxQueued: 0, retryAfterMs: 1000 });
    const server = await freshServer({ overrides: { credentialGate: gate } });
    const admin = await setupAdmin(server);
    const change = { currentPassword: TEST_PASSWORD, newPassword: 'ganz-neues-passwort' };

    let freeSlot = (): void => {};
    const held = gate.run(() => new Promise<void>((resolve) => {
      freeSlot = resolve;
    }));
    for (let attempt = 0; attempt < 7; attempt++) {
      const refused = await admin.json('POST', '/api/auth/password', change);
      assert.equal(refused.status, 429);
      assert.equal(refused.response.headers.get('retry-after'), '1');
    }
    freeSlot();
    await held;
    assert.equal((await admin.json('POST', '/api/auth/password', change)).status, 200);
  });

  test('a full queue during setup keeps the setup token valid', async () => {
    const gate = new ConcurrencyGate({ concurrency: 1, maxQueued: 0 });
    const server = await freshServer({ overrides: { credentialGate: gate } });
    const token = server.runtime.auth.prepareSetup() as string;
    const client = new Client(server.url);
    const input = { setupToken: token, username: 'admin', password: TEST_PASSWORD };

    let freeSlot = (): void => {};
    const held = gate.run(() => new Promise<void>((resolve) => {
      freeSlot = resolve;
    }));
    assert.equal((await client.json('POST', '/api/auth/setup', input)).status, 429);
    freeSlot();
    await held;
    assert.equal((await client.json('POST', '/api/auth/setup', input)).status, 200);
  });

  test('the username is trimmed, so a stray space neither fails nor costs an attempt', async () => {
    const server = await freshServer();
    await setupAdmin(server);
    for (let attempt = 0; attempt < 7; attempt++) {
      const ok = await new Client(server.url).json<AuthState>('POST', '/api/auth/login', { username: '  admin ', password: TEST_PASSWORD });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.username, 'admin');
    }
  });

  test('a failed login logs the address that counts, and nothing the client typed', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const server = await freshServer({ config: { trustProxy: true } });
    await setupAdmin(server);
    await wrongLogin(new Client(server.url), { 'X-Forwarded-For': '2001:db8:1:2:aaaa::1' });
    const lines = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('Anmeldung fehlgeschlagen'));
    assert.equal(lines.length, 1);
    assert.match(lines[0] as string, /von 2001:db8:1:2::\/64$/);
    assert.ok(!(lines[0] as string).includes('admin'));
    assert.ok(!(lines[0] as string).includes('falsches-passwort'));
  });

  test('the limit lifts when the window ends', () => {
    let now = 1000;
    const guard = new AttemptGuard({ perIp: 2, windowMs: 1000, now: () => now });
    assert.equal(guard.reserve('login', 'a').allowed, true);
    assert.equal(guard.reserve('login', 'a').allowed, true);
    assert.equal(guard.reserve('login', 'a').allowed, false);
    assert.equal(guard.reserve('setup', 'a').allowed, true, 'scopes count separately');
    now += 1001;
    assert.equal(guard.reserve('login', 'a').allowed, true);
  });

  test('the limiter stays within its memory bound', () => {
    const limiter = new RateLimiter({ limit: 1, windowMs: 60_000, maxKeys: 100 });
    for (let index = 0; index < 5000; index++) limiter.consume(`key-${index}`);
    assert.ok(limiter.size <= 100);
  });

  test('IPv6 clients are grouped by /64, IPv4-mapped addresses count as IPv4', () => {
    assert.equal(normalizeIp('::ffff:192.0.2.1'), '192.0.2.1');
    assert.equal(normalizeIp('203.0.113.9'), '203.0.113.9');
    assert.equal(normalizeIp('2001:db8:1:2:aaaa::1'), normalizeIp('2001:db8:1:2:bbbb::2'));
    assert.notEqual(normalizeIp('2001:db8:1:2::1'), normalizeIp('2001:db8:1:3::1'));
    // Other spellings of the same network must not earn a fresh budget.
    assert.equal(normalizeIp('2001:DB8:1:2::1'), normalizeIp('2001:db8:1:2::1'));
    assert.equal(normalizeIp('2001:0db8:0001:0002::1'), normalizeIp('2001:db8:1:2::1'));
    assert.equal(normalizeIp('2001:db8:0:0:1:2:3:4'), normalizeIp('2001:db8::5'));
    assert.equal(normalizeIp('fe80::1%eth0'), normalizeIp('fe80::2'));
    assert.equal(normalizeIp('::1'), '0:0:0:0::/64');
  });

  test('every address of one IPv6 /64 shares a budget, the next /64 has its own', async () => {
    const server = await freshServer({ config: { trustProxy: true } });
    await setupAdmin(server);
    const client = new Client(server.url);
    for (let attempt = 0; attempt < 5; attempt++) {
      assert.equal((await wrongLogin(client, { 'X-Forwarded-For': `2001:db8:1:2::${attempt + 1}` })).status, 401);
    }
    assert.equal((await wrongLogin(client, { 'X-Forwarded-For': '2001:db8:1:2:ffff::1' })).status, 429);
    assert.equal((await wrongLogin(client, { 'X-Forwarded-For': '2001:db8:1:3::1' })).status, 401);
  });
});

describe('CSRF and headers', () => {
  let server: TestServer;
  let admin: Client;

  before(async () => {
    server = await freshServer({ config: { publicUrl: 'https://status.example.org' } });
    admin = await setupAdmin(server);
  });

  const monitorBody = monitorInput({ type: 'tcp', host: 'localhost', port: 1 });

  test('mutating routes need Content-Type: application/json', async () => {
    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const response = await fetch(`${server.url}/api/monitors`, {
        method: 'POST',
        headers: { 'Content-Type': contentType, Cookie: admin.cookieHeader() as string, ...(await admin.csrfHeaders()) },
        body: JSON.stringify(monitorBody),
      });
      assert.equal(response.status, 415, contentType);
      assert.ok(((await response.json()) as { error: string }).error);
    }
    const none = await fetch(`${server.url}/api/auth/logout`, { method: 'POST', headers: { Cookie: admin.cookieHeader() as string, ...(await admin.csrfHeaders()) } });
    assert.equal(none.status, 415);
  });

  test('a charset parameter on the content type is fine', async () => {
    const response = await admin.request('POST', '/api/monitors', monitorBody, { 'Content-Type': 'application/json; charset=utf-8' });
    assert.equal(response.status, 201);
  });

  test('a foreign Origin is refused, a matching one accepted', async () => {
    const send = (origin: string) => admin.request('POST', '/api/monitors', monitorBody, { Origin: origin });
    assert.equal((await send('https://evil.example')).status, 403);
    assert.equal((await send('null')).status, 403);
    assert.equal((await send('http://status.example.org')).status, 403, 'the scheme must match PUBLIC_URL too');
    assert.equal((await send('https://status.example.org')).status, 201, 'PUBLIC_URL');
    assert.equal((await send(server.url)).status, 201, 'Host header');
  });

  test('login is protected as well', async () => {
    const response = await new Client(server.url).request('POST', '/api/auth/login', { username: 'a', password: 'b' }, { Origin: 'https://evil.example' });
    assert.equal(response.status, 403);
  });

  test('security headers are on every response', async () => {
    for (const path of ['/api/health', '/api/auth/state', '/api/gibt-es-nicht', '/irgendwas']) {
      const response = await fetch(server.url + path);
      const csp = response.headers.get('content-security-policy') ?? '';
      assert.match(csp, /default-src 'self'/, path);
      assert.match(csp, /frame-ancestors 'none'/, path);
      assert.doesNotMatch(csp, /unsafe-eval/, path);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path);
      assert.equal(response.headers.get('referrer-policy'), 'same-origin', path);
    }
  });

  test('a state-changing request needs the CSRF token of its cookie', async () => {
    const anonymous = new Client(server.url);
    const csrf = await anonymous.csrfHeaders();
    const login = (headers: Record<string, string>) =>
      fetch(`${server.url}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ username: 'admin', password: 'falsch-falsch' }),
      });
    for (const [what, headers] of [
      ['no token, no cookie', {}],
      ['token without cookie', csrf],
      ['cookie without token', { Cookie: anonymous.cookieHeader() as string }],
      ['wrong token', { Cookie: anonymous.cookieHeader() as string, 'X-CSRF-Token': 'x'.repeat(43) }],
    ] as const) {
      const response = await login(headers);
      assert.equal(response.status, 403, what);
      assert.equal(((await response.json()) as ApiError).code, 'csrf', what);
    }
    const right = await login({ Cookie: anonymous.cookieHeader() as string, ...csrf });
    assert.equal(right.status, 401, 'past the CSRF check, the wrong password counts');

    const own = await fetch(`${server.url}/api/monitors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie as string },
      body: JSON.stringify(monitorBody),
    });
    assert.equal(own.status, 403, 'a session cookie alone is not enough');
  });

  test('the CSRF cookie is HttpOnly and SameSite=Strict, and stays the same', async () => {
    const fresh = await fetch(`${server.url}/api/auth/state`);
    const header = fresh.headers.get('set-cookie') ?? '';
    assert.match(header, /^uptime_csrf=[\w-]{43};/);
    assert.match(header, /HttpOnly/);
    assert.match(header, /SameSite=Strict/);
    const again = await fetch(`${server.url}/api/auth/state`, { headers: { Cookie: admin.cookieHeader() as string } });
    assert.equal(again.headers.get('set-cookie'), null);
    assert.equal(((await again.json()) as AuthState).csrfToken, admin.csrf);
  });

  test('invalid JSON is a clean 400', async () => {
    const response = await fetch(`${server.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookieHeader() as string, ...(await admin.csrfHeaders()) },
      body: '{nicht json',
    });
    assert.equal(response.status, 400);
    assert.ok(((await response.json()) as { error: string }).error);
  });

  // Last in this suite: the server closes a connection whose body it did not read, which
  // can reset the next request on that connection.
  test('bodies above 256 KB are refused, with and without a length header', async () => {
    const big = JSON.stringify({ username: 'a', password: 'x'.repeat(300 * 1024) });
    const csrf = { Cookie: admin.cookieHeader() as string, ...(await admin.csrfHeaders()) };
    const withLength = await fetch(`${server.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...csrf },
      body: big,
    });
    assert.equal(withLength.status, 413);
    assert.ok(((await withLength.json()) as { error: string }).error);

    const chunked = await fetch(`${server.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...csrf },
      duplex: 'half',
      body: new Blob([big]).stream(),
    } as RequestInit);
    assert.equal(chunked.status, 413);
  });

});

describe('monitor API', () => {
  let server: TestServer;
  let admin: Client;

  before(async () => {
    server = await freshServer({ config: { publicUrl: 'https://status.example.org' } });
    admin = await setupAdmin(server);
  });

  const create = async (input: MonitorInput): Promise<MonitorDetail> => {
    const { status, body } = await admin.json<MonitorDetail>('POST', '/api/monitors', input);
    assert.equal(status, 201, JSON.stringify(body));
    return body;
  };

  test('creates a monitor of each type, with the right target', async () => {
    const cases: [MonitorConfig, string][] = [
      [HTTP_CONFIG, 'https://intern.example.org/geheim'],
      [{ type: 'tcp', host: 'db.local', port: 5432 }, 'db.local:5432'],
      [{ type: 'ping', host: '192.0.2.1' }, '192.0.2.1'],
      [{ type: 'dns', host: 'example.org', recordType: 'A' }, 'example.org (A)'],
      [{ type: 'push', graceSeconds: 60 }, 'Push'],
      [{ type: 'certificate', host: 'example.org', port: 443, warnDays: 14 }, 'example.org:443'],
    ];
    for (const [config, target] of cases) {
      const detail = await create(monitorInput(config));
      assert.equal(detail.type, config.type);
      assert.equal(detail.target, target);
      assert.equal(detail.status === 'pending' || detail.status === 'up', true);
      assert.deepEqual(detail.config, config);
      assert.ok(detail.createdAt);
    }
  });

  test('a push monitor gets an absolute URL with a 32-byte token', async () => {
    const detail = await create(monitorInput({ type: 'push', graceSeconds: 60 }));
    assert.match(detail.pushUrl ?? '', /^https:\/\/status\.example\.org\/api\/push\/[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from((detail.pushUrl as string).split('/').pop() as string, 'base64url').length, 32);
    const other = await create(monitorInput(HTTP_CONFIG));
    assert.equal(other.pushUrl, null);
  });

  test('validation reports field errors in German and drops unknown fields', async () => {
    const bad = await admin.json('POST', '/api/monitors', {
      name: '',
      intervalSeconds: 5,
      timeoutSeconds: 100,
      retries: 11,
      retryIntervalSeconds: 1,
      config: { type: 'http', url: 'ftp://x', method: 'PUT', acceptedStatus: 'abc', followRedirects: true, ignoreTlsErrors: false, certWarnDays: 14 },
      channelIds: [],
    });
    assert.equal(bad.status, 400);
    assert.ok(bad.body.error);
    assert.equal(bad.body.fields.name, 'Bitte einen Namen angeben');
    assert.match(bad.body.fields.intervalSeconds, /zwischen 20 und 86400/);
    assert.match(bad.body.fields.timeoutSeconds, /zwischen 1 und 60/);
    assert.match(bad.body.fields.retries, /zwischen 0 und 10/);
    assert.match(bad.body.fields.retryIntervalSeconds, /zwischen 5 und 3600/);
    assert.match(bad.body.fields['config.url'], /http- oder https-URL/);
    assert.ok(bad.body.fields['config.method']);
    assert.match(bad.body.fields['config.acceptedStatus'], /200-299,301/);

    const unknownType = await admin.json('POST', '/api/monitors', { ...monitorInput(HTTP_CONFIG), config: { type: 'quantum' } });
    assert.equal(unknownType.status, 400);
    assert.ok(unknownType.body.fields['config.type'] ?? unknownType.body.fields.config);

    const extra = await admin.json<MonitorDetail>('POST', '/api/monitors', {
      ...monitorInput({ type: 'ping', host: 'a.example', evil: 1 } as unknown as MonitorConfig),
      status: 'up',
      id: 'mein-eigener',
    });
    assert.equal(extra.status, 201);
    assert.notEqual(extra.body.id, 'mein-eigener');
    assert.deepEqual(extra.body.config, { type: 'ping', host: 'a.example' });
  });

  test('host fields refuse what could be read as a command line option', async () => {
    for (const host of ['-f', '--flood', 'a b', 'a;b', '$(id)']) {
      const { status, body } = await admin.json('POST', '/api/monitors', monitorInput({ type: 'ping', host }));
      assert.equal(status, 400, host);
      assert.ok(body.fields['config.host'], host);
    }
  });

  test('empty optional fields count as not set', async () => {
    const detail = await create(
      monitorInput({ ...HTTP_CONFIG, keyword: '' } as MonitorConfig),
    );
    assert.equal((detail.config as { keyword?: string }).keyword, undefined);
    const dns = await create(monitorInput({ type: 'dns', host: 'example.org', recordType: 'MX', expected: '', resolver: '' }));
    assert.deepEqual(dns.config, { type: 'dns', host: 'example.org', recordType: 'MX' });
  });

  test('an unknown channel id is a field error', async () => {
    const { status, body } = await admin.json('POST', '/api/monitors', monitorInput(HTTP_CONFIG, { channelIds: ['gibt-es-nicht'] }));
    assert.equal(status, 400);
    assert.ok(body.fields['channelIds.0']);
  });

  test('read, update, delete and 404s', async () => {
    const detail = await create(monitorInput(HTTP_CONFIG, { name: 'Alt' }));
    const read = await admin.json<MonitorDetail>('GET', `/api/monitors/${detail.id}`);
    assert.equal(read.body.name, 'Alt');

    const updated = await admin.json<MonitorDetail>('PUT', `/api/monitors/${detail.id}`, monitorInput(HTTP_CONFIG, { name: 'Neu', intervalSeconds: 120 }));
    assert.equal(updated.status, 200);
    assert.equal(updated.body.name, 'Neu');
    assert.equal(updated.body.intervalSeconds, 120);

    const list = await admin.json<MonitorSummary[]>('GET', '/api/monitors');
    const row = list.body.find((item) => item.id === detail.id) as MonitorSummary;
    assert.equal(row.name, 'Neu');
    assert.equal('config' in row, false, 'the list has summaries only');

    assert.equal((await admin.json('DELETE', `/api/monitors/${detail.id}`)).status, 200);
    const gone = await admin.json('GET', `/api/monitors/${detail.id}`);
    assert.equal(gone.status, 404);
    assert.ok(gone.body.error);
    assert.equal((await admin.json('DELETE', `/api/monitors/${detail.id}`)).status, 404);
    assert.equal((await admin.json('PUT', `/api/monitors/${detail.id}`, monitorInput(HTTP_CONFIG))).status, 404);
  });

  test('accepts underscore DNS names and IPv6 addresses, and still refuses a leading dash', async () => {
    const test = (config: object) => admin.json('POST', '/api/monitors/test', { timeoutSeconds: 5, config });
    for (const host of ['_dmarc.example.com', '_acme-challenge.example.com', 'selector._domainkey.example.com', '::1']) {
      assert.equal((await test({ type: 'dns', host, recordType: 'TXT' })).status, 200, host);
    }
    for (const config of [{ type: 'tcp', host: '::1', port: 22 }, { type: 'ping', host: '::1' }, { type: 'certificate', host: '::1', port: 443, warnDays: 14 }]) {
      assert.equal((await test(config)).status, 200, config.type);
    }
    for (const host of ['-f', '-_dmarc.example.com', '--help', '$(id)', 'a b']) {
      const refused = await test({ type: 'dns', host, recordType: 'TXT' });
      assert.equal(refused.status, 400, host);
      assert.ok(refused.body.fields['config.host'], host);
    }
  });

  test('shows an IPv6 target with brackets, so the port can be told apart', async () => {
    const created = await admin.json<MonitorDetail>('POST', '/api/monitors', monitorInput({ type: 'tcp', host: '2001:db8::1', port: 443 }));
    assert.equal(created.status, 201);
    assert.equal(created.body.target, '[2001:db8::1]:443');
    await admin.json('DELETE', `/api/monitors/${created.body.id}`);
  });

  test('turning an active monitor into a push monitor through the API opens a new start', async () => {
    const created = await admin.json<MonitorDetail>('POST', '/api/monitors', monitorInput(HTTP_CONFIG));
    await waitFor(() => server.runtime.monitors.get(created.body.id)?.status === 'up', 3000, 'first check');
    const edited = await admin.json<MonitorDetail>('PUT', `/api/monitors/${created.body.id}`, monitorInput({ type: 'push', graceSeconds: 60 }));
    assert.equal(edited.status, 200);
    assert.equal(edited.body.status, 'pending');
    assert.equal(edited.body.lastCheckAt, null);
    assert.ok(edited.body.pushUrl);
    await admin.json('DELETE', `/api/monitors/${created.body.id}`);
  });

  test('POST /api/monitors/test runs once, saves nothing, and is not swallowed by :id', async () => {
    const before_ = (await admin.json<MonitorSummary[]>('GET', '/api/monitors')).body.length;
    const { status, body } = await admin.json('POST', '/api/monitors/test', { timeoutSeconds: 5, config: { type: 'tcp', host: 'localhost', port: 1 } });
    assert.equal(status, 200);
    assert.deepEqual(body, { status: 'up', latencyMs: 9, message: 'ok', certExpiresAt: null });
    assert.equal((await admin.json<MonitorSummary[]>('GET', '/api/monitors')).body.length, before_);

    const push = await admin.json('POST', '/api/monitors/test', { timeoutSeconds: 5, config: { type: 'push', graceSeconds: 1 } });
    assert.equal(push.status, 400);
  });

  test('pause, resume and check-now', async () => {
    const detail = await create(monitorInput(HTTP_CONFIG));
    const checked = await admin.json<MonitorDetail>('POST', `/api/monitors/${detail.id}/check-now`);
    assert.equal(checked.status, 200);
    assert.equal(checked.body.status, 'up');
    assert.equal(checked.body.lastLatencyMs, 9);
    assert.ok(checked.body.lastCheckAt);

    const paused = await admin.json<MonitorDetail>('POST', `/api/monitors/${detail.id}/pause`);
    assert.equal(paused.body.status, 'paused');
    assert.equal((await admin.json('POST', `/api/monitors/${detail.id}/check-now`)).status, 409);

    const resumed = await admin.json<MonitorDetail>('POST', `/api/monitors/${detail.id}/resume`);
    assert.ok(resumed.body.status === 'pending' || resumed.body.status === 'up');
    await waitFor(() => server.runtime.monitors.get(detail.id)?.status === 'up', 3000, 'status up');
  });

  test('uptime statistics, beats and history', async () => {
    const detail = await create(monitorInput(HTTP_CONFIG));
    const { monitors, scheduler, db } = server.runtime;
    scheduler.monitorStopped(detail.id);
    // Start from a clean slate: the scheduler may have run the first check already.
    db.prepare('DELETE FROM heartbeats WHERE monitor_id = ?').run(detail.id);
    db.prepare('DELETE FROM daily_stats WHERE monitor_id = ?').run(detail.id);
    const now = Date.now();
    const at = (ago: number) => now - ago;
    const results: ['up' | 'down', number, number | null][] = [
      ['up', 50 * 60_000, 10],
      ['up', 40 * 60_000, 30],
      ['down', 30 * 60_000, null],
      ['up', 20 * 60_000, 20],
    ];
    for (const [status, ago, latencyMs] of results) {
      monitors.applyResult(detail.id, { status, latencyMs, message: status, certExpiresAt: null, at: at(ago) });
    }

    const read = (await admin.json<MonitorDetail>('GET', `/api/monitors/${detail.id}`)).body;
    assert.equal(read.uptime24h, 75);
    assert.equal(read.uptime7d, 75);
    assert.equal(read.uptime30d, 75);
    assert.equal(read.uptime90d, 75);
    assert.equal(read.avgLatency24hMs, 20);
    assert.deepEqual(
      read.beats.slice(-4).map((beat) => [beat.at, beat.status, beat.latencyMs, beat.message]),
      [
        [at(50 * 60_000), 'up', 10, null],
        [at(40 * 60_000), 'up', 30, null],
        [at(30 * 60_000), 'down', null, 'down'],
        [at(20 * 60_000), 'up', 20, null],
      ],
    );

    const history = await admin.json<any[]>('GET', `/api/monitors/${detail.id}/history?range=1h`);
    assert.equal(history.status, 200);
    assert.equal(history.body.length, 4);
    assert.deepEqual(history.body.map((point) => [point.avgMs, point.up, point.down]), [[10, 1, 0], [30, 1, 0], [null, 0, 1], [20, 1, 0]]);
    assert.ok(history.body.every((point, index) => index === 0 || point.at > history.body[index - 1].at));
    assert.equal((await admin.json('GET', `/api/monitors/${detail.id}/history?range=5y`)).status, 400);

    const incidents = await admin.json<any[]>('GET', `/api/monitors/${detail.id}/incidents?limit=5`);
    assert.equal(incidents.body.length, 1);
    assert.equal(incidents.body[0].monitorId, detail.id);
    assert.equal(incidents.body[0].cause, 'down');
    assert.equal(incidents.body[0].resolvedAt, at(20 * 60_000));
    assert.equal((await admin.json('GET', `/api/monitors/${detail.id}/incidents?limit=0`)).status, 400);
  });

  test('history never returns more than 300 buckets', async () => {
    const detail = await create(monitorInput(HTTP_CONFIG));
    const { monitors, scheduler, db } = server.runtime;
    scheduler.monitorStopped(detail.id);
    const now = Date.now();
    const insert = db.prepare("INSERT INTO heartbeats (monitor_id, at, status, latency_ms) VALUES (?, ?, 'up', 5)");
    db.exec('BEGIN');
    for (let index = 0; index < 3000; index++) insert.run(detail.id, now - index * 3000);
    db.exec('COMMIT');
    const points = monitors.history(detail.id, '1h', now);
    assert.ok(points.length <= 300, String(points.length));
    assert.ok(points.length > 280);
    assert.ok(monitors.history(detail.id, '30d', now).length <= 300);
  });

  test('history counts warn separately and keeps it in up', async () => {
    const detail = await create(monitorInput(HTTP_CONFIG));
    const { monitors, scheduler, db } = server.runtime;
    scheduler.monitorStopped(detail.id);
    db.prepare('DELETE FROM heartbeats WHERE monitor_id = ?').run(detail.id);
    const now = Date.now();
    const insert = db.prepare('INSERT INTO heartbeats (monitor_id, at, status, latency_ms) VALUES (?, ?, ?, 5)');
    for (const status of ['up', 'warn', 'warn', 'pending', 'down']) insert.run(detail.id, now - 10 * 60_000, status);
    const points = monitors.history(detail.id, '1h', now);
    assert.deepEqual(points.map((point) => [point.up, point.warn, point.down]), [[3, 2, 1]]);
  });

  test('status bars of the last 24 hours in the monitor list', async () => {
    const a = await create(monitorInput(HTTP_CONFIG, { name: 'Balken A' }));
    const b = await create(monitorInput(HTTP_CONFIG, { name: 'Balken B' }));
    const { monitors, scheduler, db } = server.runtime;
    for (const id of [a.id, b.id]) {
      scheduler.monitorStopped(id);
      db.prepare('DELETE FROM heartbeats WHERE monitor_id = ?').run(id);
    }
    // A fixed time 10 minutes into a section, so the expected sections are easy to name.
    const now = Date.UTC(2026, 10, 11, 12, 10);
    const lastStart = Date.UTC(2026, 10, 11, 12, 0);
    const firstStart = lastStart - (STATUS_BAR_COUNT - 1) * STATUS_BAR_MS;
    const insert = db.prepare('INSERT INTO heartbeats (monitor_id, at, status) VALUES (?, ?, ?)');
    const beats: [string, number, string][] = [
      [a.id, firstStart - 1, 'down'], // before the window
      [a.id, firstStart, 'up'], // first millisecond of the oldest section
      [a.id, firstStart + STATUS_BAR_MS - 1, 'warn'], // last millisecond of the oldest section
      [a.id, lastStart + 60_000, 'up'],
      [a.id, lastStart + 120_000, 'warn'],
      [a.id, lastStart + 180_000, 'pending'], // does not count
      [a.id, lastStart + 240_000, 'down'],
      [a.id, lastStart + STATUS_BAR_MS, 'down'], // after the window
    ];
    for (const beat of beats) insert.run(...beat);

    const bars = monitors.statusBars(now);
    const barsA = bars.get(a.id);
    assert.ok(barsA);
    assert.equal(barsA.length, STATUS_BAR_COUNT);
    assert.deepEqual(barsA[0], { at: firstStart, end: firstStart + STATUS_BAR_MS, up: 1, warn: 1, down: 0 });
    assert.deepEqual(barsA.at(-1), { at: lastStart, end: lastStart + STATUS_BAR_MS, up: 1, warn: 1, down: 1 });
    assert.ok(barsA.slice(1, -1).every((bar) => bar.up + bar.warn + bar.down === 0));
    assert.equal(bars.has(b.id), false);

    const empty = emptyStatusBars(now);
    assert.equal(empty.length, STATUS_BAR_COUNT);
    assert.ok(empty.every((bar, index) => bar.at === firstStart + index * STATUS_BAR_MS && bar.end === bar.at + STATUS_BAR_MS));
    assert.ok(empty.every((bar) => bar.at % STATUS_BAR_MS === 0 && bar.up + bar.warn + bar.down === 0));
    assert.ok(empty[0]!.at <= now - DAY_MS + STATUS_BAR_MS && empty.at(-1)!.end > now);

    // The list route carries the bars for every monitor, all zero without data.
    const list = await admin.json<MonitorListItem[]>('GET', '/api/monitors');
    assert.equal(list.status, 200);
    for (const item of list.body) {
      assert.equal(item.bars24h.length, STATUS_BAR_COUNT);
      assert.ok(item.bars24h.every((bar, index) => index === 0 || bar.at === item.bars24h[index - 1]!.end));
    }
    const listedB = list.body.find((item) => item.id === b.id);
    assert.ok(listedB?.bars24h.every((bar) => bar.up + bar.warn + bar.down === 0));
  });
});

describe('channel API', () => {
  let server: TestServer;
  let admin: Client;
  const BOT_TOKEN = '987654321:AAFgeheimgeheimgeheimgeheimABC';
  const WEBHOOK = 'https://discord.com/api/webhooks/5555555/geheimerWebhookToken987654';

  before(async () => {
    server = await freshServer({
      overrides: { notifier: { backoffMs: [], deps: { fetch: async () => new Response(`kaputt ${BOT_TOKEN} ${WEBHOOK}`, { status: 403 }) } } },
    });
    admin = await setupAdmin(server);
  });

  test('secrets never appear in any GET or write response', async () => {
    const created = await admin.json<Channel>('POST', '/api/channels', {
      name: 'Telegram',
      enabled: true,
      defaultForNewMonitors: true,
      config: { type: 'telegram', botToken: BOT_TOKEN, chatId: '42' },
    });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.secretsSet, ['botToken']);

    const discord = await admin.json<Channel>('POST', '/api/channels', {
      name: 'Discord',
      enabled: true,
      defaultForNewMonitors: false,
      config: { type: 'discord', webhookUrl: WEBHOOK },
    });
    const smtp = await admin.json<Channel>('POST', '/api/channels', {
      name: 'Mail',
      enabled: true,
      defaultForNewMonitors: false,
      config: { type: 'email', host: 'smtp.example.org', port: 587, secure: false, username: 'u', password: 'smtp-geheim-123', from: 'a@b.de', to: 'c@d.de' },
    });
    assert.deepEqual(smtp.body.secretsSet, ['password']);

    const list = await admin.request('GET', '/api/channels');
    const text = await list.text();
    for (const secret of [BOT_TOKEN, WEBHOOK, 'geheimerWebhookToken', 'smtp-geheim-123']) {
      assert.ok(!text.includes(secret), secret);
      assert.ok(!JSON.stringify(created.body).includes(secret));
      assert.ok(!JSON.stringify(discord.body).includes(secret));
      assert.ok(!JSON.stringify(smtp.body).includes(secret));
    }
    const parsed = JSON.parse(text) as Channel[];
    assert.equal(parsed.length, 3);
    assert.ok(parsed.every((channel) => !('botToken' in channel.config) && !('webhookUrl' in channel.config) && !('password' in channel.config)));
  });

  test('PUT with an empty secret keeps it', async () => {
    const list = (await admin.json<Channel[]>('GET', '/api/channels')).body;
    const telegram = list.find((channel) => channel.config.type === 'telegram') as Channel;
    const updated = await admin.json<Channel>('PUT', `/api/channels/${telegram.id}`, {
      name: 'Umbenannt',
      enabled: false,
      defaultForNewMonitors: false,
      config: { type: 'telegram', botToken: '', chatId: '43' },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.name, 'Umbenannt');
    assert.deepEqual(updated.body.secretsSet, ['botToken']);
    const stored = server.runtime.channels.getStored(telegram.id)?.config as { botToken: string };
    assert.equal(stored.botToken, BOT_TOKEN);
  });

  test('the test button reports the failure with scrubbed text, also on later reads', async () => {
    const list = (await admin.json<Channel[]>('GET', '/api/channels')).body;
    const telegram = list.find((channel) => channel.config.type === 'telegram') as Channel;
    const test_ = await admin.json('POST', `/api/channels/${telegram.id}/test`);
    assert.equal(test_.status, 502);
    assert.match(test_.body.error, /HTTP 403/);
    assert.ok(!test_.body.error.includes(BOT_TOKEN));
    assert.ok(!test_.body.error.includes('geheimerWebhookToken'));

    const text = await (await admin.request('GET', '/api/channels')).text();
    assert.ok(!text.includes(BOT_TOKEN));
    assert.ok(!text.includes('AAFgeheim'));
    assert.ok(!text.includes('geheimerWebhookToken'));
    const after = (JSON.parse(text) as Channel[]).find((channel) => channel.id === telegram.id) as Channel;
    assert.match(after.lastError ?? '', /HTTP 403/);
    assert.ok(after.lastErrorAt);
  });

  test('webhook URLs are limited to the official hosts', async () => {
    const send = (config: unknown) => admin.json('POST', '/api/channels', { name: 'x', enabled: true, defaultForNewMonitors: false, config });
    const discord = await send({ type: 'discord', webhookUrl: 'https://evil.example/api/webhooks/1/x' });
    assert.equal(discord.status, 400);
    assert.ok(discord.body.fields['config.webhookUrl']);
    assert.ok(!JSON.stringify(discord.body).includes('evil.example'));
    assert.equal((await send({ type: 'slack', webhookUrl: 'http://hooks.slack.com/services/x' })).status, 400);
    assert.equal((await send({ type: 'discord' })).status, 400);
    assert.equal((await send({ type: 'email', host: 'h.example', port: 25, secure: false, from: 'a@b.de\r\nBcc: x@y', to: 'c@d.de' })).status, 400);
  });

  test('delete and 404', async () => {
    const list = (await admin.json<Channel[]>('GET', '/api/channels')).body;
    const id = (list[0] as Channel).id;
    assert.equal((await admin.json('DELETE', `/api/channels/${id}`)).status, 200);
    assert.equal((await admin.json('DELETE', `/api/channels/${id}`)).status, 404);
    assert.equal((await admin.json('POST', `/api/channels/${id}/test`)).status, 404);
    assert.equal((await admin.json('PUT', `/api/channels/${id}`, { name: 'x', enabled: true, defaultForNewMonitors: false, config: { type: 'slack', webhookUrl: 'https://hooks.slack.com/services/a' } })).status, 404);
  });
});

describe('alerting end to end', () => {
  test('an outage reaches the channels of the monitor, and the recovery follows', async () => {
    const sent: string[] = [];
    let outcome: 'up' | 'down' = 'up';
    const server = await freshServer({
      overrides: {
        scheduler: {
          check: async () =>
            outcome === 'up'
              ? { status: 'up', latencyMs: 1, message: 'ok', certExpiresAt: null }
              : { status: 'down', latencyMs: null, message: 'Statuscode 503', certExpiresAt: null },
        },
        notifier: {
          backoffMs: [],
          deps: {
            fetch: async (_url, init) => {
              sent.push((JSON.parse(String(init?.body)) as { text: string }).text);
              return new Response('{}');
            },
          },
        },
      },
    });
    const admin = await setupAdmin(server);
    const channel = await admin.json<Channel>('POST', '/api/channels', {
      name: 'T',
      enabled: true,
      defaultForNewMonitors: true,
      config: { type: 'telegram', botToken: '1:abc', chatId: '1' },
    });
    const monitor = await admin.json<MonitorDetail>('POST', '/api/monitors', monitorInput(HTTP_CONFIG, { name: 'Website', channelIds: [channel.body.id] }));
    assert.deepEqual(monitor.body.channelIds, [channel.body.id]);

    await waitFor(() => server.runtime.monitors.get(monitor.body.id)?.status === 'up', 3000, 'first check');
    assert.equal(sent.length, 0, 'pending -> up raises no alarm');

    outcome = 'down';
    await admin.json('POST', `/api/monitors/${monitor.body.id}/check-now`);
    await waitFor(() => sent.length === 1, 3000, 'down alert');
    assert.equal(sent[0], '🔴 Website ist ausgefallen: Statuscode 503');

    outcome = 'up';
    await admin.json('POST', `/api/monitors/${monitor.body.id}/check-now`);
    await waitFor(() => sent.length === 2, 3000, 'recovery alert');
    assert.match(sent[1] as string, /^🟢 Website ist wieder erreichbar, Ausfalldauer \d+ Sek\.$/);

    const incidents = await admin.json<any[]>('GET', `/api/monitors/${monitor.body.id}/incidents`);
    assert.equal(incidents.body.length, 1);
    assert.ok(incidents.body[0].resolvedAt);
  });
});

describe('push route', () => {
  let server: TestServer;
  let admin: Client;
  let path = '';
  let id = '';

  before(async () => {
    server = await freshServer();
    admin = await setupAdmin(server);
    const { body } = await admin.json<MonitorDetail>('POST', '/api/monitors', monitorInput({ type: 'push', graceSeconds: 60 }, { name: 'Cron' }));
    path = new URL(body.pushUrl as string).pathname;
    id = body.id;
  });

  test('GET and POST work without a session, content type or matching origin', async () => {
    const get = await fetch(`${server.url}${path}?status=up&ping=12.4&msg=alles%20gut`);
    assert.equal(get.status, 200);
    assert.deepEqual(await get.json(), { ok: true });
    const row = server.runtime.monitors.get(id);
    assert.equal(row?.status, 'up');
    assert.equal(row?.last_latency_ms, 12);
    assert.equal(row?.last_message, 'alles gut');

    const post = await fetch(`${server.url}${path}`, { method: 'POST', headers: { Origin: 'https://cron.example' } });
    assert.equal(post.status, 200);
    assert.equal(server.runtime.monitors.get(id)?.last_message, 'Signal empfangen');
  });

  test('msg is cut to 200 characters and control characters are removed', async () => {
    await fetch(`${server.url}${path}?msg=${'x'.repeat(500)}`);
    assert.equal((server.runtime.monitors.get(id)?.last_message as string).length, 200);
    await fetch(`${server.url}${path}?msg=a%0D%0Ab`);
    assert.equal(server.runtime.monitors.get(id)?.last_message, 'a b');
  });

  test('status=down opens an incident with the message, status=up closes it', async () => {
    await fetch(`${server.url}${path}?status=down&msg=Backup%20fehlgeschlagen`);
    const row = server.runtime.monitors.get(id);
    assert.equal(row?.status, 'down');
    assert.equal(server.runtime.monitors.incidents(id, 1)[0]?.cause, 'Backup fehlgeschlagen');
    await fetch(`${server.url}${path}`);
    assert.equal(server.runtime.monitors.get(id)?.status, 'up');
    assert.ok(server.runtime.monitors.incidents(id, 1)[0]?.resolvedAt);
  });

  test('invalid input is refused', async () => {
    assert.equal((await fetch(`${server.url}${path}?status=vielleicht`)).status, 400);
    assert.equal((await fetch(`${server.url}/api/push/zu-kurz`)).status, 404);
    assert.equal((await fetch(`${server.url}/api/push/${'a'.repeat(43)}`)).status, 404);
  });

  test('bad ping values are ignored', async () => {
    await fetch(`${server.url}${path}?ping=abc`);
    assert.equal(server.runtime.monitors.get(id)?.last_latency_ms, null);
    await fetch(`${server.url}${path}?ping=-5`);
    assert.equal(server.runtime.monitors.get(id)?.last_latency_ms, null);
  });

  test('a paused monitor accepts signals but does not change', async () => {
    await admin.json('POST', `/api/monitors/${id}/pause`);
    const response = await fetch(`${server.url}${path}?status=down`);
    assert.equal(response.status, 200);
    assert.equal(server.runtime.monitors.get(id)?.status, 'paused');
    await admin.json('POST', `/api/monitors/${id}/resume`);
  });

  test('check-now is refused for a push monitor', async () => {
    assert.equal((await admin.json('POST', `/api/monitors/${id}/check-now`)).status, 400);
  });

  test('at most 60 requests per token per minute', async () => {
    const limited = await freshServer();
    const client = await setupAdmin(limited);
    const { body } = await client.json<MonitorDetail>('POST', '/api/monitors', monitorInput({ type: 'push', graceSeconds: 60 }));
    const url = `${limited.url}${new URL(body.pushUrl as string).pathname}`;
    const statuses: number[] = [];
    for (let index = 0; index < 61; index++) statuses.push((await fetch(url)).status);
    assert.ok(statuses.slice(0, 60).every((status) => status === 200));
    assert.equal(statuses[60], 429);
  });
});

describe('public status endpoint', () => {
  // Distinctive values, so that a substring search over the response proves absence.
  const SECRET_HOST = 'geheimer-host.intern.example';
  const SECRET_PORT = 54321;
  const SECRET_MESSAGE = 'Interner-Fehler-XYZ-Statuscode-599';
  const SECRET_LATENCY = 987654;
  const SECRET_GROUP = 'Geheime-Monitorgruppe-QRS';

  let server: TestServer;
  let admin: Client;
  const fixtures: { http: MonitorDetail; tcp: MonitorDetail; push: MonitorDetail; hidden: MonitorDetail } = {} as never;

  before(async () => {
    server = await freshServer({ overrides: { scheduler: { check: async () => ({ status: 'up', latencyMs: SECRET_LATENCY, message: SECRET_MESSAGE, certExpiresAt: 2_000_000_000_000 }) } } });
    admin = await setupAdmin(server);
    const create = async (input: MonitorInput) => (await admin.json<MonitorDetail>('POST', '/api/monitors', input)).body;
    fixtures.http = await create(monitorInput({ ...HTTP_CONFIG, url: `https://${SECRET_HOST}:${SECRET_PORT}/admin/geheimer-pfad` }, { name: 'Interner Monitorname A', group: SECRET_GROUP }));
    fixtures.tcp = await create(monitorInput({ type: 'tcp', host: SECRET_HOST, port: SECRET_PORT }, { name: 'Interner Monitorname B', group: SECRET_GROUP }));
    fixtures.push = await create(monitorInput({ type: 'push', graceSeconds: 60 }, { name: 'Interner Monitorname C' }));
    fixtures.hidden = await create(monitorInput(HTTP_CONFIG, { name: 'Nicht freigegeben' }));

    const { monitors, scheduler } = server.runtime;
    for (const monitor of Object.values(fixtures)) {
      await waitFor(() => monitor.type === 'push' || monitors.get(monitor.id)?.status === 'up', 3000, 'first check');
      scheduler.monitorStopped(monitor.id);
    }
    const at = Date.now();
    monitors.applyResult(fixtures.tcp.id, { status: 'down', latencyMs: SECRET_LATENCY, message: SECRET_MESSAGE, certExpiresAt: null, at });
    monitors.applyResult(fixtures.hidden.id, { status: 'down', latencyMs: SECRET_LATENCY, message: SECRET_MESSAGE, certExpiresAt: null, at });
    monitors.applyResult(fixtures.push.id, { status: 'up', latencyMs: SECRET_LATENCY, message: SECRET_MESSAGE, certExpiresAt: null, at }, { signal: true });
  });

  type Enabled = Extract<PublicStatusResponse, { enabled: true }>;
  const page = (overrides: Partial<StatusPageInput> = {}): StatusPageInput => ({
    slug: 'status',
    enabled: true,
    title: 'Unser Status',
    description: 'Beschreibung',
    range: '90d',
    monitors: [],
    ...overrides,
  });
  const readPublic = async (slug?: string): Promise<{ response: Response; text: string; body: PublicStatusResponse }> => {
    server.runtime.statusPage.invalidate();
    const response = await fetch(`${server.url}/api/public/status${slug === undefined ? '' : `/${slug}`}`);
    const text = await response.text();
    return { response, text, body: JSON.parse(text) as PublicStatusResponse };
  };
  let mainId = '';

  test('without a page: exactly { enabled: false }, without a login', async () => {
    for (const slug of [undefined, 'status', 'gibt-es-nicht', 'Ungültig!', 'x'.repeat(200)]) {
      const { response, body } = await readPublic(slug === undefined ? undefined : encodeURIComponent(slug));
      assert.equal(response.status, 200, String(slug));
      assert.deepEqual(body, { enabled: false });
      assert.equal(response.headers.get('cache-control'), 'public, max-age=30');
    }
  });

  test('contains only the released monitors and no internal value', async () => {
    const saved = await admin.json<StatusPageConfig>(
      'POST',
      '/api/status-pages',
      page({
        monitors: [
          { monitorId: fixtures.http.id, publicName: 'Website', group: 'Dienste' },
          { monitorId: fixtures.tcp.id, publicName: 'Datenbank', group: 'Technik' },
          { monitorId: fixtures.push.id, publicName: 'Backup', group: 'Dienste' },
        ],
      }),
    );
    assert.equal(saved.status, 201);
    mainId = saved.body.id;

    const { text, body: raw } = await readPublic('status');
    const body = raw as Enabled;

    const forbidden = [
      SECRET_HOST,
      String(SECRET_PORT),
      'geheimer-pfad',
      'https://',
      SECRET_MESSAGE,
      SECRET_GROUP,
      'group_name',
      'Statuscode',
      String(SECRET_LATENCY),
      'Nicht freigegeben',
      'Interner Monitorname',
      'target',
      'latency',
      'message',
      'lastMessage',
      'cause',
      'config',
      'host',
      'port',
      'url',
      'monitorId',
      'pushUrl',
      'push_token',
      'certExpiresAt',
      'slug',
      mainId,
      ...Object.values(fixtures).map((monitor) => monitor.id),
      ...Object.values(fixtures).flatMap((monitor) => (monitor.pushUrl ? [monitor.pushUrl.split('/').pop() as string] : [])),
    ];
    for (const value of forbidden) {
      assert.ok(!text.toLowerCase().includes(value.toLowerCase()), `response contains "${value}"`);
    }

    // Allowlist of the exact shape, so a new field fails this test by default.
    assert.deepEqual(Object.keys(body).sort(), ['description', 'enabled', 'groups', 'incidents', 'overall', 'range', 'title', 'updatedAt']);
    assert.equal(body.title, 'Unser Status');
    assert.equal(body.range, '90d');
    assert.equal(body.overall, 'outage');
    assert.deepEqual(body.groups.map((group) => group.name), ['Dienste', 'Technik']);
    assert.deepEqual(body.groups.map((group) => group.monitors.map((monitor) => monitor.name)), [['Website', 'Backup'], ['Datenbank']]);

    for (const group of body.groups) {
      assert.deepEqual(Object.keys(group).sort(), ['monitors', 'name']);
      for (const monitor of group.monitors) {
        assert.deepEqual(Object.keys(monitor).sort(), ['bars', 'key', 'name', 'status', 'uptime']);
        assert.equal(monitor.bars.length, 90);
        for (const bar of monitor.bars) assert.deepEqual(Object.keys(bar).sort(), ['end', 'start', 'uptime']);
      }
    }
    assert.equal(body.incidents.length, 1, 'the incident of the hidden monitor stays hidden');
    assert.deepEqual(Object.keys(body.incidents[0] as object).sort(), ['monitorName', 'resolvedAt', 'startedAt']);
    assert.equal(body.incidents[0]?.monitorName, 'Datenbank');
  });

  test('plain /status shows the first enabled page, and the address ignores case', async () => {
    const { updatedAt: _a, ...plain } = (await readPublic()).body as Enabled;
    const { updatedAt: _b, ...addressed } = (await readPublic('status')).body as Enabled;
    assert.deepEqual(plain, addressed);
    assert.equal(((await readPublic('STATUS')).body as Enabled).title, 'Unser Status');
  });

  test('entry keys are opaque and stable', async () => {
    const first = (await readPublic('status')).body as Enabled;
    const second = (await readPublic('status')).body as Enabled;
    const keys = first.groups.flatMap((group) => group.monitors.map((monitor) => monitor.key));
    assert.deepEqual(keys, second.groups.flatMap((group) => group.monitors.map((monitor) => monitor.key)));
    assert.equal(new Set(keys).size, keys.length);
    for (const key of keys) {
      assert.ok(!Object.values(fixtures).some((monitor) => monitor.id.includes(key) || key.includes(monitor.id)));
    }
  });

  test('days run oldest first, end today, and carry the daily uptime', async () => {
    const body = (await readPublic('status')).body as Enabled;
    const monitor = body.groups[1]?.monitors[0];
    const now = Date.now();
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    assert.equal(monitor?.bars.at(-1)?.start, midnight.getTime());
    assert.ok((monitor?.bars.at(-1)?.end ?? 0) > now);
    assert.equal(dayKey(monitor?.bars[0]?.start ?? 0), dayKey(now, -89));
    assert.ok(monitor?.bars.every((bar, index) => index === 0 || bar.start === monitor.bars[index - 1]?.end), 'the days touch');
    assert.equal(monitor?.bars[10]?.uptime, null, 'null when no check ran that day');
    assert.equal(monitor?.bars.at(-1)?.uptime, 50);
    assert.equal(monitor?.uptime, 50);
    assert.equal(monitor?.status, 'outage');
  });

  test('each range has its own bars', async () => {
    const expected: [StatusPageInput['range'], number, number][] = [
      ['24h', 24, 60 * 60_000],
      ['7d', 28, 6 * 60 * 60_000],
      ['30d', 30, 0],
    ];
    for (const [range, count, span] of expected) {
      const slug = `zeitraum-${range}`;
      const created = await admin.json<StatusPageConfig>('POST', '/api/status-pages', page({ slug, range, monitors: [{ monitorId: fixtures.tcp.id, publicName: 'DB', group: '' }] }));
      assert.equal(created.status, 201);
      assert.equal(created.body.range, range);
      const body = (await readPublic(slug)).body as Enabled;
      assert.equal(body.range, range);
      const bars = body.groups[0]?.monitors[0]?.bars ?? [];
      assert.equal(bars.length, count, range);
      if (span) assert.ok(bars.every((bar) => bar.end - bar.start === span), range);
      assert.ok(bars.at(-1)!.start <= Date.now() && bars.at(-1)!.end > Date.now(), `${range} ends with the current span`);
      assert.equal(bars.at(-1)?.uptime, 50, `${range}: one up and one down check just now`);
      assert.equal(body.groups[0]?.monitors[0]?.uptime, 50);
      await admin.json('DELETE', `/api/status-pages/${created.body.id}`);
    }
  });

  test('pages are separate: each has its own address, monitors and switch', async () => {
    const other = await admin.json<StatusPageConfig>('POST', '/api/status-pages', page({ slug: 'homelab', title: 'HomeLab', enabled: false, monitors: [{ monitorId: fixtures.http.id, publicName: 'NAS', group: '' }] }));
    assert.equal(other.status, 201);
    assert.deepEqual((await readPublic('homelab')).body, { enabled: false }, 'a disabled page says no more than an unknown one');

    const enabled = await admin.json<StatusPageConfig>('PUT', `/api/status-pages/${other.body.id}`, { ...page({ slug: 'homelab', title: 'HomeLab', monitors: other.body.monitors }) });
    assert.equal(enabled.status, 200);
    const homelab = (await readPublic('homelab')).body as Enabled;
    assert.equal(homelab.title, 'HomeLab');
    assert.deepEqual(homelab.groups.flatMap((group) => group.monitors.map((monitor) => monitor.name)), ['NAS']);
    assert.equal(((await readPublic('status')).body as Enabled).title, 'Unser Status');

    const list = await admin.json<StatusPageConfig[]>('GET', '/api/status-pages');
    assert.deepEqual(list.body.map((entry) => entry.slug), ['status', 'homelab']);

    assert.equal((await admin.json('DELETE', `/api/status-pages/${other.body.id}`)).status, 200);
    assert.deepEqual((await readPublic('homelab')).body, { enabled: false });
    assert.equal((await admin.json('DELETE', `/api/status-pages/${other.body.id}`)).status, 404);
    assert.equal((await admin.json('GET', `/api/status-pages/${other.body.id}`)).status, 404);
  });

  test('an address is checked and must be free', async () => {
    const taken = await admin.json('POST', '/api/status-pages', page({ slug: 'Status' }));
    assert.equal(taken.status, 400);
    assert.ok(taken.body.fields.slug);
    for (const slug of ['', 'mit leerzeichen', 'umlaut-ä', '-vorne', 'hinten-', 'dop--pelt', 'a/b', 'x'.repeat(61)]) {
      const response = await admin.json('POST', '/api/status-pages', page({ slug }));
      assert.equal(response.status, 400, JSON.stringify(slug));
      assert.ok(response.body.fields.slug, JSON.stringify(slug));
    }
    const upper = await admin.json<StatusPageConfig>('POST', '/api/status-pages', page({ slug: '  Gross-Klein ' }));
    assert.equal(upper.body.slug, 'gross-klein', 'stored in lower case');
    const same = await admin.json<StatusPageConfig>('PUT', `/api/status-pages/${upper.body.id}`, page({ slug: 'gross-klein', title: 'Neu' }));
    assert.equal(same.status, 200, 'a page keeps its own address');
    assert.equal((await admin.json('PUT', `/api/status-pages/${upper.body.id}`, page({ range: '1y' as never, slug: 'gross-klein' }))).status, 400);
    await admin.json('DELETE', `/api/status-pages/${upper.body.id}`);
    assert.equal((await admin.json('PUT', '/api/status-pages/gibt-es-nicht', page({ slug: 'neu' }))).status, 404);
  });

  test('the answer is cached for 30 s per page, and a change takes effect at once', async () => {
    let now = Date.now();
    const { db, monitors } = server.runtime;
    // A second service on the same database, with a clock under test control.
    const { StatusPageService, PUBLIC_CACHE_MS } = await import('./statuspage.ts');
    const service = new StatusPageService(db, monitors, () => now);
    const first = service.getPublic('status');
    assert.equal(service.getPublic('status'), first, 'same object from the cache');
    now += PUBLIC_CACHE_MS - 1;
    assert.equal(service.getPublic('status'), first);
    now += 2;
    assert.notEqual(service.getPublic('status'), first);

    const cached = service.getPublic('status');
    const config = service.get(mainId) as StatusPageConfig;
    service.update(mainId, { ...config, title: 'Neuer Titel' });
    assert.notEqual(service.getPublic('status'), cached);
    service.update(mainId, config);
  });

  test('a deleted monitor disappears from every page', async () => {
    const second = await admin.json<StatusPageConfig>('POST', '/api/status-pages', page({ slug: 'zweite', monitors: [{ monitorId: fixtures.push.id, publicName: 'Backup', group: '' }] }));
    assert.equal((await admin.json('DELETE', `/api/monitors/${fixtures.push.id}`)).status, 200);
    for (const id of [mainId, second.body.id]) {
      const config = await admin.json<StatusPageConfig>('GET', `/api/status-pages/${id}`);
      assert.equal(config.body.monitors.some((entry) => entry.monitorId === fixtures.push.id), false);
    }
    await admin.json('DELETE', `/api/status-pages/${second.body.id}`);
  });

  test('saving refuses unknown and duplicate monitors', async () => {
    const send = (monitors: unknown[]) => admin.json('PUT', `/api/status-pages/${mainId}`, { ...page(), monitors });
    const unknown = await send([{ monitorId: 'nein', publicName: 'X', group: '' }]);
    assert.equal(unknown.status, 400);
    assert.ok(unknown.body.fields['monitors.0.monitorId']);
    const duplicate = await send([
      { monitorId: fixtures.http.id, publicName: 'A', group: '' },
      { monitorId: fixtures.http.id, publicName: 'B', group: '' },
    ]);
    assert.equal(duplicate.status, 400);
    assert.ok(duplicate.body.fields['monitors.1.monitorId']);
    const noName = await send([{ monitorId: fixtures.http.id, publicName: '', group: '' }]);
    assert.equal(noName.status, 400);
  });

  test('at most 50 pages', async () => {
    const { MAX_STATUS_PAGES } = await import('./statuspage.ts');
    const created: string[] = [];
    while (server.runtime.statusPage.count() < MAX_STATUS_PAGES) {
      created.push((await admin.json<StatusPageConfig>('POST', '/api/status-pages', page({ slug: `seite-${created.length}` }))).body.id);
    }
    const refused = await admin.json('POST', '/api/status-pages', page({ slug: 'eine-zu-viel' }));
    assert.equal(refused.status, 400);
    for (const id of created) await admin.json('DELETE', `/api/status-pages/${id}`);
  });

  test('overall state: nothing shown, all paused, degraded', async () => {
    const { StatusPageService } = await import('./statuspage.ts');
    const { monitors, db } = server.runtime;
    const service = new StatusPageService(db, monitors);
    const overall = (): string => (service.getPublic('status') as Enabled).overall;
    const config = service.get(mainId) as StatusPageConfig;

    service.update(mainId, { ...config, monitors: [] });
    assert.equal(overall(), 'unknown');

    service.update(mainId, { ...config, monitors: [{ monitorId: fixtures.http.id, publicName: 'A', group: '' }] });
    assert.equal(overall(), 'operational');

    monitors.pause(fixtures.http.id, Date.now());
    service.invalidate();
    assert.equal(overall(), 'paused');
    monitors.resume(fixtures.http.id, Date.now());
    service.invalidate();
    assert.equal(overall(), 'unknown');

    monitors.applyResult(fixtures.http.id, { status: 'warn', latencyMs: 1, message: 'm', certExpiresAt: Date.now() + DAY_MS, at: Date.now() });
    service.invalidate();
    assert.equal(overall(), 'degraded');
  });
});

describe('live events', () => {
  /** Reads SSE frames until `stop` says enough, or the stream ends. */
  async function readEvents(response: Response, stop: (events: { event: string; data: any }[]) => boolean) {
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    const events: { event: string; data: any }[] = [];
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { events, ended: true };
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const event = /^event: (.*)$/m.exec(frame)?.[1] ?? '';
        const data = /^data: (.*)$/m.exec(frame)?.[1] ?? 'null';
        events.push({ event, data: JSON.parse(data) });
      }
      if (stop(events)) {
        await reader.cancel();
        return { events, ended: false };
      }
    }
  }

  test('streams monitor changes, deletions and keepalives', async () => {
    const server = await freshServer({ overrides: { app: { sseKeepaliveMs: 30 } } });
    const admin = await setupAdmin(server);
    const stream = await admin.request('GET', '/api/events');
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);

    const reading = readEvents(stream, (events) => events.some((item) => item.event === 'deleted') && events.filter((item) => item.event === 'ping').length >= 2);

    const created = await admin.json<MonitorDetail>('POST', '/api/monitors', monitorInput(HTTP_CONFIG, { name: 'Live' }));
    await waitFor(() => server.runtime.monitors.get(created.body.id)?.status === 'up', 3000, 'first check');
    await admin.json('DELETE', `/api/monitors/${created.body.id}`);

    const { events } = await reading;
    const updates = events.filter((item) => item.event === 'monitor');
    assert.ok(updates.length >= 2, 'created and checked');
    assert.equal(updates[0]?.data.name, 'Live');
    assert.equal(updates.at(-1)?.data.status, 'up');
    assert.equal(updates.at(-1)?.data.beats.at(-1)?.status, 'up', 'the bars move along live');
    assert.deepEqual(events.find((item) => item.event === 'deleted')?.data, { id: created.body.id });
    assert.deepEqual(events.find((item) => item.event === 'ping')?.data, {});
  });

  test('logging out ends a stream that is already open', async () => {
    const server = await freshServer({ overrides: { app: { sseKeepaliveMs: 20 } } });
    const admin = await setupAdmin(server);
    const stream = await admin.request('GET', '/api/events');
    const reading = readEvents(stream, () => false);
    await sleep(30);
    await admin.json('POST', '/api/auth/logout');
    const { ended } = await reading;
    assert.equal(ended, true);
  });

  test('logging out ends the stream at once, without waiting for the keepalive', async () => {
    const server = await freshServer({ overrides: { app: { sseKeepaliveMs: 60_000 } } });
    const admin = await setupAdmin(server);
    const stream = await admin.request('GET', '/api/events');
    const reading = readEvents(stream, () => false);
    await waitFor(() => server.runtime.bus.size === 1, 3000, 'the subscription');

    await admin.json('POST', '/api/auth/logout');
    const outcome = await Promise.race([reading, sleep(2000).then(() => 'still open' as const)]);
    assert.notEqual(outcome, 'still open');
    assert.equal(server.runtime.bus.size, 0, 'nothing published from now on can reach it');
  });

  test('a password change ends the other sessions\' streams at once and keeps its own', async () => {
    const server = await freshServer({ overrides: { app: { sseKeepaliveMs: 60_000 } } });
    const admin = await setupAdmin(server);
    const other = new Client(server.url);
    await other.json('POST', '/api/auth/login', { username: 'admin', password: TEST_PASSWORD });

    const seenByOwn: string[] = [];
    const own = readEvents(await admin.request('GET', '/api/events'), (events) => {
      seenByOwn.splice(0, seenByOwn.length, ...events.map((item) => item.event));
      return events.some((item) => item.event === 'deleted');
    });
    const foreign = readEvents(await other.request('GET', '/api/events'), () => false);
    await waitFor(() => server.runtime.bus.size === 2, 3000, 'both subscriptions');

    const changed = await admin.json('POST', '/api/auth/password', { currentPassword: TEST_PASSWORD, newPassword: 'ganz-neues-passwort' });
    assert.equal(changed.status, 200);
    const outcome = await Promise.race([foreign, sleep(2000).then(() => 'still open' as const)]);
    assert.notEqual(outcome, 'still open');
    assert.equal(server.runtime.bus.size, 1, 'the session that made the change keeps its stream');

    server.runtime.bus.publish({ event: 'deleted', data: { id: 'x' } });
    const kept = await own;
    assert.equal(kept.ended, false);
    assert.ok(kept.events.some((item) => item.event === 'deleted'));
  });

  test('HEAD answers like the stream but opens none', async () => {
    const server = await freshServer();
    const admin = await setupAdmin(server);
    for (let index = 0; index < 20; index++) {
      const response = await fetch(`${server.url}/api/events`, { method: 'HEAD', headers: { Cookie: admin.cookie as string } });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    }
    assert.equal(server.runtime.bus.size, 0);

    const anonymous = await fetch(`${server.url}/api/events`, { method: 'HEAD' });
    assert.equal(anonymous.status, 401);
  });

  test('stopping the server ends open streams', async () => {
    const server = await freshServer();
    const admin = await setupAdmin(server);
    const stream = await admin.request('GET', '/api/events');
    const reading = readEvents(stream, () => false).catch(() => ({ ended: true }));
    await sleep(20);
    await server.close();
    assert.equal((await reading).ended, true);
  });
});

describe('health', () => {
  test('reports the scheduler state, without a login', async () => {
    const server = await freshServer();
    const response = await fetch(`${server.url}/api/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, schedulerRunning: true });
  });

  test('is 503 when the scheduler is not running', async () => {
    const server = await startServer({ startScheduler: false });
    const response = await fetch(`${server.url}/api/health`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { ok: false, schedulerRunning: false });
  });
});

describe('static files', () => {
  let server: TestServer;

  before(async () => {
    const webRoot = tempDir();
    mkdirSync(join(webRoot, 'assets'));
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>App</title>');
    writeFileSync(join(webRoot, 'assets', 'app-abc123.js'), 'console.log(1)');
    server = await freshServer({ config: { webRoot } });
  });

  test('serves the build and falls back to index.html for client routes', async () => {
    for (const path of ['/', '/monitors/123', '/status', '/channels']) {
      const response = await fetch(server.url + path);
      assert.equal(response.status, 200, path);
      assert.match(await response.text(), /<title>App<\/title>/, path);
      assert.equal(response.headers.get('cache-control'), 'no-cache', path);
    }
  });

  test('hashed assets are cached for a long time, missing ones are a 404', async () => {
    const asset = await fetch(`${server.url}/assets/app-abc123.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') ?? '', /javascript/);
    assert.match(asset.headers.get('cache-control') ?? '', /immutable/);
    assert.equal((await fetch(`${server.url}/assets/fehlt.js`)).status, 404);
  });

  test('unknown API paths never fall through to the app', async () => {
    const response = await fetch(`${server.url}/api/gibt-es-nicht`);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('content-type') ?? '', /json/);
  });

  test('path traversal does not leave the web root', async () => {
    const raw = await new Promise<string>((resolve, reject) => {
      import('node:net').then(({ connect }) => {
        const socket = connect(server.port, '127.0.0.1', () => {
          socket.write('GET /../../../../etc/passwd HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
        });
        let data = '';
        socket.on('data', (chunk) => (data += chunk.toString()));
        socket.on('end', () => resolve(data));
        socket.on('error', reject);
      });
    });
    assert.ok(!raw.includes('root:'));
  });
});

describe('storage and config', () => {
  test('the database file has mode 600 and WAL is on', async () => {
    const server = await freshServer();
    const file = join(server.runtime.config.dataDir, 'uptime.db');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const mode = server.runtime.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    assert.equal(mode.journal_mode, 'wal');
    const version = server.runtime.db.prepare('PRAGMA user_version').get() as { user_version: number };
    assert.equal(version.user_version, 4);
  });

  test('config defaults and validation', () => {
    const config = loadConfig({});
    assert.equal(config.port, 3001);
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.retentionDays, 30);
    assert.equal(config.trustProxy, false);
    assert.equal(config.secureCookies, false);
    assert.equal(config.publicUrl, null);

    const custom = loadConfig({ PUBLIC_URL: 'https://status.example.org/', TRUST_PROXY: '1', PORT: '8080', RETENTION_DAYS: '7' });
    assert.equal(custom.publicUrl, 'https://status.example.org');
    assert.equal(custom.secureCookies, true);
    assert.equal(custom.trustProxy, true);
    assert.equal(custom.port, 8080);
    assert.equal(custom.retentionDays, 7);

    assert.equal(loadConfig({ TRUST_PROXY: 'true' }).trustProxy, false, 'only exactly "1" enables it');
    assert.throws(() => loadConfig({ PORT: 'abc' }));
    assert.throws(() => loadConfig({ RETENTION_DAYS: '0' }));
    assert.throws(() => loadConfig({ PUBLIC_URL: 'ftp://x' }));
  });
});
