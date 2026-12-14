import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { existsSync, readdirSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { after, before, describe, test } from 'node:test';
import { serve } from '@hono/node-server';
import type { AuthState, Channel, MonitorConfig, MonitorDetail, MonitorInput, MonitorListItem, StatusPageConfig } from '../shared/api.ts';
import { runChecker } from './checks/index.ts';
import { loadConfig } from './config.ts';
import { DEMO_LOCKED, DEMO_MONITORS, DEMO_NOT_SENT, DEMO_PASSWORD, DEMO_USERNAME } from './demo.ts';
import { publicFetch } from './public-port.ts';
import { openRuntime, type Runtime } from './runtime.ts';
import { Client, tempDir, testConfig, waitFor } from './test-helpers.ts';

/*
 * PK95_DEMO=1 (ui-kit README → "Demo mode"): the app starts the way server/index.ts starts it,
 * the pages load, and nothing leaves the process. Every way out (TCP, DNS, child processes such
 * as ping, UDP, fetch) is blocked and recorded while the demo runs.
 */

// ── Network guard ───────────────────────────────────────────────────────

const attempts: string[] = [];
const restore: (() => void)[] = [];

function isLoopback(host: unknown): boolean {
  return host === undefined || host === null || host === '' || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '::ffff:127.0.0.1';
}

function replace<T extends object, K extends keyof T>(target: T, key: K, make: (original: T[K]) => T[K]): void {
  const original = target[key];
  target[key] = make(original);
  restore.push(() => {
    target[key] = original;
  });
}

function blocked(what: string): Error {
  attempts.push(what);
  return new Error(`Im Test gesperrt: ${what}`);
}

function guardNetwork(): void {
  replace(net.Socket.prototype, 'connect', (original) =>
    function (this: net.Socket, ...args: unknown[]) {
      const first = Array.isArray(args[0]) ? args[0][0] : args[0];
      const options = (typeof first === 'object' && first !== null ? first : { port: first, host: args[1] }) as { host?: string; port?: number; path?: string };
      if (!options.path && typeof first !== 'string' && !isLoopback(options.host)) throw blocked(`tcp ${options.host}:${options.port}`);
      return (original as (...a: unknown[]) => net.Socket).apply(this, args);
    } as typeof original,
  );
  for (const key of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveNs', 'resolveTxt'] as const) {
    replace(dns, key, (original) =>
      function (this: unknown, ...args: unknown[]) {
        if (key === 'lookup' && isLoopback(args[0])) return (original as (...a: unknown[]) => unknown).apply(this, args);
        throw blocked(`dns ${key} ${String(args[0])}`);
      } as typeof original,
    );
    replace(dns.promises, key, () => ((...args: unknown[]) => Promise.reject(blocked(`dns ${key} ${String(args[0])}`))) as never);
    replace(dns.promises.Resolver.prototype, key as 'resolve4', () => ((...args: unknown[]) => Promise.reject(blocked(`dns resolver ${key} ${String(args[0])}`))) as never);
  }
  for (const key of ['execFile', 'spawn', 'exec', 'fork'] as const) {
    replace(childProcess, key, () => ((...args: unknown[]) => {
      throw blocked(`process ${String(args[0])}`);
    }) as never);
  }
  replace(dgram, 'createSocket', () => (() => {
    throw blocked('udp');
  }) as never);
  replace(globalThis, 'fetch', (original) => ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!isLoopback(url.hostname.replace(/^\[|\]$/g, ''))) return Promise.reject(blocked(`fetch ${url.origin}`));
    return original(input, init);
  }) as typeof fetch);
  syncBuiltinESMExports();
}

function releaseNetwork(): void {
  for (const undo of restore.reverse()) undo();
  syncBuiltinESMExports();
}

// ── Configuration ───────────────────────────────────────────────────────

describe('PK95_DEMO', () => {
  test('1, true, yes and on switch the demo on, anything else not', () => {
    for (const value of ['1', 'true', 'yes', 'on', 'TRUE', ' On ']) assert.equal(loadConfig({ PK95_DEMO: value }).demo, true, value);
    for (const value of ['', '0', 'false', 'no', 'off', 'demo']) assert.equal(loadConfig({ PK95_DEMO: value }).demo, false, value);
    assert.equal(loadConfig({}).demo, false);
  });

  test('under PK95 Core it has no effect', () => {
    const env = { PK95_DEMO: '1', PK95_CORE_MODE: '1', PK95_CORE_URL: 'http://core:8080', PK95_CORE_TOKEN: 'x'.repeat(40) };
    assert.equal(loadConfig(env).demo, false);
  });

  test('outside the demo the app says so, and the locks are off', async () => {
    const { runtime, dispose } = await openRuntime(testConfig());
    try {
      const state = (await (await runtime.app.request('/api/auth/state')).json()) as AuthState;
      assert.equal(state.demo, false);
      assert.equal(state.setupRequired, true, 'no demo user outside the demo');
    } finally {
      await runtime.stop();
      dispose();
    }
  });
});

