import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { MonitorConfig } from '../shared/api.ts';
import type { Checker } from './checks/common.ts';
import { loadConfig } from './config.ts';
import { alertEvent, APP_VERSION, appVersion, CoreEvents, type CoreEvent } from './core.ts';
import type { MonitorRow } from './monitors.ts';
import { atEnd, Client, listen, monitorInput, startServer, tempDir, waitFor } from './test-helpers.ts';

const TOKEN = 'core-token-0123456789-abcdefghijklmnopqrstuvwxyz';
const AUTH = { Authorization: `Bearer ${TOKEN}` };

type Received = { auth: string | undefined; body: CoreEvent };

/** Stand-in for PK95 Core's event endpoint. `answer` decides each response status. */
async function fakeCore(answer: (count: number) => number = () => 202): Promise<{ url: string; received: Received[] }> {
  const received: Received[] = [];
  let count = 0;
  const server = createServer((req: IncomingMessage, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      count += 1;
      const status = answer(count);
      if (req.url === '/api/v1/events' && status < 300) received.push({ auth: req.headers.authorization, body: JSON.parse(raw) as CoreEvent });
      res.writeHead(status).end();
    });
  });
  const port = await listen(server);
  atEnd(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${port}`, received };
}

const upCheck: Checker<MonitorConfig> = async () => ({ status: 'up', latencyMs: 5, message: 'ok', certExpiresAt: null });
const downCheck: Checker<MonitorConfig> = async () => ({ status: 'down', latencyMs: null, message: 'Verbindung abgelehnt', certExpiresAt: null });

async function coreServer(options: { coreUrl?: string; check?: Checker<MonitorConfig>; webRoot?: string } = {}) {
  const check = options.check ?? upCheck;
  return startServer({
    config: { core: { url: options.coreUrl ?? 'http://127.0.0.1:9', token: TOKEN }, ...(options.webRoot ? { webRoot: options.webRoot } : {}) },
    overrides: {
      scheduler: { check, startJitterMs: () => 0, shutdownGraceMs: 100 },
      app: { check },
      coreEvents: { backoffMs: [20] },
    },
  });
}

describe('core mode configuration', () => {
  test('is off without PK95_CORE_MODE and needs a token and a URL when on', () => {
    assert.equal(loadConfig({}).core, null);
    assert.throws(() => loadConfig({ PK95_CORE_MODE: '1', PK95_CORE_URL: 'http://pk95core:8080' }), /PK95_CORE_TOKEN/);
    assert.throws(() => loadConfig({ PK95_CORE_MODE: '1', PK95_CORE_TOKEN: TOKEN, PK95_CORE_URL: 'ftp://x' }), /PK95_CORE_URL/);
    assert.deepEqual(loadConfig({ PK95_CORE_MODE: '1', PK95_CORE_TOKEN: TOKEN, PK95_CORE_URL: 'http://pk95core:8080/' }).core, {
      url: 'http://pk95core:8080',
      token: TOKEN,
    });
  });
});

describe('app version', () => {
  const fromPackage = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

  test('comes from APP_VERSION in the image', () => {
    assert.equal(appVersion({ APP_VERSION: '1.2.3' }), '1.2.3');
    assert.equal(appVersion({ APP_VERSION: ' v1.2.3 ' }), '1.2.3');
  });

  test('falls back to package.json without APP_VERSION', () => {
    assert.equal(appVersion({}), fromPackage);
    assert.equal(appVersion({ APP_VERSION: '' }), fromPackage);
  });
});

describe('core endpoints', () => {
  test('health is open, manifest and backup need the service token', async () => {
    const server = await coreServer();
    const client = new Client(server.url);

    const health = await client.json('GET', '/core/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.version, APP_VERSION);
    assert.equal((await client.request('GET', '/core/manifest')).status, 401);
    assert.equal((await client.request('GET', '/core/manifest', undefined, { Authorization: 'Bearer falsch' })).status, 401);

    const manifest = await client.json('GET', '/core/manifest', undefined, AUTH);
    assert.equal(manifest.status, 200);
    assert.equal(manifest.body.id, 'uptime');
    assert.equal(manifest.body.protocol, 1);
    assert.equal(manifest.body.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    assert.equal(manifest.body.version, APP_VERSION);
    assert.deepEqual(manifest.body.menu.map((m: { key: string }) => m.key), ['monitors', 'status-pages']);

    assert.equal((await client.request('POST', '/core/backup/prepare')).status, 401);
    assert.equal((await client.request('POST', '/core/backup/prepare', undefined, AUTH)).status, 204);
  });

  test('do not exist outside core mode', async () => {
    const server = await startServer();
    const client = new Client(server.url);
    assert.equal((await client.request('GET', '/core/health')).status, 404);
    assert.equal((await client.request('GET', '/core/manifest', undefined, AUTH)).status, 404);
  });
});

describe('api in core mode', () => {
  test('accepts the service token and nothing else', async () => {
    const server = await coreServer();
    const client = new Client(server.url);

    assert.equal((await client.request('GET', '/api/monitors')).status, 401);
    assert.equal((await client.request('GET', '/api/monitors', undefined, { Authorization: 'Bearer falsch' })).status, 401);

    const created = await client.json('POST', '/api/monitors', monitorInput({ type: 'tcp', host: 'example.org', port: 443 }, { name: 'Über Core' }), AUTH);
    assert.equal(created.status, 201);
    const list = await client.json('GET', '/api/monitors', undefined, AUTH);
    assert.deepEqual(list.body.map((m: { name: string }) => m.name), ['Über Core']);

    // The public status API stays public.
    assert.equal((await client.request('GET', '/api/public/status')).status, 200);
  });

  test('switches off own accounts', async () => {
    const server = await coreServer();
    const client = new Client(server.url);

    const state = await client.json('GET', '/api/auth/state');
    assert.equal(state.body.setupRequired, false);
    assert.equal(state.body.csrfToken, null, 'no browser sessions, so no CSRF token');
    assert.equal(state.response.headers.get('set-cookie'), null);
    for (const path of ['/api/auth/setup', '/api/auth/login', '/api/auth/logout', '/api/auth/password']) {
      assert.equal((await client.request('POST', path, { username: 'admin', password: 'egal-egal-egal' })).status, 403, path);
    }
    const users = server.runtime.db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
    assert.equal(users.count, 0);
  });

  test('serves only the public status pages of the web app', async () => {
    const webRoot = tempDir();
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>Uptime</title>');
    writeFileSync(join(webRoot, 'favicon.svg'), '<svg/>');
    mkdirSync(join(webRoot, 'ui', 'logos'), { recursive: true });
    writeFileSync(join(webRoot, 'ui', 'theme.js'), '');
    writeFileSync(join(webRoot, 'ui', 'logos', 'uptime.svg'), '<svg/>');
    mkdirSync(join(webRoot, 'assets'));
    writeFileSync(join(webRoot, 'assets', 'app-1234.js'), 'console.log(1)');
    const server = await coreServer({ webRoot });
    const client = new Client(server.url);

    for (const path of ['/', '/login', '/monitors', '/settings']) {
      const response = await client.request('GET', path);
      assert.equal(response.status, 404, path);
      assert.match(await response.text(), /über PK95 Core verwaltet/);
    }
    for (const path of ['/status', '/status/main', '/assets/app-1234.js', '/favicon.svg', '/ui/theme.js', '/ui/logos/uptime.svg']) {
      assert.equal((await client.request('GET', path)).status, 200, path);
    }
  });
});

describe('alerts as events to PK95 Core', () => {
  test('a monitor going down is reported to Core with the service token, not to the channels', async () => {
    const core = await fakeCore();
    const server = await coreServer({ coreUrl: core.url, check: downCheck });
    const client = new Client(server.url);
    const channel = await client.json(
      'POST',
      '/api/channels',
      { name: 'Discord', enabled: true, defaultForNewMonitors: false, config: { type: 'discord', webhookUrl: 'https://discord.com/api/webhooks/1/geheim' } },
      AUTH,
    );
    assert.equal(channel.status, 201, JSON.stringify(channel.body));
    const monitor = await client.json('POST', '/api/monitors', monitorInput({ type: 'tcp', host: 'example.org', port: 443 }, { name: 'Webseite', channelIds: [channel.body.id] }), AUTH);
    assert.equal(monitor.status, 201, JSON.stringify(monitor.body));

    await waitFor(() => core.received.length > 0, 5000, 'event at Core');
    const [first] = core.received;
    assert.equal(first?.auth, `Bearer ${TOKEN}`);
    assert.equal(first?.body.type, 'monitor.down');
    assert.equal(first?.body.severity, 'critical');
    assert.equal(first?.body.title, 'Webseite ist ausgefallen: Verbindung abgelehnt');
    assert.equal(first?.body.data.monitorName, 'Webseite');
    // nothing went to the channel
    const stored = await client.json('GET', '/api/channels', undefined, AUTH);
    assert.equal(stored.body[0].lastSuccessAt, null);
    assert.equal(stored.body[0].lastErrorAt, null);
  });

  test('events wait while Core answers 5xx and are delivered in order', async () => {
    const core = await fakeCore((count) => (count <= 2 ? 503 : 202));
    const events = new CoreEvents({ url: core.url, token: TOKEN }, { backoffMs: [10] });
    const event = (type: string): CoreEvent => ({ type, severity: 'info', title: type, body: '', data: {}, occurred_at: new Date(0).toISOString() });

    events.send(event('one'));
    events.send(event('two'));
    await waitFor(() => core.received.length === 2, 5000, 'both events');
    assert.deepEqual(core.received.map((r) => r.body.type), ['one', 'two']);
    await events.drain(100);
  });

  test('a rejected event is dropped instead of retried forever', async () => {
    let calls = 0;
    const core = await fakeCore(() => {
      calls += 1;
      return 404;
    });
    const events = new CoreEvents({ url: core.url, token: TOKEN }, { backoffMs: [10] });
    events.send({ type: 'x', severity: 'info', title: 'x', body: '', data: {}, occurred_at: new Date(0).toISOString() });
    await waitFor(() => calls === 1, 5000, 'first attempt');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(calls, 1);
    await events.drain(100);
  });

  test('maps every alert kind', () => {
    const row = { id: 'm1', name: 'Shop', type: 'certificate', config: JSON.stringify({ type: 'certificate', host: 'shop.example', port: 443, warnDays: 14 }) } as unknown as MonitorRow;
    const at = Date.UTC(2026, 10, 8, 10, 41);
    assert.equal(alertEvent(row, { kind: 'recovered', durationMs: 60_000 }, at).type, 'monitor.up');
    const expiring = alertEvent(row, { kind: 'cert-expiring', daysLeft: 3 }, at);
    assert.equal(expiring.type, 'certificate.expiring');
    assert.equal(expiring.severity, 'warning');
    assert.equal(expiring.title, 'Zertifikat von shop.example läuft in 3 Tagen ab');
    assert.equal(expiring.data.daysLeft, 3);
    assert.equal(expiring.occurred_at, '2026-11-08T10:41:00.000Z');
    assert.equal(alertEvent(row, { kind: 'cert-renewed' }, at).type, 'certificate.renewed');
  });
});
