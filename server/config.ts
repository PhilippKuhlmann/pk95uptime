import { resolve } from 'node:path';

export type Config = {
  port: number;
  host: string;
  dataDir: string;
  /** Normalised without trailing slash. Null when PUBLIC_URL is not set. */
  publicUrl: string | null;
  secureCookies: boolean;
  trustProxy: boolean;
  retentionDays: number;
  webRoot: string;
};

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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicUrl = parsePublicUrl(env.PUBLIC_URL);
  return {
    port: parseIntInRange('PORT', env.PORT, 3001, 0, 65535),
    host: env.HOST || '0.0.0.0',
    dataDir: resolve(env.DATA_DIR || './data'),
    publicUrl,
    secureCookies: publicUrl?.startsWith('https://') ?? false,
    trustProxy: env.TRUST_PROXY === '1',
    retentionDays: parseIntInRange('RETENTION_DAYS', env.RETENTION_DAYS, 30, 1, 3650),
    webRoot: resolve(import.meta.dirname, '../dist/web'),
  };
}