// ── The demo ────────────────────────────────────────────────────────────

describe('demo mode', () => {
  let volume: string;
  let runtime: Runtime;
  let dispose: () => void;
  let servers: Server[];
  let base: string;
  let publicBase: string;
  let client: Client;

  const listen = (fetch: Parameters<typeof serve>[0]['fetch']): Promise<Server> =>
    new Promise((resolve) => {
      const server = serve({ fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(server as Server));
    });

  before(async () => {
    guardNetwork();
    volume = tempDir();
    ({ runtime, dispose } = await openRuntime({ ...testConfig({ dataDir: volume, publicPort: 1 }), demo: true }));
    runtime.start();
    servers = [await listen(runtime.app.fetch), await listen(publicFetch(runtime.app, runtime.config.webRoot))];
    base = `http://127.0.0.1:${(servers[0]?.address() as AddressInfo).port}`;
    publicBase = `http://127.0.0.1:${(servers[1]?.address() as AddressInfo).port}`;
    client = new Client(base);
  });

  after(async () => {
    await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
    await runtime.stop();
    for (const s of servers) s.closeAllConnections();
    dispose();
    releaseNetwork();
  });

  test('the guard catches the real checkers (so "nothing left" below means something)', async () => {
    const configs: MonitorConfig[] = [
      { type: 'tcp', host: '192.0.2.1', port: 80 },
      { type: 'ping', host: '192.0.2.1' },
      { type: 'dns', host: 'example.com', recordType: 'A', resolver: '192.0.2.53' },
      { type: 'http', url: 'https://www.example.com/', method: 'GET', acceptedStatus: '200-299', followRedirects: true, ignoreTlsErrors: false, certWarnDays: 14 },
    ];
    for (const config of configs) {
      const before = attempts.length;
      const result = await runChecker(config, 1000);
      assert.equal(result.status, 'down', config.type);
      assert.ok(attempts.length > before, `${config.type} was not caught`);
    }
    attempts.length = 0;
  });

  test('the data live in a temporary directory, nothing lands in the data volume', () => {
    assert.notEqual(runtime.config.dataDir, volume);
    assert.ok(runtime.config.dataDir.startsWith(tmpdir()), runtime.config.dataDir);
    assert.ok(existsSync(`${runtime.config.dataDir}/uptime.db`));
    assert.deepEqual(readdirSync(volume), []);
  });

  test('the login page offers the demo login, and it works', async () => {
    const state = await client.json<AuthState>('GET', '/api/auth/state');
    assert.equal(state.body.demo, true);
    assert.equal(state.body.setupRequired, false);
    assert.equal(state.body.authenticated, false);
    assert.equal((await new Client(base).json('POST', '/api/auth/login', { username: DEMO_USERNAME, password: 'falsch-falsch' })).status, 401);
    const login = await client.json<AuthState>('POST', '/api/auth/login', { username: DEMO_USERNAME, password: DEMO_PASSWORD });
    assert.equal(login.status, 200);
    assert.equal(login.body.demo, true);
  });

  test('the monitors of Core\'s demo, with their states and numbers', async () => {
    const { body: list } = await client.json<MonitorListItem[]>('GET', '/api/monitors');
    assert.equal(list.length, Object.keys(DEMO_MONITORS).length);
    const byName = new Map(list.map((m) => [m.name, m]));
    for (const [key, sample] of Object.entries(DEMO_MONITORS)) {
      const item = byName.get(sample.name);
      assert.ok(item, sample.name);
      const expected = key === 'drucker-eg' ? 'down' : key === 'wiki' ? 'warn' : 'up';
      assert.equal(item.status, expected, sample.name);
      assert.equal(item.group, sample.group);
      assert.equal(item.bars24h.length, 48);

      const { body: detail } = await client.json<MonitorDetail>('GET', `/api/monitors/${item.id}`);
      // Core's numbers, as far as the history behind them allows (paperless is only 26 hours old).
      const close = (actual: number | null, target: number, what: string) =>
        assert.ok(actual !== null && Math.abs(actual - target) <= (key === 'paperless' ? 0.03 : 0.011), `${sample.name} ${what}: ${actual}, Core ${target}`);
      close(detail.uptime7d, sample.up7d, '7 Tage');
      close(detail.uptime30d, sample.up30d, '30 Tage');
      close(detail.uptime90d, sample.up90d, '90 Tage');
      assert.ok(detail.beats.length > 0);
      for (const range of ['1h', '24h', '7d', '30d']) assert.equal((await client.json('GET', `/api/monitors/${item.id}/history?range=${range}`)).status, 200);
      const { body: incidents } = await client.json<{ resolvedAt: number | null }[]>('GET', `/api/monitors/${item.id}/incidents`);
      assert.equal(incidents.length, sample.down.length + sample.incidents.length, sample.name);
    }
    assert.match(byName.get(DEMO_MONITORS['drucker-eg']?.name ?? '')?.lastMessage ?? '', /^Keine Antwort von 192\.168\.10\.40$/);
    assert.match(byName.get(DEMO_MONITORS.wiki?.name ?? '')?.lastMessage ?? '', /Zertifikat läuft in 8 Tagen ab/);
  });

  // Kit README: example ranges or the Muster GmbH (LAN 192.168.10.0/24, muster.example, muster.internal).
  test('only example addresses and domains', async () => {
    const { body: list } = await client.json<MonitorListItem[]>('GET', '/api/monitors');
    for (const item of list) {
      for (const ip of item.target.match(/\d+\.\d+\.\d+\.\d+/g) ?? []) assert.match(ip, /^(192\.0\.2|198\.51\.100|203\.0\.113|192\.168\.10)\./, item.target);
      for (const host of item.target.match(/[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]+/gi) ?? []) assert.match(host, /\.(example|internal)$/, item.target);
    }
  });

  test('status pages, channels and the public page from the sample data', async () => {
    const { body: pages } = await client.json<StatusPageConfig[]>('GET', '/api/status-pages');
    assert.deepEqual(pages.map((p) => [p.slug, p.enabled, p.range, p.monitors.length]).sort(), [['it-intern', false, '7d', 5], ['muster-gmbh', true, '30d', 5]]);
    const { body: channels } = await client.json<Channel[]>('GET', '/api/channels');
    assert.deepEqual(channels.map((c) => [c.name, c.enabled]).sort(), [['IT-Bereitschaft (Telegram)', false], ['it@muster.example', false]]);

    for (const url of [`${base}/api/public/status/muster-gmbh`, `${publicBase}/api/public/status/muster-gmbh`]) {
      const response = await fetch(url);
      assert.equal(response.status, 200, url);
      const page = (await response.json()) as { title: string; overall: string; groups: { monitors: { name: string }[] }[] };
      assert.equal(page.title, 'Muster GmbH – Systemstatus');
      assert.deepEqual(page.groups.flatMap((g) => g.monitors.map((m) => m.name)), ['Nextcloud (Dateien & Kalender)', 'Wiki', 'Dokumentenarchiv', 'Passwort-Tresor', 'Git-Server']);
    }
    assert.deepEqual(await (await fetch(`${base}/api/public/status/it-intern`)).json(), { enabled: false }, 'a disabled page stays hidden');
  });

  test('changing the password, passkeys and sending anything out answer 403 with the demo text', async () => {
    const { body: channels } = await client.json<Channel[]>('GET', '/api/channels');
    const locked: [string, string, unknown][] = [
      ['POST', '/api/auth/password', { currentPassword: DEMO_PASSWORD, newPassword: 'ein-neues-passwort' }],
      ['POST', `/api/channels/${channels[0]?.id}/test`, {}],
      ['POST', '/api/channels/telegram/chats', { botToken: '123456789:demo-kein-echter-token' }],
      ['GET', '/account/passkeys/options', undefined],
      ['POST', '/account/passkeys', { name: 'MacBook', credential: {} }],
      ['DELETE', '/account/passkeys/abc', undefined],
      ['POST', '/account/confirm', { password: DEMO_PASSWORD }],
      ['GET', '/login/passkey/options', undefined],
    ];
    for (const [method, path, body] of locked) {
      const answer = await client.json(method, path, body);
      assert.equal(answer.status, 403, `${method} ${path}`);
      assert.deepEqual(answer.body, { error: DEMO_LOCKED }, `${method} ${path}`);
    }
    const passkeys = await client.json('GET', '/account/passkeys');
    assert.equal(passkeys.status, 200);
    assert.deepEqual(passkeys.body, [], 'the list shows none');
    assert.equal((await client.json('POST', '/api/auth/login', { username: DEMO_USERNAME, password: DEMO_PASSWORD })).status, 200, 'the password is unchanged');
  });

  test('the login limit stays on', async () => {
    const stranger = new Client(base);
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      statuses.push((await stranger.json('POST', '/api/auth/login', { username: DEMO_USERNAME, password: `falsch-${i}-falsch` }, { 'X-Forwarded-For': '192.0.2.200' })).status);
    }
    assert.ok(statuses.includes(429), statuses.join(','));
  });

  test('visitors may change things; checks and notifications stay inside the app', async () => {
    const created = await client.json<MonitorDetail>('POST', '/api/monitors', {
      name: 'Webseite',
      intervalSeconds: 60,
      timeoutSeconds: 10,
      retries: 0,
      retryIntervalSeconds: 30,
      channelIds: [],
      group: 'Besuch',
      config: { type: 'http', url: 'https://www.example.com/', method: 'GET', acceptedStatus: '200-299', followRedirects: true, ignoreTlsErrors: false, certWarnDays: 14 },
    } satisfies MonitorInput);
    assert.equal(created.status, 201);

    const { body: list } = await client.json<MonitorListItem[]>('GET', '/api/monitors');
    for (const item of list) assert.equal((await client.json('POST', `/api/monitors/${item.id}/check-now`)).status, 200, item.name);
    await waitFor(() => runtime.monitors.get(created.body.id)?.status === 'up', 5000, 'the new monitor is up');
    const printer = list.find((m) => m.name === 'drucker-eg');
    assert.equal(runtime.monitors.get(printer?.id ?? '')?.status, 'down', 'drucker-eg stays down');

    const configs = [
      { type: 'http', url: 'https://shop.example.com/', method: 'GET', acceptedStatus: '200-299', followRedirects: true, ignoreTlsErrors: false, certWarnDays: 14 },
      { type: 'tcp', host: '192.0.2.30', port: 22 },
      { type: 'ping', host: '192.0.2.31' },
      { type: 'dns', host: 'example.com', recordType: 'A' },
      { type: 'certificate', host: 'example.com', port: 443, warnDays: 14 },
    ];
    for (const config of configs) {
      const answer = await client.json<{ status: string; message: string }>('POST', '/api/monitors/test', {
        name: 'Test', intervalSeconds: 60, timeoutSeconds: 5, retries: 0, retryIntervalSeconds: 30, channelIds: [], config,
      });
      assert.equal(answer.status, 200, config.type);
      assert.equal(answer.body.status, 'up', `${config.type}: ${answer.body.message}`);
    }

    // An alert would go nowhere: the channels of the demo do not reach out.
    const stored = runtime.channels.getStored((await client.json<Channel[]>('GET', '/api/channels')).body[0]?.id ?? '');
    assert.ok(stored);
    assert.equal(await runtime.notifier.sendTest(stored, { title: 'Test', text: 'Test' } as never), DEMO_NOT_SENT);
    runtime.notifier.dispatch([stored], { title: 'Test', text: 'Test' } as never);
    await runtime.notifier.drain(1000);
    assert.equal(runtime.channels.get(stored.id)?.lastError, DEMO_NOT_SENT);
  });

  test('nothing left the app', () => {
    assert.deepEqual(attempts, []);
    assert.deepEqual(readdirSync(volume), []);
  });
});

describe('demo directory', () => {
  test('a restart starts fresh: the old directory is gone, the new one holds only the samples', async () => {
    const volume = tempDir();
    const first = await openRuntime({ ...testConfig({ dataDir: volume }), demo: true });
    const firstDir = first.runtime.config.dataDir;
    first.runtime.monitors.delete(first.runtime.monitors.list()[0]?.id ?? '');
    await first.runtime.stop();
    first.dispose();
    assert.equal(existsSync(firstDir), false);

    const second = await openRuntime({ ...testConfig({ dataDir: volume }), demo: true });
    try {
      assert.notEqual(second.runtime.config.dataDir, firstDir);
      assert.equal(second.runtime.monitors.list().length, Object.keys(DEMO_MONITORS).length, 'the deleted monitor is back');
      assert.deepEqual(readdirSync(volume), []);
    } finally {
      await second.runtime.stop();
      second.dispose();
    }
  });
});
