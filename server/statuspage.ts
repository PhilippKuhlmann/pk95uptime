import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  MonitorStatus,
  PublicBar,
  PublicMonitor,
  PublicStatus,
  PublicStatusResponse,
  StatusPageConfig,
  StatusPageInput,
  StatusPageMonitorConfig,
  StatusPageRange,
} from '../shared/api.ts';
import { DAY_MS, dayKey, percent } from './format.ts';
import type { MonitorStore } from './monitors.ts';

const KEY_SECRET_KEY = 'status_page_key_secret';
export const PUBLIC_CACHE_MS = 30_000;
export const MAX_STATUS_PAGES = 50;
const HOUR_MS = 60 * 60 * 1000;
const MIN_INCIDENT_LOOKBACK_MS = 7 * DAY_MS;
const MAX_PUBLIC_INCIDENTS = 20;

/** The short ranges are cut into hours or six-hour spans, the long ones into calendar days. */
const RANGE_SPANS: Record<StatusPageRange, { kind: 'hours'; count: number; hours: number } | { kind: 'days'; count: number }> = {
  '24h': { kind: 'hours', count: 24, hours: 1 },
  '7d': { kind: 'hours', count: 28, hours: 6 },
  '30d': { kind: 'days', count: 30 },
  '90d': { kind: 'days', count: 90 },
};

const RANGE_MS: Record<StatusPageRange, number> = { '24h': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS, '90d': 90 * DAY_MS };

type PageRow = {
  id: string;
  slug: string;
  enabled: number;
  title: string;
  description: string;
  period: string;
  monitors: string;
  created_at: number;
};

function isRange(value: string): value is StatusPageRange {
  return value in RANGE_SPANS;
}

function toConfig(row: PageRow): StatusPageConfig {
  let monitors: StatusPageMonitorConfig[] = [];
  try {
    const parsed: unknown = JSON.parse(row.monitors);
    if (Array.isArray(parsed)) monitors = parsed as StatusPageMonitorConfig[];
  } catch {
    // A broken list shows as an empty page rather than taking the admin view down.
  }
  return {
    id: row.id,
    slug: row.slug,
    enabled: row.enabled === 1,
    title: row.title,
    description: row.description,
    range: isRange(row.period) ? row.period : '90d',
    monitors,
    createdAt: row.created_at,
  };
}

function toPublicStatus(status: MonitorStatus): PublicStatus {
  switch (status) {
    case 'up':
      return 'operational';
    case 'warn':
      return 'degraded';
    case 'down':
      return 'outage';
    case 'paused':
      return 'paused';
    case 'pending':
      return 'unknown';
  }
}

function overallStatus(statuses: PublicStatus[]): PublicStatus {
  if (statuses.length === 0) return 'unknown';
  if (statuses.includes('outage')) return 'outage';
  if (statuses.includes('degraded')) return 'degraded';
  if (statuses.includes('operational')) return 'operational';
  return statuses.every((status) => status === 'paused') ? 'paused' : 'unknown';
}

