import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MonitorConfig, MonitorInput } from '../shared/api.ts';
import { failure, type Checker } from './checks/common.ts';
import { expiryMessage, shouldWarn } from './checks/tls.ts';
import { DAY_MS, dayKey, daysUntil } from './format.ts';
import { monitorTarget } from './monitors.ts';
import type { SenderDeps } from './notify/senders.ts';
import type { Runtime } from './runtime.ts';

/*
 * Demo mode (PK95_DEMO=1), after the UI kit's README → "Demo mode": the app runs as usual, but on a
 * fresh database in a temporary directory, with the sample data of PK95 Core's demo
 * (app/Demo/Apps/UptimeDemo.php: same names, numbers and states) and with fake checks. Nothing
 * leaves the app: no HTTP, ping, TCP or DNS check, no notification.
 */

export const DEMO_USERNAME = 'demo';
export const DEMO_PASSWORD = 'pk95-demo-2026';
export const DEMO_LOCKED = 'In der Demo nicht möglich.';

/**
 * The addresses of the sample network, 1:1 as in Core's UptimeDemo: the Muster GmbH LAN, an example
 * range (RFC 5737) and a well-known public resolver that is only shown, never contacted.
 */
const ADDR = {
  router: '192.168.10.1',
  dns: '192.168.10.5',
  dc01: '192.168.10.10',
  file01: '192.168.10.12',
  nas01: '192.168.10.20',
  drucker: '192.168.10.40',
  home: '198.51.100.24',
  publicResolver: '1.1.1.1',
} as const;

const MIN = 60;
const HOUR = 3600;
const DAY = 86_400;

/** [seconds ago from, seconds ago to (null: still going on), cause] */
type Period = [number, number | null, string];
/** [seconds ago, duration in seconds, cause] */
type PastIncident = [number, number, string];

type DemoMonitor = {
  name: string;
  group: string;
  config: MonitorConfig;
  interval: number;
  /** Usual latency in ms. */
  latency: number;
  /** Seconds until the certificate expires (HTTPS only). */
  certIn: number | null;
  /** Seconds since the monitor was created. */
  created: number;
  down: Period[];
  /** Seconds since the certificate warning holds. */
  warnSince: number | null;
  up7d: number;
  up30d: number;
  up90d: number;
  incidents: PastIncident[];
};

function http(host: string, path = '/', acceptedStatus = '200-399'): MonitorConfig {
  return {
    type: 'http',
    url: `https://${host}${path}`,
    method: 'GET',
    acceptedStatus,
    keyword: '',
    keywordInverted: false,
    followRedirects: true,
    ignoreTlsErrors: false,
    certWarnDays: 14,
  };
}

function define(name: string, group: string, config: MonitorConfig, o: Partial<DemoMonitor> & { latency: number; created: number }): DemoMonitor {
  return {
    name,
    group,
    config,
    interval: o.interval ?? 60,
    latency: o.latency,
    certIn: o.certIn ?? null,
    created: o.created,
    down: o.down ?? [],
    warnSince: o.warnSince ?? null,
    up7d: o.up7d ?? 100,
    up30d: o.up30d ?? 100,
    up90d: o.up90d ?? 100,
    incidents: o.incidents ?? [],
  };
}

const noAnswer = (host: string): string => `Keine Antwort von ${host}`;

