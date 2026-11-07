import { createHmac, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  MonitorStatus,
  PublicDay,
  PublicMonitor,
  PublicStatus,
  PublicStatusResponse,
  StatusPageConfig,
} from '../shared/api.ts';
import { DAY_MS, dayKey, percent } from './format.ts';
import type { MonitorStore } from './monitors.ts';

const CONFIG_KEY = 'status_page';
const KEY_SECRET_KEY = 'status_page_key_secret';
export const PUBLIC_CACHE_MS = 30_000;
const PUBLIC_DAYS = 90;
const INCIDENT_LOOKBACK_MS = 30 * DAY_MS;
const MAX_PUBLIC_INCIDENTS = 20;

const DEFAULT_CONFIG: StatusPageConfig = { enabled: false, title: 'Status', description: '', monitors: [] };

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

export class StatusPageService {
  private readonly db: DatabaseSync;
  private readonly monitors: MonitorStore;
  private readonly now: () => number;
  private cache: { expiresAt: number; body: PublicStatusResponse } | null = null;

  constructor(db: DatabaseSync, monitors: MonitorStore, now: () => number = Date.now) {
    this.db = db;
    this.monitors = monitors;
    this.now = now;
  }

  private getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  private setSetting(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  getConfig(): StatusPageConfig {
    const raw = this.getSetting(CONFIG_KEY);
    return raw ? (JSON.parse(raw) as StatusPageConfig) : { ...DEFAULT_CONFIG };
  }

  setConfig(config: StatusPageConfig): void {
    this.setSetting(CONFIG_KEY, JSON.stringify(config));
    this.invalidate();
  }

  /** Removes a deleted monitor from the page, so it does not linger as a dead entry. */
  removeMonitor(monitorId: string): void {
    const config = this.getConfig();
    if (config.monitors.some((entry) => entry.monitorId === monitorId)) {
      this.setConfig({ ...config, monitors: config.monitors.filter((entry) => entry.monitorId !== monitorId) });
    } else {
      this.invalidate();
    }
  }

  invalidate(): void {
    this.cache = null;
  }

  /** Stable, opaque key per entry. Without the secret it cannot be tied to a monitor id. */
  private publicKey(monitorId: string): string {
    let secret = this.getSetting(KEY_SECRET_KEY);
    if (!secret) {
      secret = randomBytes(32).toString('base64url');
      this.setSetting(KEY_SECRET_KEY, secret);
    }
    return createHmac('sha256', secret).update(monitorId).digest('base64url').slice(0, 16);
  }

  private days(monitorId: string, now: number): { days: PublicDay[]; uptime90d: number | null } {
    const stats = this.monitors.dailyStats(monitorId, dayKey(now, -(PUBLIC_DAYS - 1)));
    const days: PublicDay[] = [];
    let good = 0;
    let bad = 0;
    for (let offset = PUBLIC_DAYS - 1; offset >= 0; offset--) {
      const day = dayKey(now, -offset);
      const stat = stats.get(day);
      if (stat) {
        good += stat.good;
        bad += stat.bad;
      }
      days.push({ day, uptime: stat ? percent(stat.good, stat.good + stat.bad) : null });
    }
    return { days, uptime90d: percent(good, good + bad) };
  }

  private build(now: number): PublicStatusResponse {
    const config = this.getConfig();
    if (!config.enabled) return { enabled: false };

    // Built field by field from the config and aggregates: nothing from the monitor row
    // (target, message, latency, id) has a path into this object.
    const groups: { name: string; monitors: PublicMonitor[] }[] = [];
    const publicNames = new Map<string, string>();
    const statuses: PublicStatus[] = [];

    for (const entry of config.monitors) {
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
      const { days, uptime90d } = this.days(row.id, now);
      group.monitors.push({
        key: this.publicKey(row.id),
        name: entry.publicName,
        status,
        uptime90d,
        days,
      });
    }

    const incidents = this.monitors
      .recentIncidents([...publicNames.keys()], now - INCIDENT_LOOKBACK_MS, MAX_PUBLIC_INCIDENTS)
      .map((incident) => ({
        monitorName: publicNames.get(incident.monitor_id) as string,
        startedAt: incident.started_at,
        resolvedAt: incident.resolved_at,
      }));

    return {
      enabled: true,
      title: config.title,
      description: config.description,
      overall: overallStatus(statuses),
      updatedAt: now,
      groups,
      incidents,
    };
  }

  getPublic(): PublicStatusResponse {
    const now = this.now();
    if (this.cache && this.cache.expiresAt > now) return this.cache.body;
    const body = this.build(now);
    this.cache = { expiresAt: now + PUBLIC_CACHE_MS, body };
    return body;
  }
}
