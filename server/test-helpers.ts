// Shared fixtures for the node --test suites. Not part of the production image.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo, Server as NetServer } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { serve } from '@hono/node-server';
import type { MonitorConfig, MonitorInput } from '../shared/api.ts';
import type { Config } from './config.ts';
import { publicFetch } from './public-port.ts';
import { createRuntime, type Runtime, type RuntimeOverrides } from './runtime.ts';

const cleanups: (() => unknown)[] = [];

// Registered once at the root of each test file. An `after` called from inside a `before`
// hook would belong to that hook and run immediately, so fixtures use atEnd() instead.
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

/** Runs `cleanup` when the test file finishes, newest first. */
export function atEnd(cleanup: () => unknown): void {
  cleanups.push(cleanup);
}

/** A directory that is removed when the test file finishes. Honours TMPDIR. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'uptime-test-'));
  atEnd(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    publicPort: null,
    host: '127.0.0.1',
    dataDir: tempDir(),
    publicUrl: null,
    uiUrl: null,
    secureCookies: false,
    trustProxy: false,
    retentionDays: 30,
    webRoot: join(tempDir(), 'no-web-build'),
    core: null,
    demo: false,
    ...overrides,
  };
}

export function monitorInput(config: MonitorConfig, overrides: Partial<MonitorInput> = {}): MonitorInput {
  return {
    name: 'Testmonitor',
    intervalSeconds: 60,
    timeoutSeconds: 5,
    retries: 0,
    retryIntervalSeconds: 5,
    config,
    channelIds: [],
    ...overrides,
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(condition: () => boolean, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(5);
  }
}

export function listen(server: NetServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

export type TestServer = {
  url: string;
  port: number;
  /** The public port (PUBLIC_PORT), only with `publicPort: true`. */
  publicUrl: string | null;
  runtime: Runtime;
  close: () => Promise<void>;
};

export async function startServer(
  options: { config?: Partial<Config>; overrides?: RuntimeOverrides; startScheduler?: boolean; publicPort?: boolean } = {},
): Promise<TestServer> {
  const runtime = createRuntime(testConfig(options.config), options.overrides);
  if (options.startScheduler !== false) runtime.start();
  const listen = (fetch: Parameters<typeof serve>[0]['fetch']): Promise<Server> =>
    new Promise<Server>((resolve) => {
      const instance = serve({ fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(instance as Server));
    });
  const server = await listen(runtime.app.fetch);
  const publicServer = options.publicPort ? await listen(publicFetch(runtime.app, runtime.config.webRoot)) : null;
  const servers = publicServer ? [server, publicServer] : [server];
  const port = (server.address() as AddressInfo).port;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    const done = Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
    await runtime.stop();
    for (const s of servers) s.closeAllConnections();
    await done;
  };
  atEnd(close);
  const publicUrl = publicServer ? `http://127.0.0.1:${(publicServer.address() as AddressInfo).port}` : null;
  return { url: `http://127.0.0.1:${port}`, port, publicUrl, runtime, close };
}

/** Minimal API client with a cookie jar and the headers the CSRF check expects. */
export class Client {
  readonly base: string;
  /** The session cookie ("uptime_session=…"), null without a session. */
  cookie: string | null = null;
  /** The CSRF cookie and token, fetched from GET /api/auth/state before the first change. */
  csrf: string | null = null;

  constructor(base: string) {
    this.base = base;
  }

  /** Cookie and X-CSRF-Token header for a raw fetch of a state-changing request. */
  async csrfHeaders(): Promise<Record<string, string>> {
    if (!this.csrf) await this.request('GET', '/api/auth/state');
    return this.csrf ? { 'X-CSRF-Token': this.csrf } : {};
  }

  cookieHeader(): string | null {
    const parts = [this.cookie, this.csrf ? `uptime_csrf=${this.csrf}` : null].filter(Boolean);
    return parts.length > 0 ? parts.join('; ') : null;
  }

