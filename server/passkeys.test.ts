import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { loadConfig } from './config.ts';
import { AttemptGuard } from './ratelimit.ts';
import { CHALLENGE_TTL_MS, ChallengeStore } from './passkeys.ts';
import { PASSKEYS_UNAVAILABLE } from './passkey-routes.ts';
import { Client, TEST_PASSWORD, setupAdmin, startServer, type TestServer } from './test-helpers.ts';

const ORIGIN = 'https://uptime.example.com';
const RP_ID = 'uptime.example.com';
const ICLOUD = 'fbfc3007-154e-4ecc-8c0b-6e020557d7bd';

const b64 = (bytes: Uint8Array | Buffer): string => Buffer.from(bytes).toString('base64url');
const sha256 = (data: Uint8Array | string): Buffer => createHash('sha256').update(data).digest();

/** A software authenticator: one P-256 key, "none" attestation, a counter that goes up. */
class SoftAuthenticator {
  readonly credentialId = randomBytes(16);
  private readonly key: KeyObject;
  private readonly cose: Uint8Array;
  private readonly rpId: string;
  private readonly origin: string;
  counter = 0;
  userHandle: string | undefined;

  constructor(rpId = RP_ID, origin = ORIGIN) {
    this.rpId = rpId;
    this.origin = origin;
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.key = privateKey;
    const jwk = publicKey.export({ format: 'jwk' });
    this.cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x as string, 'base64url')],
        [-3, Buffer.from(jwk.y as string, 'base64url')],
      ]),
    );
  }

  get id(): string {
    return b64(this.credentialId);
  }

  private clientData(type: string, challenge: string, origin = this.origin): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  private authData(flags: number, attested?: Buffer): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    return Buffer.concat([sha256(this.rpId), Buffer.from([flags]), count, attested ?? Buffer.alloc(0)]);
  }

  register(options: { challenge: string; user: { id: string } }, aaguid = ICLOUD): Record<string, unknown> {
    this.userHandle = options.user.id;
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const attested = Buffer.concat([Buffer.from(aaguid.replace(/-/g, ''), 'hex'), idLength, this.credentialId, Buffer.from(this.cose)]);
    const attestationObject = isoCBOR.encode(
      new Map<string, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', new Uint8Array(this.authData(0x45, attested))],
      ]) as never,
    );
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: { clientDataJSON: b64(this.clientData('webauthn.create', options.challenge)), attestationObject: b64(attestationObject), transports: ['internal'] },
      clientExtensionResults: {},
    };
  }

  assert(options: { challenge: string }, { origin, counter }: { origin?: string; counter?: number } = {}): Record<string, unknown> {
    this.counter = counter ?? this.counter + 1;
    const authData = this.authData(0x05);
    const clientData = this.clientData('webauthn.get', options.challenge, origin);
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), this.key);
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: { authenticatorData: b64(authData), clientDataJSON: b64(clientData), signature: b64(signature), userHandle: this.userHandle },
      clientExtensionResults: {},
    };
  }
}

async function passkeyServer(extra: Parameters<typeof startServer>[0] = {}): Promise<{ server: TestServer; admin: Client }> {
  const server = await startServer({ startScheduler: false, ...extra, config: { uiUrl: { origin: ORIGIN, rpId: RP_ID }, ...extra.config } });
  return { server, admin: await setupAdmin(server) };
}

