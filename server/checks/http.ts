import http from 'node:http';
import https from 'node:https';
import type { TLSSocket } from 'node:tls';
import type { CheckResult, HttpConfig } from '../../shared/api.ts';
import { clean, daysUntil } from '../format.ts';
import { describeNetError, failure, runWithDeadline, type Checker } from './common.ts';
import { expiryMessage, inspectCertificate, shouldWarn } from './tls.ts';

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

/** Parses "200-299,301". Returns null when the expression is invalid. */
export function parseAcceptedStatus(spec: string): ((code: number) => boolean) | null {
  const ranges: [number, number][] = [];
  for (const part of spec.split(',')) {
    const match = /^\s*(\d{3})(?:\s*-\s*(\d{3}))?\s*$/.exec(part);
    if (!match) return null;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    if (from > to) return null;
    ranges.push([from, to]);
  }
  return (code) => ranges.some(([from, to]) => code >= from && code <= to);
}

type Hop = {
  status: number;
  location: string | null;
  latencyMs: number;
  body: string | null;
  certExpiresAt: number | null;
};

class TlsRejected extends Error {
  readonly certExpiresAt: number | null;
  constructor(message: string, certExpiresAt: number | null) {
    super(message);
    this.certExpiresAt = certExpiresAt;
  }
}

function requestHop(
  url: URL,
  config: HttpConfig,
  startedAt: number,
  track: (req: http.ClientRequest) => void,
): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const library = url.protocol === 'https:' ? https : http;
    const wantBody = config.method === 'GET' && Boolean(config.keyword);
    let certExpiresAt: number | null = null;

    const options: https.RequestOptions = {
      method: config.method,
      agent: false,
      // Verified by hand below, because rejecting during the handshake would make the
      // certificate unreadable and the expiry date is reported either way.
      rejectUnauthorized: false,
      headers: {
        'User-Agent': 'Uptime-Monitor/1.0',
        Accept: '*/*',
        'Accept-Encoding': 'identity',
        Connection: 'close',
      },
    };

    const req = library.request(url, options, (res) => {
      const hopLatency = Math.round(performance.now() - startedAt);
      const hop = (body: string | null): Hop => ({
        status: res.statusCode ?? 0,
        location: res.headers.location ?? null,
        latencyMs: hopLatency,
        body,
        certExpiresAt,
      });

      const isRedirect = config.followRedirects && REDIRECT_CODES.has(res.statusCode ?? 0);
      if (!wantBody || isRedirect) {
        resolve(hop(null));
        res.destroy();
        return;
      }

      const chunks: Buffer[] = [];
      let size = 0;
      const finish = (): void => resolve(hop(Buffer.concat(chunks).toString('utf8')));
      res.on('data', (chunk: Buffer) => {
        const room = MAX_BODY_BYTES - size;
        chunks.push(room < chunk.length ? chunk.subarray(0, room) : chunk);
        size += chunk.length;
        if (size >= MAX_BODY_BYTES) {
          finish();
          res.destroy();
        }
      });
      res.on('end', finish);
      // A truncated body is still searched: the keyword may well be in what arrived.
      res.on('error', finish);
      res.on('close', finish);
    });

    track(req);

    if (url.protocol === 'https:') {
      req.once('socket', (socket) => {
        socket.once('secureConnect', () => {
          const host = url.hostname.replace(/^\[|\]$/g, '');
          const inspection = inspectCertificate(socket as TLSSocket, host, Date.now());
          certExpiresAt = inspection.expiresAt;
          if (inspection.problem && !config.ignoreTlsErrors) {
            reject(new TlsRejected(inspection.problem, inspection.expiresAt));
            req.destroy();
          }
        });
      });
    }

    req.on('error', reject);
    req.end();
  });
}

function evaluate(config: HttpConfig, hop: Hop, certExpiresAt: number | null, now: number): CheckResult {
  const accepted = parseAcceptedStatus(config.acceptedStatus);
  if (!accepted?.(hop.status)) {
    return failure(
      `Statuscode ${hop.status}, erwartet ${clean(config.acceptedStatus, 60)}`,
      hop.latencyMs,
      certExpiresAt,
    );
  }

  if (config.method === 'GET' && config.keyword) {
    const found = (hop.body ?? '').includes(config.keyword);
    const shown = clean(config.keyword, 60);
    if (found && config.keywordInverted) {
      return failure(`Stichwort „${shown}“ gefunden`, hop.latencyMs, certExpiresAt);
    }
    if (!found && !config.keywordInverted) {
      return failure(`Stichwort „${shown}“ nicht gefunden`, hop.latencyMs, certExpiresAt);
    }
  }

  if (shouldWarn(certExpiresAt, config.certWarnDays, now)) {
    return {
      status: 'warn',
      latencyMs: hop.latencyMs,
      message: `Statuscode ${hop.status}, ${expiryMessage(daysUntil(certExpiresAt as number, now))}`,
      certExpiresAt,
    };
  }
  return { status: 'up', latencyMs: hop.latencyMs, message: `Statuscode ${hop.status}`, certExpiresAt };
}

function earliest(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

async function walk(
  config: HttpConfig,
  startedAt: number,
  track: (req: http.ClientRequest) => void,
): Promise<CheckResult> {
  let url = new URL(config.url);
  let redirects = 0;
  // The earliest expiry across the chain: any certificate on the way can break the site.
  let certExpiresAt: number | null = null;

  for (;;) {
    let hop: Hop;
    try {
      hop = await requestHop(url, config, startedAt, track);
    } catch (err) {
      if (err instanceof TlsRejected) {
        return failure(err.message, null, earliest(certExpiresAt, err.certExpiresAt));
      }
      return failure(describeNetError(err), null, certExpiresAt);
    }
    certExpiresAt = earliest(certExpiresAt, hop.certExpiresAt);

    if (!config.followRedirects || !REDIRECT_CODES.has(hop.status)) {
      return evaluate(config, hop, certExpiresAt, Date.now());
    }
    if (!hop.location) {
      return failure(`Statuscode ${hop.status} ohne Weiterleitungsziel`, hop.latencyMs, certExpiresAt);
    }
    if (redirects >= MAX_REDIRECTS) {
      return failure(`Zu viele Weiterleitungen (mehr als ${MAX_REDIRECTS})`, hop.latencyMs, certExpiresAt);
    }

    let next: URL;
    try {
      next = new URL(hop.location, url);
    } catch {
      return failure('Ungültiges Weiterleitungsziel', hop.latencyMs, certExpiresAt);
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      return failure('Weiterleitung auf ein nicht unterstütztes Protokoll', hop.latencyMs, certExpiresAt);
    }
    redirects += 1;
    url = next;
  }
}

export const checkHttp: Checker<HttpConfig> = (config, timeoutMs, signal) => {
  const startedAt = performance.now();
  let active: http.ClientRequest | null = null;
  return runWithDeadline(timeoutMs, signal, (finish) => {
    walk(config, startedAt, (req) => {
      active = req;
    }).then(finish, (err: unknown) => finish(failure(describeNetError(err))));
    return () => active?.destroy();
  });
};