  async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const csrf = method === 'GET' || method === 'HEAD' ? {} : await this.csrfHeaders();
    const cookie = this.cookieHeader();
    const response = await fetch(this.base + path, {
      method,
      headers: {
        ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...csrf,
        ...headers,
      },
      body: body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(body),
    });
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(';')[0] as string;
      const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
      if (name === 'uptime_csrf') this.csrf = value || null;
      else this.cookie = value ? pair : null;
    }
    return response;
  }

  async json<T = any>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: T; response: Response }> {
    const response = await this.request(method, path, body, headers);
    return { status: response.status, body: (await response.json()) as T, response };
  }
}

export const TEST_PASSWORD = 'richtig-langes-passwort';

/** Runs the first-time setup and returns a logged-in client. */
export async function setupAdmin(server: TestServer): Promise<Client> {
  const token = server.runtime.auth.prepareSetup();
  if (!token) throw new Error('instance already has an admin');
  const client = new Client(server.url);
  const { status } = await client.json('POST', '/api/auth/setup', { setupToken: token, username: 'admin', password: TEST_PASSWORD });
  if (status !== 200) throw new Error(`setup failed with ${status}`);
  return client;
}

// ── Certificates ─────────────────────────────────────────────────────────

const OPENSSL_CONFIG = (dir: string, altNames: string): string => `
[ca]
default_ca = local
[local]
dir = ${dir}
database = ${dir}/index.txt
new_certs_dir = ${dir}
serial = ${dir}/serial
default_md = sha256
policy = anything
x509_extensions = leaf
unique_subject = no
[anything]
commonName = supplied
[leaf]
subjectAltName = ${altNames}
basicConstraints = CA:FALSE
`;

export type TestCa = { dir: string; cert: string; key: string };
export type KeyPair = { cert: string; key: string };

function openssl(...args: string[]): void {
  execFileSync('openssl', args, { stdio: 'pipe' });
}

const KEY_ARGS = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];

export function makeCa(): TestCa {
  const dir = tempDir();
  openssl('req', '-x509', ...KEY_ARGS, '-keyout', `${dir}/ca.key`, '-out', `${dir}/ca.crt`, '-days', '3650', '-subj', `/CN=Uptime Test CA ${Math.random().toString(36).slice(2)}`);
  writeFileSync(`${dir}/index.txt`, '');
  writeFileSync(`${dir}/serial`, '1000\n');
  return { dir, cert: readFileSync(`${dir}/ca.crt`, 'utf8'), key: readFileSync(`${dir}/ca.key`, 'utf8') };
}

/** Issues a leaf certificate with real validity dates, signed by `ca`. */
export function makeLeaf(
  ca: TestCa,
  options: { days?: number; startDate?: string; endDate?: string; altNames?: string } = {},
): KeyPair {
  const dir = join(ca.dir, `leaf-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir);
  const config = join(dir, 'openssl.cnf');
  writeFileSync(config, OPENSSL_CONFIG(ca.dir, options.altNames ?? 'DNS:localhost'));
  openssl('req', ...KEY_ARGS, '-keyout', `${dir}/leaf.key`, '-out', `${dir}/leaf.csr`, '-subj', '/CN=uptime-test');
  const validity = options.endDate
    ? ['-startdate', options.startDate ?? '20000101000000Z', '-enddate', options.endDate]
    : ['-days', String(options.days ?? 365)];
  openssl(
    'ca', '-batch', '-notext', '-config', config,
    '-cert', `${ca.dir}/ca.crt`, '-keyfile', `${ca.dir}/ca.key`,
    '-in', `${dir}/leaf.csr`, '-out', `${dir}/leaf.crt`,
    ...validity,
  );
  return { cert: readFileSync(`${dir}/leaf.crt`, 'utf8'), key: readFileSync(`${dir}/leaf.key`, 'utf8') };
}

export function makeSelfSigned(altNames = 'DNS:localhost'): KeyPair {
  const dir = tempDir();
  openssl('req', '-x509', ...KEY_ARGS, '-keyout', `${dir}/s.key`, '-out', `${dir}/s.crt`, '-days', '30', '-subj', '/CN=uptime-self', '-addext', `subjectAltName=${altNames}`);
  return { cert: readFileSync(`${dir}/s.crt`, 'utf8'), key: readFileSync(`${dir}/s.key`, 'utf8') };
}