/** Muster GmbH: public apps behind PK95 Proxy, servers and network, as in Core's demo. */
export const DEMO_MONITORS: Record<string, DemoMonitor> = {
  nextcloud: define('Nextcloud (nextcloud.muster.example)', 'Apps', http('nextcloud.muster.example'), {
    latency: 212, certIn: 89 * DAY - 14 * HOUR, created: 45 * DAY, up7d: 99.95, up30d: 99.91, up90d: 99.94,
    incidents: [[12 * DAY + 3 * HOUR, 7 * MIN, 'Statuscode 503, erwartet 200-399']],
  }),
  vault: define('Vaultwarden (vault.muster.example)', 'Apps', http('vault.muster.example', '/alive'), {
    latency: 38, certIn: 61 * DAY, created: 44 * DAY, up7d: 100, up30d: 100, up90d: 99.99,
  }),
  git: define('Gitea (git.muster.example)', 'Apps', http('git.muster.example', '/api/healthz'), {
    latency: 57, certIn: 47 * DAY, created: 38 * DAY, up7d: 100, up30d: 99.98, up90d: 99.98,
    incidents: [[23 * DAY + 2 * HOUR, 3 * MIN, 'Statuscode 502, erwartet 200-399']],
  }),
  wiki: define('BookStack (wiki.muster.example)', 'Apps', http('wiki.muster.example', '/status'), {
    latency: 94, certIn: 8 * DAY + 5 * HOUR, created: 31 * DAY, up7d: 100, up30d: 99.99, up90d: 99.99, warnSince: 4 * DAY + 2 * HOUR,
  }),
  paperless: define('Paperless-ngx (paperless.muster.example)', 'Apps', http('paperless.muster.example'), {
    latency: 148, certIn: 88 * DAY + 20 * HOUR, created: 26 * HOUR, up7d: 99.72, up30d: 99.72, up90d: 99.72,
    down: [[6 * HOUR + 4 * MIN, 6 * HOUR, 'Statuscode 502, erwartet 200-399']],
  }),
  status: define('Statusseiten (status.muster.example)', 'Apps', http('status.muster.example', '/api/public/status', '200-299'), {
    latency: 29, certIn: 72 * DAY, created: 52 * DAY, up7d: 100, up30d: 100, up90d: 99.99,
  }),
  dc01: define('srv-dc01 (LDAP)', 'Server', { type: 'tcp', host: ADDR.dc01, port: 389 }, {
    latency: 1, created: 58 * DAY, up7d: 100, up30d: 100, up90d: 99.98,
  }),
  file01: define('srv-file01 (SMB)', 'Server', { type: 'tcp', host: ADDR.file01, port: 445 }, {
    latency: 1, created: 58 * DAY, up7d: 100, up30d: 99.99, up90d: 99.97,
  }),
  nas01: define('nas01', 'Server', { type: 'ping', host: ADDR.nas01 }, {
    latency: 1, created: 58 * DAY, up7d: 99.97, up30d: 99.96, up90d: 99.95,
    down: [[19 * HOUR + 7 * MIN, 19 * HOUR + 4 * MIN, noAnswer(ADDR.nas01)]],
  }),
  router: define('Router (FRITZ!Box)', 'Netzwerk', { type: 'ping', host: ADDR.router }, {
    latency: 1, created: 58 * DAY, up7d: 100, up30d: 100, up90d: 99.99,
  }),
  dns: define(`Interner DNS (${ADDR.dns})`, 'Netzwerk', { type: 'dns', host: 'nextcloud.muster.example', recordType: 'A', expected: ADDR.dns, resolver: ADDR.dns }, {
    latency: 3, created: 57 * DAY, up7d: 100, up30d: 100, up90d: 100,
  }),
  dyndns: define('DynDNS home.muster.example', 'Netzwerk', { type: 'dns', host: 'home.muster.example', recordType: 'A', expected: ADDR.home, resolver: ADDR.publicResolver }, {
    latency: 14, created: 50 * DAY, interval: 300, up7d: 100, up30d: 99.93, up90d: 99.96,
  }),
  'drucker-eg': define('drucker-eg', 'Netzwerk', { type: 'ping', host: ADDR.drucker }, {
    latency: 2, created: 56 * DAY, up7d: 99.21, up30d: 98.87, up90d: 99.12,
    down: [[12 * MIN, null, noAnswer(ADDR.drucker)]],
    incidents: [
      [3 * DAY + 5 * HOUR, 41 * MIN, noAnswer(ADDR.drucker)],
      [9 * DAY + 7 * HOUR, 2 * HOUR + 15 * MIN, noAnswer(ADDR.drucker)],
    ],
  }),
};

// ── Fresh data directory ────────────────────────────────────────────────

/** A new temporary directory for the demo database, never the data volume. */
export function demoDataDir(): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'pk95uptime-demo-'));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

// ── Fake checks ─────────────────────────────────────────────────────────

const BASE_LATENCY: Record<MonitorConfig['type'], number> = { http: 120, tcp: 6, ping: 3, dns: 12, certificate: 45, push: 0 };

/** Around the usual value: 25 % faster to 45 % slower, as in Core's demo. */
function jitter(latency: number, random: () => number): number {
  return Math.max(1, Math.round((latency * (100 + Math.floor(random() * 71) - 25)) / 100));
}

/**
 * Answers like the real checkers, without touching the network. The sample monitors keep their
 * state (drucker-eg stays down, the certificate of wiki stays close to expiry); every other
 * target, e.g. one a visitor tries with "Testen", is up with an invented latency.
 */
