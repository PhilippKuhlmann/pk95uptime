import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, describe, test } from 'node:test';
import type { StatusPageConfig } from '../shared/api.ts';
import { loadConfig } from './config.ts';
import { isPublicRequest, publicAssets } from './public-port.ts';
import { Client, setupAdmin, startServer, tempDir, type TestServer } from './test-helpers.ts';

const CORE_TOKEN = 'core-token-0123456789-abcdefghijklmnopqrstuvwxyz';
const CORE_AUTH = { Authorization: `Bearer ${CORE_TOKEN}` };

/** A web build as Vite leaves it: entry, public page, admin page, a shared chunk and the manifest. */
function fakeWebRoot(): string {
  const root = tempDir();
  mkdirSync(join(root, 'assets'));
  mkdirSync(join(root, '.vite'));
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>PK95 Uptime</title><div id="root"></div>');
  writeFileSync(join(root, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  mkdirSync(join(root, 'ui', 'logos'), { recursive: true });
  writeFileSync(join(root, 'ui', 'theme.js'), '/* theme */');
  writeFileSync(join(root, 'ui', 'logos', 'uptime.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(root, 'ui', 'logos', 'core.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  for (const file of ['index-1.js', 'index-1.css', 'PublicStatus-1.js', 'PublicStatus-1.css', 'StatusSymbol-1.js', 'App-1.js', 'App-1.css']) {
    writeFileSync(join(root, 'assets', file), `/* ${file} */`);
  }
  writeFileSync(
    join(root, '.vite', 'manifest.json'),
    JSON.stringify({
      '_StatusSymbol-1.js': { file: 'assets/StatusSymbol-1.js', imports: ['index.html'] },
      'index.html': {
        file: 'assets/index-1.js',
        isEntry: true,
        dynamicImports: ['src/public/PublicStatus.tsx', 'src/admin/App.tsx'],
        css: ['assets/index-1.css'],
      },
      'src/admin/App.tsx': { file: 'assets/App-1.js', isDynamicEntry: true, imports: ['index.html', '_StatusSymbol-1.js'], css: ['assets/App-1.css'] },
      'src/public/PublicStatus.tsx': {
        file: 'assets/PublicStatus-1.js',
        isDynamicEntry: true,
        imports: ['index.html', '_StatusSymbol-1.js'],
        css: ['assets/PublicStatus-1.css'],
      },
    }),
  );
  return root;
}

/** Sends the path exactly as written; fetch() would resolve "..". */
function rawGet(base: string, path: string): Promise<number> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: url.hostname, port: url.port, path, method: 'GET' }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('PUBLIC_PORT configuration', () => {
  test('is off unless set, and must differ from PORT', () => {
    assert.equal(loadConfig({}).publicPort, null);
    assert.equal(loadConfig({ PUBLIC_PORT: '' }).publicPort, null);
    assert.equal(loadConfig({ PUBLIC_PORT: '3002' }).publicPort, 3002);
    assert.throws(() => loadConfig({ PUBLIC_PORT: '3001' }), /differ from PORT/);
    assert.throws(() => loadConfig({ PORT: '8080', PUBLIC_PORT: '8080' }), /differ from PORT/);
    assert.throws(() => loadConfig({ PUBLIC_PORT: 'abc' }), /PUBLIC_PORT/);
    assert.throws(() => loadConfig({ PUBLIC_PORT: '0' }), /PUBLIC_PORT/);
  });
});

describe('public port allow list', () => {
  test('takes the public page files from the manifest, never the admin chunk', () => {
    const assets = publicAssets(fakeWebRoot());
    assert.deepEqual(
      [...assets].sort(),
      ['/assets/PublicStatus-1.css', '/assets/PublicStatus-1.js', '/assets/StatusSymbol-1.js', '/assets/index-1.css', '/assets/index-1.js'],
    );
    assert.equal(publicAssets(join(tempDir(), 'missing')).size, 0);
    assert.equal(publicAssets(tempDir()).size, 0);
  });

  test('allows only GET and HEAD on the listed paths', () => {
    const assets = new Set(['/assets/index-1.js']);
    for (const path of ['/status', '/status/', '/status/homelab', '/status/home-lab/', '/api/public/status', '/api/public/status/homelab', '/favicon.svg', '/ui/theme.js', '/ui/logos/uptime.svg', '/assets/index-1.js']) {
      assert.equal(isPublicRequest('GET', path, assets), true, path);
      assert.equal(isPublicRequest('HEAD', path, assets), true, path);
    }
    assert.equal(isPublicRequest('POST', '/api/public/status', assets), false);
    assert.equal(isPublicRequest('OPTIONS', '/status', assets), false);
    for (const path of ['/', '/index.html', '/status/a/b', '/status/a_b', '/status/%2e%2e', '/api/public/status/', '/api/public/statuses', '/assets/App-1.js', '/.vite/manifest.json', '/ui/logos/core.svg', '/ui/']) {
      assert.equal(isPublicRequest('GET', path, assets), false, path);
    }
  });
});

describe('public port', () => {
  let server: TestServer;
  let admin: Client;
  let pub: Client;
  let pushToken: string;

  before(async () => {
    server = await startServer({ config: { webRoot: fakeWebRoot() }, publicPort: true, startScheduler: false });
    admin = await setupAdmin(server);
    pub = new Client(server.publicUrl as string);
    const monitor = await admin.json<{ id: string; pushUrl: string }>('POST', '/api/monitors', {
      name: 'Cronjob',
      intervalSeconds: 60,
      timeoutSeconds: 5,
      retries: 0,
      retryIntervalSeconds: 60,
      channelIds: [],
      config: { type: 'push', graceSeconds: 60 },
    });
    assert.equal(monitor.status, 201);
    pushToken = monitor.body.pushUrl.split('/').pop() as string;
    const page = await admin.json<StatusPageConfig>('POST', '/api/status-pages', {
      slug: 'homelab',
      enabled: true,
      title: 'HomeLab',
      description: '',
      range: '24h',
      monitors: [{ monitorId: monitor.body.id, publicName: 'Sicherung', group: '' }],
    });
    assert.equal(page.status, 201);
  });

  test('serves the status pages, their data and their files', async () => {
    for (const path of ['/status', '/status/homelab']) {
      const response = await pub.request('GET', path);
      assert.equal(response.status, 200, path);
      assert.match(await response.text(), /<div id="root">/);
      assert.ok(response.headers.get('content-security-policy'), path);
    }
    const data = await pub.json<any>('GET', '/api/public/status/homelab');
    assert.equal(data.status, 200);
    assert.equal(data.body.enabled, true);
    assert.equal(data.body.title, 'HomeLab');
    assert.equal((await pub.json<any>('GET', '/api/public/status')).body.enabled, true);
    assert.equal((await pub.json<any>('GET', '/api/public/status/unbekannt')).body.enabled, false);
    for (const path of ['/assets/index-1.js', '/assets/index-1.css', '/assets/PublicStatus-1.js', '/assets/PublicStatus-1.css', '/assets/StatusSymbol-1.js', '/favicon.svg', '/ui/theme.js', '/ui/logos/uptime.svg']) {
      assert.equal((await pub.request('GET', path)).status, 200, path);
    }
  });

  test('answers everything else with 404, even with a session', async () => {
    const withSession = new Client(server.publicUrl as string);
    withSession.cookie = admin.cookie;
    const blocked: [string, string][] = [
      ['GET', '/'],
      ['GET', '/index.html'],
      ['GET', '/monitors'],
      ['GET', '/login'],
      ['GET', '/assets/App-1.js'],
      ['GET', '/assets/App-1.css'],
      ['GET', '/.vite/manifest.json'],
      ['GET', '/api/health'],
      ['GET', '/api/auth/state'],
      ['POST', '/api/auth/setup'],
      ['POST', '/api/auth/login'],
      ['POST', '/api/auth/logout'],
      ['GET', '/api/monitors'],
      ['POST', '/api/monitors'],
      ['GET', '/api/channels'],
      ['GET', '/api/status-pages'],
      ['GET', '/api/events'],
      ['GET', `/api/push/${pushToken}`],
      ['POST', `/api/push/${pushToken}`],
      ['POST', '/api/public/status/homelab'],
      ['GET', '/core/health'],
      ['GET', '/core/manifest'],
      ['GET', '/status/homelab/extra'],
    ];
    for (const [method, path] of blocked) {
      for (const client of [pub, withSession]) {
        const response = await client.request(method, path);
        assert.equal(response.status, 404, `${method} ${path}`);
        assert.equal(await response.text(), 'Nicht gefunden', `${method} ${path}`);
      }
    }
    // The push calls above never reached the app.
    assert.equal(server.runtime.monitors.list()[0]?.last_check_at, null);
  });

  test('paths that resolve elsewhere stay blocked', async () => {
    const base = server.publicUrl as string;
    for (const path of ['/status/../api/monitors', '/status/%2e%2e/api/monitors', '/status/..%2fapi%2fmonitors', '/api/public/status/..%2f..%2fmonitors', '//api/monitors']) {
      assert.equal(await rawGet(base, path), 404, path);
    }
  });

  test('the main port is unchanged', async () => {
    assert.equal((await admin.request('GET', '/api/monitors')).status, 200);
    assert.equal((await admin.request('GET', '/assets/App-1.js')).status, 200);
    assert.equal((await admin.request('GET', '/status/homelab')).status, 200);
  });
});

describe('public port under PK95 Core', () => {
  test('keeps Core endpoints and the service token API off the public port', async () => {
    const server = await startServer({
      config: { core: { url: 'http://127.0.0.1:9', token: CORE_TOKEN }, webRoot: fakeWebRoot() },
      publicPort: true,
      startScheduler: false,
    });
    const main = new Client(server.url);
    const pub = new Client(server.publicUrl as string);
    // 503 without a running scheduler, but there: the route exists on the main port.
    assert.notEqual((await main.request('GET', '/core/health')).status, 404);
    assert.equal((await main.request('GET', '/api/monitors', undefined, CORE_AUTH)).status, 200);
    for (const [method, path] of [
      ['GET', '/core/health'],
      ['GET', '/core/manifest'],
      ['POST', '/core/backup/prepare'],
      ['GET', '/api/monitors'],
      ['GET', '/api/status-pages'],
    ] as const) {
      assert.equal((await pub.request(method, path, undefined, CORE_AUTH)).status, 404, `${method} ${path}`);
    }
    assert.equal((await pub.request('GET', '/status')).status, 200);
    assert.equal((await pub.request('GET', '/api/public/status')).status, 200);
    await server.close();
  });
});
