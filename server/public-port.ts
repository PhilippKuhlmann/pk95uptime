// The public port (PUBLIC_PORT): only the public status pages, for a proxy in front of it, e.g.
// https://status.example.org/status/<slug>. The main port keeps admin, API, push and PK95 Core.
//
// An allow list in front of the full app: a request reaches the app only when its method and path
// are on the list, so a route added to the app later stays off this port unless it is added here.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { log } from './log.ts';

/** Same addresses as the status page in web/src/main.tsx, limited to the characters of a slug. */
const PUBLIC_PAGE = /^\/status(?:\/[A-Za-z0-9-]{1,60})?\/?$/;
const PUBLIC_API = /^\/api\/public\/status(?:\/[A-Za-z0-9-]{1,60})?$/;
/** Files from web/public that the page loads: the theme script and the logo of the PK95 UI kit. */
const PUBLIC_FILES = new Set(['/favicon.svg', '/ui/theme.js', '/ui/logos/uptime.svg']);
/** The entry chunk and the chunk of the public page, with what they import. Never the admin chunk. */
const PUBLIC_ENTRIES = ['index.html', 'src/public/PublicStatus.tsx'];

type ManifestChunk = { file: string; css?: string[]; assets?: string[]; imports?: string[] };

/**
 * The files under /assets the public page needs, from the Vite manifest of the build
 * (dist/web/.vite/manifest.json). Empty when there is no build, or the manifest is missing.
 */
export function publicAssets(webRoot: string): Set<string> {
  const path = join(webRoot, '.vite', 'manifest.json');
  if (!existsSync(webRoot)) return new Set();
  if (!existsSync(path)) {
    log.warn('dist/web/.vite/manifest.json fehlt: Der öffentliche Port liefert keine Dateien der Oberfläche aus.');
    return new Set();
  }
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, ManifestChunk>;
  const files = new Set<string>();
  const seen = new Set<string>();
  const visit = (key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    const chunk = manifest[key];
    if (!chunk) return;
    for (const file of [chunk.file, ...(chunk.css ?? []), ...(chunk.assets ?? [])]) files.add(`/${file}`);
    // Static imports only: dynamic imports of the entry include the admin interface.
    for (const imported of chunk.imports ?? []) visit(imported);
  };
  for (const entry of PUBLIC_ENTRIES) visit(entry);
  return files;
}

/** True when the public port passes this request on to the app. */
export function isPublicRequest(method: string, path: string, assets: ReadonlySet<string>): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  return PUBLIC_PAGE.test(path) || PUBLIC_API.test(path) || PUBLIC_FILES.has(path) || assets.has(path);
}

const NOT_FOUND_HEADERS = {
  'Content-Type': 'text/plain; charset=UTF-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
} as const;

/** The fetch handler of the public port. */
export function publicFetch(app: Hono<any>, webRoot: string): (request: Request, env?: unknown) => Response | Promise<Response> {
  const assets = publicAssets(webRoot);
  return (request, env) => {
    // The same parsed path Hono routes on: "..", "%2e%2e" and the like are resolved already.
    const path = new URL(request.url).pathname;
    if (!isPublicRequest(request.method, path, assets)) return new Response('Nicht gefunden', { status: 404, headers: NOT_FOUND_HEADERS });
    return app.fetch(request, env);
  };
}