/** Adds a passkey through the API; the setup session counts as a password login. */
async function addPasskey(client: Client, name = 'MacBook'): Promise<SoftAuthenticator> {
  const authenticator = new SoftAuthenticator();
  const { body } = await client.json('GET', '/account/passkeys/options');
  const created = await client.json('POST', '/account/passkeys', { name, credential: authenticator.register(body.options) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return authenticator;
}

async function loginWithPasskey(server: TestServer, authenticator: SoftAuthenticator, remember = false) {
  const client = new Client(server.url);
  const { body } = await client.json('GET', '/login/passkey/options');
  const result = await client.json('POST', '/login/passkey', { credential: authenticator.assert(body.options), remember });
  return { client, ...result };
}

describe('passkeys without PK95_UI_URL', () => {
  test('every passkey path answers 404 with an error', async () => {
    const server = await startServer({ startScheduler: false });
    const admin = await setupAdmin(server);
    const paths: [string, string][] = [
      ['GET', '/login/passkey/options'],
      ['POST', '/login/passkey'],
      ['GET', '/account/passkeys'],
      ['GET', '/account/passkeys/options'],
      ['POST', '/account/passkeys'],
      ['DELETE', '/account/passkeys/abc'],
      ['POST', '/account/confirm'],
    ];
    for (const [method, path] of paths) {
      const { status, body } = await admin.json(method, path);
      assert.equal(status, 404, `${method} ${path}`);
      assert.equal(body.error, PASSKEYS_UNAVAILABLE);
    }
  });

  test('an http address counts as none', () => {
    assert.equal(loadConfig({ PK95_UI_URL: 'http://uptime.example.com' }).uiUrl, null);
    assert.equal(loadConfig({}).uiUrl, null);
    assert.deepEqual(loadConfig({ PK95_UI_URL: 'https://uptime.example.com/' }).uiUrl, { origin: ORIGIN, rpId: RP_ID });
    assert.throws(() => loadConfig({ PK95_UI_URL: 'kein url' }), /PK95_UI_URL/);
  });

  test('under PK95 Core every passkey path answers 404', async () => {
    const server = await startServer({
      startScheduler: false,
      config: { uiUrl: { origin: ORIGIN, rpId: RP_ID }, core: { url: 'http://core.example.com', token: 'x'.repeat(40) } },
    });
    for (const path of ['/login/passkey/options', '/account/passkeys']) {
      assert.equal((await fetch(server.url + path)).status, 404, path);
    }
  });

  test('the public port answers 404', async () => {
    const server = await startServer({ startScheduler: false, publicPort: true, config: { uiUrl: { origin: ORIGIN, rpId: RP_ID } } });
    for (const path of ['/login/passkey/options', '/account/passkeys', '/account']) {
      assert.equal((await fetch(`${server.publicUrl}${path}`)).status, 404, path);
    }
  });
});

describe('passkeys', () => {
  let server: TestServer;
  let admin: Client;

  before(async () => {
    // Many deliberate failures in one file: the limit itself is tested below.
    ({ server, admin } = await passkeyServer({ overrides: { app: { attempts: new AttemptGuard({ perIp: 1000 }) } } }));
  });

  test('/account/* needs the session and the CSRF token', async () => {
    const anonymous = new Client(server.url);
    for (const [method, path] of [
      ['GET', '/account/passkeys'],
      ['GET', '/account/passkeys/options'],
      ['POST', '/account/passkeys'],
      ['DELETE', '/account/passkeys/abc'],
      ['POST', '/account/confirm'],
    ] as const) {
      assert.equal((await anonymous.json(method, path)).status, 401, `${method} ${path}`);
    }
    const response = await fetch(`${server.url}/account/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookieHeader() as string },
      body: JSON.stringify({ password: TEST_PASSWORD }),
    });
    assert.equal(response.status, 403, 'without X-CSRF-Token');
    assert.equal((await admin.request('GET', '/account/passkeys')).headers.get('cache-control'), 'no-store');
  });

  test('add, list and remove a passkey; the list shows the authenticator and times in seconds', async () => {
    const start = Math.floor(Date.now() / 1000);
    const authenticator = await addPasskey(admin, '  MacBook  ');
    const { status, body } = await admin.json('GET', '/account/passkeys');
    assert.equal(status, 200);
    assert.equal(body.length, 1);
    assert.deepEqual(Object.keys(body[0]).sort(), ['authenticator', 'created_at', 'id', 'last_used_at', 'name']);
    assert.equal(body[0].id, authenticator.id);
    assert.equal(body[0].name, 'MacBook');
    assert.equal(body[0].authenticator, 'iCloud-Schlüsselbund');
    assert.ok(body[0].created_at >= start && body[0].created_at < start + 60);
    assert.equal(body[0].last_used_at, 0);

    const options = (await admin.json('GET', '/account/passkeys/options')).body.options;
    assert.deepEqual(
      options.excludeCredentials.map((c: { id: string }) => c.id),
      [authenticator.id],
      'existing ones are excluded',
    );
    assert.equal(options.authenticatorSelection.residentKey, 'required');
    assert.equal(options.authenticatorSelection.userVerification, 'preferred');
    assert.equal(options.attestation, 'none');
    assert.equal(options.rp.id, RP_ID);
    assert.equal(options.rp.name, 'PK95 Uptime');

    const removed = await admin.request('DELETE', `/account/passkeys/${encodeURIComponent(authenticator.id)}`);
    assert.equal(removed.status, 204);
    assert.deepEqual((await admin.json('GET', '/account/passkeys')).body, []);
    assert.equal((await admin.json('DELETE', `/account/passkeys/${authenticator.id}`)).status, 404);
  });

  test('invalid registrations answer 422', async () => {
    const authenticator = new SoftAuthenticator();
    let options = (await admin.json('GET', '/account/passkeys/options')).body.options;
    assert.equal((await admin.json('POST', '/account/passkeys', { name: ' ', credential: authenticator.register(options) })).status, 422, 'empty name');
    assert.equal((await admin.json('POST', '/account/passkeys', { name: 'x'.repeat(61), credential: authenticator.register(options) })).status, 422, 'name too long');
    assert.equal((await admin.json('POST', '/account/passkeys', { name: 'Kaputt' })).status, 422, 'no credential');

    options = (await admin.json('GET', '/account/passkeys/options')).body.options;
    const wrongRp = await admin.json('POST', '/account/passkeys', { name: 'Fremd', credential: new SoftAuthenticator('evil.example.com').register(options) });
    assert.equal(wrongRp.status, 422);
    assert.ok(wrongRp.body.error);

    options = (await admin.json('GET', '/account/passkeys/options')).body.options;
    const wrongOrigin = new SoftAuthenticator(RP_ID, 'https://evil.example.com');
    assert.equal((await admin.json('POST', '/account/passkeys', { name: 'Fremd', credential: wrongOrigin.register(options) })).status, 422);
    assert.deepEqual((await admin.json('GET', '/account/passkeys')).body, []);
  });

  test('the registration challenge works once', async () => {
    const authenticator = new SoftAuthenticator();
    const options = (await admin.json('GET', '/account/passkeys/options')).body.options;
    const credential = authenticator.register(options);
    assert.equal((await admin.json('POST', '/account/passkeys', { name: 'Einmal', credential })).status, 201);
    assert.equal((await admin.json('POST', '/account/passkeys', { name: 'Zweimal', credential })).status, 422);
    await admin.request('DELETE', `/account/passkeys/${authenticator.id}`);
  });

  test('login with a passkey: options without allowCredentials, session, last_used_at, remember', async () => {
    const authenticator = await addPasskey(admin, 'iPhone');
    const options = (await new Client(server.url).json('GET', '/login/passkey/options')).body.options;
    assert.deepEqual(options.allowCredentials, []);
    assert.equal(options.rpId, RP_ID);
    assert.equal(options.userVerification, 'preferred');

    const short = await loginWithPasskey(server, authenticator);
    assert.equal(short.status, 200, JSON.stringify(short.body));
    assert.deepEqual(short.body, { redirect: '/' });
    assert.doesNotMatch(short.response.headers.get('set-cookie') ?? '', /Max-Age/);
    assert.equal((await short.client.json('GET', '/api/monitors')).status, 200);
    assert.equal((await short.client.json('GET', '/api/auth/state')).body.username, 'admin');

    const long = await loginWithPasskey(server, authenticator, true);
    assert.equal(long.status, 200);
    assert.match(long.response.headers.get('set-cookie') ?? '', /Max-Age=2592000/);

    const listed = (await admin.json('GET', '/account/passkeys')).body.find((p: { id: string }) => p.id === authenticator.id);
    assert.ok(listed.last_used_at >= Math.floor(Date.now() / 1000) - 60);
    await admin.request('DELETE', `/account/passkeys/${authenticator.id}`);
  });

  test('unknown, foreign, cloned or replayed passkeys answer 422, and the login challenge works once', async () => {
    const authenticator = await addPasskey(admin, 'Ersatz');

    const unknown = await loginWithPasskey(server, new SoftAuthenticator());
    assert.equal(unknown.status, 422);
    assert.match(unknown.body.error, /gilt hier nicht/);

    const client = new Client(server.url);
    let options = (await client.json('GET', '/login/passkey/options')).body.options;
    assert.equal((await client.json('POST', '/login/passkey', { credential: authenticator.assert(options, { origin: 'https://evil.example.com' }) })).status, 422);

    options = (await client.json('GET', '/login/passkey/options')).body.options;
    const credential = authenticator.assert(options);
    assert.equal((await client.json('POST', '/login/passkey', { credential })).status, 200);
    assert.equal((await new Client(server.url).json('POST', '/login/passkey', { credential })).status, 422, 'no challenge for another browser');
    assert.equal((await client.json('POST', '/login/passkey', { credential })).status, 422, 'the challenge is gone after one use');

    // A counter that goes backwards points to a cloned key.
    options = (await client.json('GET', '/login/passkey/options')).body.options;
    assert.equal((await client.json('POST', '/login/passkey', { credential: authenticator.assert(options, { counter: 1 }) })).status, 422);

    options = (await client.json('GET', '/login/passkey/options')).body.options;
    assert.equal((await client.json('POST', '/login/passkey', { credential: { id: 'x' } })).status, 422, 'malformed');
    await admin.request('DELETE', `/account/passkeys/${authenticator.id}`);
  });

  test('a passkey login does not count as a password confirmation: 423 until /account/confirm', async () => {
    const authenticator = await addPasskey(admin, 'Schlüssel');
    const { client } = await loginWithPasskey(server, authenticator);
    assert.equal((await client.json('GET', '/account/passkeys')).status, 200, 'the list needs no confirmation');

    const locked = await client.json('GET', '/account/passkeys/options');
    assert.equal(locked.status, 423);
    assert.ok(locked.body.error);
    assert.equal((await client.json('POST', '/account/passkeys', { name: 'Neu', credential: { id: 'x', response: {} } })).status, 423);
    assert.equal((await client.json('DELETE', `/account/passkeys/${authenticator.id}`)).status, 423);

    const wrong = await client.json('POST', '/account/confirm', { password: 'falsches-passwort' });
    assert.equal(wrong.status, 422);
    assert.deepEqual(wrong.body, { error: 'Das Passwort ist falsch.' });

    assert.equal((await client.request('POST', '/account/confirm', { password: TEST_PASSWORD })).status, 204);
    assert.equal((await client.json('GET', '/account/passkeys/options')).status, 200);
    assert.equal((await client.request('DELETE', `/account/passkeys/${authenticator.id}`)).status, 204);
  });

  test('the confirmation expires after 15 minutes', async () => {
    server.runtime.db.prepare('UPDATE sessions SET password_confirmed_at = ?').run(Date.now() - 16 * 60 * 1000);
    assert.equal((await admin.json('GET', '/account/passkeys/options')).status, 423);
    assert.equal((await admin.request('POST', '/account/confirm', { password: TEST_PASSWORD })).status, 204);
    assert.equal((await admin.json('GET', '/account/passkeys/options')).status, 200);
  });

  test('a password login counts as confirmed', async () => {
    const client = new Client(server.url);
    assert.equal((await client.json('POST', '/api/auth/login', { username: 'admin', password: TEST_PASSWORD })).status, 200);
    assert.equal((await client.json('GET', '/account/passkeys/options')).status, 200);
  });

  test('the SPA page /account and unknown paths below it', async () => {
    assert.equal((await admin.json('GET', '/account/gibt-es-nicht')).status, 404);
    // /account itself is a page of the interface, not a passkey path.
    assert.notEqual((await fetch(`${server.url}/account`)).headers.get('content-type'), 'application/json');
  });

  test('keys, challenges and credentials stay out of the log', async () => {
    const lines: string[] = [];
    const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    for (const name of ['log', 'warn', 'error', 'info'] as const) console[name] = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    try {
      const authenticator = await addPasskey(admin, 'Geheim');
      assert.equal((await loginWithPasskey(server, new SoftAuthenticator())).status, 422);
      const client = new Client(server.url);
      const options = (await client.json('GET', '/login/passkey/options')).body.options;
      assert.equal((await client.json('POST', '/login/passkey', { credential: authenticator.assert(options) })).status, 200);
      const output = lines.join('\n');
      assert.ok(!output.includes(authenticator.id), 'credential id');
      assert.ok(!output.includes(options.challenge), 'challenge');
      assert.match(output, /Anmeldung mit Passkey fehlgeschlagen/);
      await admin.request('DELETE', `/account/passkeys/${authenticator.id}`);
    } finally {
      Object.assign(console, original);
    }
  });
});

describe('passkey limits', () => {
  test('failed passkey logins count against the login limit (429)', async () => {
    const { server } = await passkeyServer();
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await loginWithPasskey(server, new SoftAuthenticator())).status);
    assert.equal(statuses[0], 422);
    assert.equal(statuses.at(-1), 429);
  });

  test('wrong confirmations are rate-limited (429)', async () => {
    const { admin } = await passkeyServer();
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await admin.json('POST', '/account/confirm', { password: 'falsch-falsch-falsch' })).status);
    assert.equal(statuses[0], 422);
    assert.equal(statuses.at(-1), 429);
  });
});

describe('challenge store', () => {
  test('a challenge works once and expires after 5 minutes', () => {
    let now = 1_000_000;
    const store = new ChallengeStore(() => now);
    store.put('a', 'eins');
    assert.equal(store.take('a'), 'eins');
    assert.equal(store.take('a'), null);
    store.put('b', 'zwei');
    now += CHALLENGE_TTL_MS;
    assert.equal(store.take('b'), null);
  });
});