export function demoChecker(startedAt: number, now: () => number = Date.now, random: () => number = Math.random): Checker<MonitorConfig> {
  const scripts = new Map<string, DemoMonitor>();
  for (const monitor of Object.values(DEMO_MONITORS)) scripts.set(monitorTarget(monitor.config), monitor);

  return async (config) => {
    await Promise.resolve();
    const at = now();
    const script = scripts.get(monitorTarget(config));
    const latency = jitter(script?.latency ?? BASE_LATENCY[config.type], random);
    const ongoing = script?.down.find(([, to]) => to === null);
    if (ongoing) return failure(ongoing[2], config.type === 'http' ? latency : null);

    switch (config.type) {
      case 'http': {
        const certExpiresAt = config.url.startsWith('https://') ? startedAt + (script?.certIn ?? 60 * DAY) * 1000 : null;
        if (shouldWarn(certExpiresAt, config.certWarnDays, at)) {
          return { status: 'warn', latencyMs: latency, message: `Statuscode 200, ${expiryMessage(daysUntil(certExpiresAt as number, at))}`, certExpiresAt };
        }
        return { status: 'up', latencyMs: latency, message: 'Statuscode 200', certExpiresAt };
      }
      case 'tcp':
        return { status: 'up', latencyMs: latency, message: 'Verbindung hergestellt', certExpiresAt: null };
      case 'ping':
        return { status: 'up', latencyMs: latency, message: 'Antwort erhalten', certExpiresAt: null };
      case 'dns':
        return { status: 'up', latencyMs: latency, message: `${config.recordType}-Eintrag: ${config.expected || '192.0.2.80'}`, certExpiresAt: null };
      case 'certificate': {
        const certExpiresAt = startedAt + 60 * DAY * 1000;
        const days = daysUntil(certExpiresAt, at);
        if (shouldWarn(certExpiresAt, config.warnDays, at)) return { status: 'warn', latencyMs: latency, message: expiryMessage(days), certExpiresAt };
        return { status: 'up', latencyMs: latency, message: `Zertifikat gültig, noch ${days} ${days === 1 ? 'Tag' : 'Tage'}`, certExpiresAt };
      }
      case 'push':
        return failure('Push-Monitore werden nicht aktiv geprüft');
    }
  };
}

// ── No notification leaves the demo ─────────────────────────────────────

export const DEMO_NOT_SENT = 'In der Demo werden keine Benachrichtigungen verschickt.';
const NOT_SENT = DEMO_NOT_SENT;

export const demoSenderDeps: SenderDeps = {
  fetch: () => Promise.reject(new Error(NOT_SENT)),
  createMailTransport: () => ({
    sendMail: () => Promise.reject(new Error(NOT_SENT)),
    close: () => undefined,
  }),
};

// ── Sample data ─────────────────────────────────────────────────────────

/** Older history is kept coarser: enough for the 7 and 30 day charts. */
const OLD_STEP_S = 10 * MIN;
const RAW_DAYS = 30;

function stateAt(m: DemoMonitor, secondsAgo: number): { status: 'up' | 'warn' | 'down'; cause: string | null } {
  for (const [from, to, cause] of m.down) {
    if (secondsAgo <= from && secondsAgo >= (to ?? 0)) return { status: 'down', cause };
  }
  for (const [ago, duration, cause] of m.incidents) {
    if (secondsAgo <= ago && secondsAgo >= ago - duration) return { status: 'down', cause };
  }
  if (m.warnSince !== null && secondsAgo <= m.warnSince) return { status: 'warn', cause: null };
  return { status: 'up', cause: null };
}

function upMessage(m: DemoMonitor, status: 'up' | 'warn', startedAt: number, at: number): string {
  const config = m.config;
  switch (config.type) {
    case 'http':
      return status === 'warn' && m.certIn !== null
        ? `Statuscode 200, ${expiryMessage(daysUntil(startedAt + m.certIn * 1000, at))}`
        : 'Statuscode 200';
    case 'tcp':
      return 'Verbindung hergestellt';
    case 'ping':
      return 'Antwort erhalten';
    case 'dns':
      return `${config.recordType}-Eintrag: ${config.expected ?? ''}`;
    default:
      return 'OK';
  }
}

/** Seconds of a down period inside [fromAgo, toAgo], measured in seconds ago. */
function overlap(aFrom: number, aTo: number, bFrom: number, bTo: number): number {
  return Math.max(0, Math.min(aFrom, bFrom) - Math.max(aTo, bTo));
}

/**
 * Checks and failed checks per calendar day (0 = today), then down checks added on days without
 * a visible outage until the 7, 30 and 90 day values of Core's demo come out.
 */