/** Local midnight `offsetDays` from the day of `at`, stepping by calendar so DST does not shift it. */
function dayStart(at: number, offsetDays: number): number {
  const date = new Date(at);
  date.setDate(date.getDate() + offsetDays);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Start of the span of `hours` that contains `at`, on the local clock (0, 6, 12, 18 for six). */
function hourSpanStart(at: number, hours: number): number {
  const date = new Date(at);
  date.setMinutes(0, 0, 0);
  date.setHours(date.getHours() - (date.getHours() % hours));
  return date.getTime();
}

export class StatusPageService {
  private readonly db: DatabaseSync;
  private readonly monitors: MonitorStore;
  private readonly now: () => number;
  private readonly cache = new Map<string, { expiresAt: number; body: PublicStatusResponse }>();

  constructor(db: DatabaseSync, monitors: MonitorStore, now: () => number = Date.now) {
    this.db = db;
    this.monitors = monitors;
    this.now = now;
  }

  // ── Admin ────────────────────────────────────────────────────────────

  list(): StatusPageConfig[] {
    const rows = this.db.prepare('SELECT * FROM status_pages ORDER BY created_at, id').all() as PageRow[];
    return rows.map(toConfig);
  }

  get(id: string): StatusPageConfig | null {
    const row = this.db.prepare('SELECT * FROM status_pages WHERE id = ?').get(id) as PageRow | undefined;
    return row ? toConfig(row) : null;
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM status_pages').get() as { n: number }).n;
  }

  /** True when another page already has this address. Addresses differ only in more than case. */
  slugTaken(slug: string, exceptId?: string): boolean {
    const row = this.db.prepare('SELECT id FROM status_pages WHERE slug = ? COLLATE NOCASE').get(slug) as { id: string } | undefined;
    return row !== undefined && row.id !== exceptId;
  }

  create(input: StatusPageInput, now: number): StatusPageConfig {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO status_pages (id, slug, enabled, title, description, period, monitors, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.slug, input.enabled ? 1 : 0, input.title, input.description, input.range, JSON.stringify(input.monitors), now);
    this.invalidate();
    return this.get(id) as StatusPageConfig;
  }

  update(id: string, input: StatusPageInput): StatusPageConfig | null {
    const result = this.db
      .prepare('UPDATE status_pages SET slug = ?, enabled = ?, title = ?, description = ?, period = ?, monitors = ? WHERE id = ?')
      .run(input.slug, input.enabled ? 1 : 0, input.title, input.description, input.range, JSON.stringify(input.monitors), id);
    this.invalidate();
    return result.changes === 0 ? null : this.get(id);
  }

  delete(id: string): boolean {
    const result = this.db.prepare('DELETE FROM status_pages WHERE id = ?').run(id);
    this.invalidate();
    return result.changes > 0;
  }

  /** Removes a deleted monitor from every page, so it does not linger as a dead entry. */
  removeMonitor(monitorId: string): void {
    for (const page of this.list()) {
      if (!page.monitors.some((entry) => entry.monitorId === monitorId)) continue;
      this.db
        .prepare('UPDATE status_pages SET monitors = ? WHERE id = ?')
        .run(JSON.stringify(page.monitors.filter((entry) => entry.monitorId !== monitorId)), page.id);
    }
    this.invalidate();
  }

  invalidate(): void {
    this.cache.clear();
  }

  // ── Public ───────────────────────────────────────────────────────────

  private getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  /** Stable, opaque key per entry. Without the secret it cannot be tied to a monitor id. */
  private publicKey(monitorId: string): string {
    let secret = this.getSetting(KEY_SECRET_KEY);
    if (!secret) {
      secret = randomBytes(32).toString('base64url');
      this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING').run(KEY_SECRET_KEY, secret);
      secret = this.getSetting(KEY_SECRET_KEY) as string;
    }
    return createHmac('sha256', secret).update(monitorId).digest('base64url').slice(0, 16);
  }

  private bars(monitorId: string, range: StatusPageRange, now: number): { bars: PublicBar[]; uptime: number | null } {
    const spans = RANGE_SPANS[range];
    const bars: PublicBar[] = [];
    let good = 0;
    let bad = 0;
    const add = (start: number, end: number, stat: { good: number; bad: number } | undefined) => {
      if (stat) {
        good += stat.good;
        bad += stat.bad;
      }
      bars.push({ start, end, uptime: stat ? percent(stat.good, stat.good + stat.bad) : null });
    };

    if (spans.kind === 'days') {
      const stats = this.monitors.dailyStats(monitorId, dayKey(now, -(spans.count - 1)));
      for (let offset = spans.count - 1; offset >= 0; offset--) {
        add(dayStart(now, -offset), dayStart(now, -offset + 1), stats.get(dayKey(now, -offset)));
      }
    } else {
      const size = spans.hours * HOUR_MS;
      const first = hourSpanStart(now, spans.hours) - (spans.count - 1) * size;
      const stats = this.monitors.spanStats(monitorId, first, size, spans.count);
      for (let index = 0; index < spans.count; index++) {
        const stat = stats.get(index);
        // A span without a single conclusive check has nothing to say.
        add(first + index * size, first + (index + 1) * size, stat && stat.good + stat.bad > 0 ? stat : undefined);
      }
    }
    return { bars, uptime: percent(good, good + bad) };
  }

  private build(page: StatusPageConfig, now: number): PublicStatusResponse {
    // Built field by field from the config and aggregates: nothing from the monitor row
    // (target, message, latency, id) has a path into this object.
    const groups: { name: string; monitors: PublicMonitor[] }[] = [];
    const publicNames = new Map<string, string>();
    const statuses: PublicStatus[] = [];

    for (const entry of page.monitors) {
      const row = this.monitors.get(entry.monitorId);
      if (!row) continue;
      const status = toPublicStatus(row.status);
      statuses.push(status);
      publicNames.set(row.id, entry.publicName);

      let group = groups.find((candidate) => candidate.name === entry.group);
      if (!group) {
        group = { name: entry.group, monitors: [] };
        groups.push(group);
      }
      const { bars, uptime } = this.bars(row.id, page.range, now);
      group.monitors.push({ key: this.publicKey(row.id), name: entry.publicName, status, uptime, bars });
    }

    const lookback = Math.max(RANGE_MS[page.range], MIN_INCIDENT_LOOKBACK_MS);
    const incidents = this.monitors
      .recentIncidents([...publicNames.keys()], now - lookback, MAX_PUBLIC_INCIDENTS)
      .map((incident) => ({
        monitorName: publicNames.get(incident.monitor_id) as string,
        startedAt: incident.started_at,
        resolvedAt: incident.resolved_at,
      }));

    return {
      enabled: true,
      title: page.title,
      description: page.description,
      range: page.range,
      overall: overallStatus(statuses),
      updatedAt: now,
      groups,
      incidents,
    };
  }

  /** The page at this address, or without one the first enabled page, for links to plain /status. */
  getPublic(slug?: string): PublicStatusResponse {
    const row = (
      slug === undefined
        ? this.db.prepare('SELECT * FROM status_pages WHERE enabled = 1 ORDER BY created_at, id LIMIT 1').get()
        : this.db.prepare('SELECT * FROM status_pages WHERE slug = ? COLLATE NOCASE').get(slug)
    ) as PageRow | undefined;
    if (!row || row.enabled !== 1) return { enabled: false };

    const now = this.now();
    const cached = this.cache.get(row.id);
    if (cached && cached.expiresAt > now) return cached.body;
    const body = this.build(toConfig(row), now);
    this.cache.set(row.id, { expiresAt: now + PUBLIC_CACHE_MS, body });
    return body;
  }
}
