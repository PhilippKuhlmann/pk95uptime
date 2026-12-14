import { resolve } from 'node:path';

export type Config = {
  port: number;
  /**
   * Second port that serves only the public status pages (PUBLIC_PORT). Null: off. Everything
   * else, admin, API, push and PK95 Core's endpoints, stays on `port` only.
   */
  publicPort: number | null;
  host: string;
  dataDir: string;
  /** Normalised without trailing slash. Null when PUBLIC_URL is not set. */
  publicUrl: string | null;
  /**
   * HTTPS address of the own interface (PK95_UI_URL), for passkeys: relying party id = host,
   * expected origin = origin. Null when unset or not https; then every passkey path answers 404.
   */
  uiUrl: { origin: string; rpId: string } | null;
  secureCookies: boolean;
  trustProxy: boolean;
  retentionDays: number;
  webRoot: string;
  /** Set when PK95 Core runs this instance (PK95_CORE_MODE=1): see PK95 Core, docs/app-protocol.md. */
  core: CoreConfig | null;
  /**
   * Demo mode (PK95_DEMO=1, ui-kit README → "Demo mode"): sample data in a temporary directory,
   * fake checks, no notification leaves the app. Always false under PK95 Core.
   */
  demo: boolean;
};

export type CoreConfig = {
  /** Base URL of PK95 Core inside the Docker network, without trailing slash. */
  url: string;
  /** Service token Core sends as "Authorization: Bearer …" and expects on events. */
  token: string;
};

function parseCore(env: NodeJS.ProcessEnv): CoreConfig | null {
  if (env.PK95_CORE_MODE !== '1') return null;
  const token = env.PK95_CORE_TOKEN ?? '';
  if (token.length < 32) throw new Error('PK95_CORE_TOKEN must be set (at least 32 characters) when PK95_CORE_MODE=1');
  let url: URL;
  try {
    url = new URL(env.PK95_CORE_URL ?? '');
  } catch {
    throw new Error('PK95_CORE_URL is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('PK95_CORE_URL must start with http:// or https://');
  return { url: `${url.origin}${url.pathname}`.replace(/\/+$/, ''), token };
}

function parseIntInRange(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parsePublicUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('PUBLIC_URL is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('PUBLIC_URL must start with http:// or https://');
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

function parseUiUrl(raw: string | undefined): { origin: string; rpId: string } | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('PK95_UI_URL is not a valid URL');
  }
  if (url.protocol !== 'https:') return null;
  return { origin: url.origin, rpId: url.hostname };
}

const TRUE_WORDS = new Set(['1', 'true', 'yes', 'on']);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicUrl = parsePublicUrl(env.PUBLIC_URL);
  const port = parseIntInRange('PORT', env.PORT, 3001, 0, 65535);
  const publicPort = env.PUBLIC_PORT ? parseIntInRange('PUBLIC_PORT', env.PUBLIC_PORT, 0, 1, 65535) : null;
  if (publicPort !== null && publicPort === port) throw new Error('PUBLIC_PORT must differ from PORT');
  return {
    port,
    publicPort,
    host: env.HOST || '0.0.0.0',
    dataDir: resolve(env.DATA_DIR || './data'),
    publicUrl,
    uiUrl: parseUiUrl(env.PK95_UI_URL),
    secureCookies: publicUrl?.startsWith('https://') ?? false,
    trustProxy: env.TRUST_PROXY === '1',
    retentionDays: parseIntInRange('RETENTION_DAYS', env.RETENTION_DAYS, 30, 1, 3650),
    webRoot: resolve(import.meta.dirname, '../dist/web'),
    core: parseCore(env),
    demo: TRUE_WORDS.has((env.PK95_DEMO ?? '').trim().toLowerCase()) && env.PK95_CORE_MODE !== '1',
  };
}