function dailyTotals(m: DemoMonitor, now: number): { day: string; up: number; down: number }[] {
  const days: { day: string; up: number; down: number }[] = [];
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  for (let k = 0; k < 90; k++) {
    const start = new Date(midnight);
    start.setDate(start.getDate() - k);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    const fromAgo = Math.min(m.created, (now - start.getTime()) / 1000);
    const toAgo = Math.max(0, (now - end.getTime()) / 1000);
    if (fromAgo <= toAgo) {
      days.push({ day: dayKey(start.getTime()), up: 0, down: 0 });
      continue;
    }
    const checks = Math.floor((fromAgo - toAgo) / m.interval);
    let downSeconds = 0;
    for (const [from, to] of m.down) downSeconds += overlap(fromAgo, toAgo, from, to ?? 0);
    for (const [ago, duration] of m.incidents) downSeconds += overlap(fromAgo, toAgo, ago, ago - duration);
    const down = Math.min(checks, downSeconds > 0 ? Math.max(1, Math.round(downSeconds / m.interval)) : 0);
    days.push({ day: dayKey(start.getTime()), up: checks - down, down });
  }

  const adjust = (window: number, target: number, from: number) => {
    const inWindow = days.slice(0, window);
    const all = inWindow.reduce((sum, d) => sum + d.up + d.down, 0);
    const down = inWindow.reduce((sum, d) => sum + d.down, 0);
    // The most failures that still floor to the target (server/format.ts → percent()).
    let missing = Math.floor((all * (100 - target)) / 100) - down;
    const free = days.slice(from, window).filter((day) => day.down === 0 && day.up > 0);
    // Spread them over days that had no visible outage, outside the 24 h bars.
    for (let n = 0; missing > 0 && free.length > 0; n++) {
      const day = free[n % free.length] as { up: number; down: number };
      const take = Math.min(missing, Math.max(1, Math.ceil(missing / free.length)), day.up);
      day.up -= take;
      day.down += take;
      missing -= take;
      if (n > 10_000) break;
    }
  };
  adjust(7, m.up7d, 2);
  adjust(30, m.up30d, 7);
  adjust(90, m.up90d, 30);
  return days;
}

/**
 * Fills a fresh database with the demo: the user, the monitors of Muster GmbH with their history,
 * incidents and daily values, two status pages and two notification channels. Times are relative
 * to `now`, so the demo always looks current.
 */
export async function seedDemo(runtime: Runtime, now: number = Date.now()): Promise<void> {
  const { db, monitors, statusPage, channels, auth } = runtime;
  await auth.createAdmin(DEMO_USERNAME, DEMO_PASSWORD);

  const ids: Record<string, string> = {};
  const insertBeat = db.prepare('INSERT INTO heartbeats (monitor_id, at, status, latency_ms, message) VALUES (?, ?, ?, ?, ?)');
  const insertDay = db.prepare(
    'INSERT INTO daily_stats (monitor_id, day, up_checks, down_checks, latency_sum, latency_count) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertIncident = db.prepare('INSERT INTO incidents (id, monitor_id, started_at, resolved_at, cause) VALUES (?, ?, ?, ?, ?)');
  let seed = 1;
  const random = (): number => {
    seed = (seed * 16_807) % 2_147_483_647;
    return seed / 2_147_483_647;
  };

  const inputs: Record<string, MonitorInput> = {};
  for (const [key, m] of Object.entries(DEMO_MONITORS)) {
    inputs[key] = {
      name: m.name,
      group: m.group,
      intervalSeconds: m.interval,
      timeoutSeconds: m.config.type === 'http' ? 10 : 5,
      retries: m.config.type === 'ping' ? 2 : 1,
      retryIntervalSeconds: 30,
      config: m.config,
      channelIds: [],
    };
    ids[key] = monitors.create(inputs[key], now - m.created * 1000).id;
  }

  // The history in one transaction: tens of thousands of rows.
  db.exec('BEGIN');
  try {
    for (const [key, m] of Object.entries(DEMO_MONITORS)) {
      const row = { id: ids[key] as string };
      const input = inputs[key] as MonitorInput;

      // Raw checks: the last 24 h at the real interval, before that coarser, up to 30 days.
      const lastCheck = now - (4 + Math.floor(random() * Math.max(1, m.interval - 9))) * 1000;
      const oldest = now - Math.min(m.created, RAW_DAYS * DAY) * 1000;
      let last: { at: number; status: string; latency: number | null; message: string | null } | null = null;
      for (let at = lastCheck; at > oldest; ) {
        const ago = (now - at) / 1000;
        const { status, cause } = stateAt(m, ago);
        const latency = status === 'down' && m.config.type !== 'http' ? null : jitter(m.latency, random);
        const message = status === 'down' ? cause : status === 'warn' ? upMessage(m, status, now, at) : null;
        insertBeat.run(row.id, at, status, latency, message);
        last ??= { at, status, latency, message: status === 'down' ? cause : upMessage(m, status, now, at) };
        at -= (ago < DAY ? m.interval : OLD_STEP_S) * 1000;
      }

      for (const day of dailyTotals(m, now)) {
        if (day.up + day.down === 0) continue;
        const latencySum = day.up * m.latency;
        insertDay.run(row.id, day.day, day.up, day.down, latencySum, day.up);
      }

      const incidents: [number, number | null, string][] = [
        ...m.down.map(([from, to, cause]): [number, number | null, string] => [from, to, cause]),
        ...m.incidents.map(([ago, duration, cause]): [number, number | null, string] => [ago, ago - duration, cause]),
      ];
      incidents.sort((a, b) => a[0] - b[0]);
      incidents.forEach(([from, to, cause], n) => {
        insertIncident.run(`${row.id}-i${n}`, row.id, now - from * 1000, to === null ? null : now - to * 1000, cause);
      });

      const current = stateAt(m, 0).status;
      const ongoing = m.down.find(([, to]) => to === null);
      const lastEnd = Math.min(...m.down.filter(([, to]) => to !== null).map(([, to]) => to as number), m.created);
      const since = ongoing ? now - ongoing[0] * 1000 : current === 'warn' ? now - (m.warnSince as number) * 1000 : now - lastEnd * 1000;
      const certExpiresAt = m.certIn === null ? null : now + m.certIn * 1000;
      db.prepare(
        `UPDATE monitors SET status = ?, status_since = ?, consecutive_failures = ?, last_check_at = ?, last_latency_ms = ?,
           last_message = ?, cert_expires_at = ?, last_cert_alert_days = ? WHERE id = ?`,
      ).run(
        current,
        since,
        ongoing ? input.retries + 1 : 0,
        last?.at ?? null,
        last?.latency ?? null,
        last?.message ?? null,
        certExpiresAt,
        current === 'warn' ? 14 : null,
        row.id,
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  {
    const entry = (key: string, publicName: string, group: string) => ({ monitorId: ids[key] as string, publicName, group });
    statusPage.create(
      {
        slug: 'muster-gmbh',
        enabled: true,
        title: 'Muster GmbH – Systemstatus',
        description: 'Aktueller Status unserer Online-Dienste für Mitarbeitende, Kunden und Partner.',
        range: '30d',
        monitors: [
          entry('nextcloud', 'Nextcloud (Dateien & Kalender)', 'Zusammenarbeit'),
          entry('wiki', 'Wiki', 'Zusammenarbeit'),
          entry('paperless', 'Dokumentenarchiv', 'Zusammenarbeit'),
          entry('vault', 'Passwort-Tresor', 'Werkzeuge'),
          entry('git', 'Git-Server', 'Werkzeuge'),
        ],
      },
      now - 40 * DAY_MS,
    );
    statusPage.create(
      {
        slug: 'it-intern',
        enabled: false,
        title: 'IT intern',
        description: 'Server, Netzwerk und Drucker im Büro Musterstadt.',
        range: '7d',
        monitors: [
          entry('dc01', 'Anmeldung (Domäne)', 'Server'),
          entry('file01', 'Dateiserver', 'Server'),
          entry('nas01', 'NAS / Sicherungen', 'Server'),
          entry('router', 'Internet', 'Netzwerk'),
          entry('drucker-eg', 'Drucker Erdgeschoss', 'Geräte'),
        ],
      },
      now - 33 * DAY_MS,
    );

    const lastSuccess = now - 61 * DAY_MS;
    const telegram = channels.create(
      { name: 'IT-Bereitschaft (Telegram)', enabled: false, defaultForNewMonitors: false, config: { type: 'telegram', botToken: '123456789:demo-kein-echter-token', chatId: '-1001234567890' } },
      now - 58 * DAY_MS,
    );
    const mail = channels.create(
      {
        name: 'it@muster.example',
        enabled: false,
        defaultForNewMonitors: false,
        config: { type: 'email', host: 'mail.muster.example', port: 587, secure: false, username: 'uptime', password: 'demo-kein-echtes-passwort', from: 'uptime@muster.example', to: 'it@muster.example' },
      },
      now - 58 * DAY_MS,
    );
    db.prepare('UPDATE channels SET last_success_at = ? WHERE id IN (?, ?)').run(lastSuccess, telegram.id, mail.id);
  }
}
