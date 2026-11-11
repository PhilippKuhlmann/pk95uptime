import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import type {
  Beat,
  HistoryPoint,
  HistoryRange,
  Incident,
  MonitorConfig,
  MonitorDetail,
  MonitorInput,
  MonitorStatus,
  MonitorSummary,
  MonitorType,
  StatusBar,
} from '../shared/api.ts';
import { transaction } from './db.ts';
import { DAY_MS, dayKey, percent } from './format.ts';
import { nextState, pauseState, resumeState, type Alert, type CheckOutcome, type RuntimeState, type StateEvent } from './state.ts';

export type MonitorRow = {
  id: string;
  name: string;
  type: MonitorType;
  config: string;
  interval_seconds: number;
  timeout_seconds: number;
  retries: number;
  retry_interval_seconds: number;
  push_token: string | null;
  status: MonitorStatus;
  status_since: number;
  consecutive_failures: number;
  last_check_at: number | null;
  last_latency_ms: number | null;
  last_message: string | null;
  last_signal_at: number | null;
  cert_expires_at: number | null;
  last_cert_alert_days: number | null;
  created_at: number;
  group_name: string;
};

export type AppliedResult = {
  row: MonitorRow;
  alerts: Alert[];
  retry: boolean;
};

const RANGE_MS: Record<HistoryRange, number> = {
  '1h': 60 * 60 * 1000,
  '24h': DAY_MS,
  '7d': 7 * DAY_MS,
  '30d': 30 * DAY_MS,
};
const MAX_HISTORY_BUCKETS = 300;
const BEAT_POINTS = 60;
/**
 * 24-hour status bars: 48 sections of 30 minutes. With the usual 60 s interval each section holds
 * about 30 checks, and a 5-minute outage is still its own section, while 24 hourly bars would hide it.
 * The sections start at multiples of 30 minutes since the epoch, so they stay put between requests
 * and fall on full and half hours in every common time zone.
 */
export const STATUS_BAR_COUNT = 48;
export const STATUS_BAR_MS = 30 * 60 * 1000;
const BEAT_STATUSES: ReadonlySet<string> = new Set(['up', 'warn', 'pending', 'down']);

export function parseConfig(row: MonitorRow): MonitorConfig {
  return JSON.parse(row.config) as MonitorConfig;
}

function runtimeOf(row: MonitorRow): RuntimeState {
  return {
    status: row.status,
    statusSince: row.status_since,
    consecutiveFailures: row.consecutive_failures,
    certExpiresAt: row.cert_expires_at,
    lastCertAlertDays: row.last_cert_alert_days,
  };
}

function certWarnDays(config: MonitorConfig): number {
  if (config.type === 'http') return config.certWarnDays;
  if (config.type === 'certificate') return config.warnDays;
  return 0;
}

function hostAndPort(host: string, port: number | string): string {
  return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

/** Where the certificate state of a monitor comes from, or null if it has no certificate. */
function certTarget(config: MonitorConfig): string | null {
  if (config.type === 'certificate') return hostAndPort(config.host.toLowerCase(), config.port);
  if (config.type !== 'http') return null;
  try {
    const url = new URL(config.url);
    return url.protocol === 'https:' ? `${url.hostname}:${url.port || '443'}` : null;
  } catch {
    return null;
  }
}

export function monitorTarget(config: MonitorConfig): string {
  switch (config.type) {
    case 'http': {
      try {
        const url = new URL(config.url);
        url.username = '';
        url.password = '';
        return url.href;
      } catch {
        return '';
      }
    }
    case 'tcp':
    case 'certificate':
      return hostAndPort(config.host, config.port);
    case 'ping':
      return config.host;
    case 'dns':
      return `${config.host} (${config.recordType})`;
    case 'push':
      return 'Push';
  }
}

/** The host a certificate belongs to, for alert texts. */
export function certHost(config: MonitorConfig, fallback: string): string {
  if (config.type === 'certificate') return config.host;
  if (config.type === 'http') {
    try {
      return new URL(config.url).hostname;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

/** NFC as well, so the same umlaut typed on another system counts as the same name. */
function groupKey(name: string): string {
  return name.normalize('NFC').toLocaleLowerCase('de');
}

export class MonitorStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  list(): MonitorRow[] {
    return this.db.prepare('SELECT * FROM monitors ORDER BY name COLLATE NOCASE, id').all() as unknown as MonitorRow[];
  }

  get(id: string): MonitorRow | null {
    return (this.db.prepare('SELECT * FROM monitors WHERE id = ?').get(id) as unknown as MonitorRow | undefined) ?? null;
  }

  getByPushToken(token: string): MonitorRow | null {
    return (this.db.prepare('SELECT * FROM monitors WHERE push_token = ?').get(token) as unknown as MonitorRow | undefined) ?? null;
  }

  create(input: MonitorInput, now: number): MonitorRow {
    const id = randomUUID();
    transaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO monitors (id, name, type, config, interval_seconds, timeout_seconds, retries,
             retry_interval_seconds, push_token, status, status_since, created_at, group_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(
          id,
          input.name,
          input.config.type,
          JSON.stringify(input.config),
          input.intervalSeconds,
          input.timeoutSeconds,
          input.retries,
          input.retryIntervalSeconds,
          input.config.type === 'push' ? randomBytes(32).toString('base64url') : null,
          now,
          now,
          this.spelling(input.group ?? '', this.otherGroups('id', id)),
        );
      this.setChannels(id, input.channelIds);
    });
    return this.get(id) as MonitorRow;
  }

  update(id: string, input: MonitorInput, now: number): MonitorRow | null {
    const existing = this.get(id);
    if (!existing) return null;

    const configJson = JSON.stringify(input.config);
    const typeChanged = input.config.type !== existing.type;
    // Certificate state belongs to the old target. Any other edit (keyword, accepted
    // codes) keeps it, or the alarms already sent would all be sent again.
    const certChanged = typeChanged || certTarget(input.config) !== certTarget(parseConfig(existing));
    const isPush = input.config.type === 'push';
    const token = isPush ? (existing.push_token ?? randomBytes(32).toString('base64url')) : null;

    transaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE monitors SET name = ?, type = ?, config = ?, interval_seconds = ?, timeout_seconds = ?,
             retries = ?, retry_interval_seconds = ?, push_token = ?, consecutive_failures = 0,
             cert_expires_at = ?, last_cert_alert_days = ?, group_name = ?
           WHERE id = ?`,
        )
        .run(
          input.name,
          input.config.type,
          configJson,
          input.intervalSeconds,
          input.timeoutSeconds,
          input.retries,
          input.retryIntervalSeconds,
          token,
          certChanged ? null : existing.cert_expires_at,
          certChanged ? null : existing.last_cert_alert_days,
          input.group === undefined ? existing.group_name : this.spelling(input.group, this.otherGroups('id', id)),
          id,
        );
      this.setChannels(id, input.channelIds);
      if (typeChanged) this.startOver(existing, now);
    });
    return this.get(id);
  }

  /**
   * After a type change nothing known about the monitor still applies, so it counts as
   * new: a push monitor gets its chance to send a first signal, instead of a false alarm
   * for a signal it never knew to send. An open incident ends silently, as with pausing.
   */
  private startOver(existing: MonitorRow, now: number): void {
    const paused = existing.status === 'paused';
    this.db
      .prepare(
        `UPDATE monitors SET status = ?, status_since = ?, last_check_at = NULL, last_latency_ms = NULL,
           last_message = NULL, last_signal_at = NULL WHERE id = ?`,
      )
      .run(paused ? 'paused' : 'pending', paused ? existing.status_since : now, existing.id);
    this.applyIncidentEvents(existing.id, [{ type: 'incident-close', at: now }]);
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM monitors WHERE id = ?').run(id).changes > 0;
  }

  // ── Groups ─────────────────────────────────────────────────────────────

  /** Groups used by any monitor but the one given: its own old name must not bind a case fix. */
  private otherGroups(column: 'id' | 'group_name', except: string): string[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT group_name FROM monitors WHERE group_name != '' AND ${column} != ? ORDER BY group_name`)
      .all(except) as { group_name: string }[];
    return rows.map((row) => row.group_name);
  }

  /** "homelab" joins an existing "HomeLab". An exact match always wins. */
  private spelling(name: string, existing: string[]): string {
    if (name === '' || existing.includes(name)) return name;
    const key = groupKey(name);
    return existing.find((group) => groupKey(group) === key) ?? name;
  }

  /**
   * Renames a group, merging it into an existing one of that name. Returns null when no monitor
   * uses `from`. Only the group changes: a running retry or an open incident is not affected.
   */
  renameGroup(from: string, to: string): { group: string; rows: MonitorRow[] } | null {
    return transaction(this.db, () => {
      const members = this.db.prepare('SELECT id FROM monitors WHERE group_name = ?').all(from) as { id: string }[];
      if (members.length === 0) return null;
      const group = this.spelling(to, this.otherGroups('group_name', from));
      if (group === from) return { group, rows: [] };
      this.db.prepare('UPDATE monitors SET group_name = ? WHERE group_name = ?').run(group, from);
      return { group, rows: members.map((member) => this.get(member.id) as MonitorRow) };
    });
  }

  channelIds(id: string): string[] {
    const rows = this.db.prepare('SELECT channel_id FROM monitor_channels WHERE monitor_id = ?').all(id) as { channel_id: string }[];
    return rows.map((row) => row.channel_id);
  }

  private setChannels(id: string, channelIds: string[]): void {
    this.db.prepare('DELETE FROM monitor_channels WHERE monitor_id = ?').run(id);
    const insert = this.db.prepare('INSERT OR IGNORE INTO monitor_channels (monitor_id, channel_id) VALUES (?, ?)');
    for (const channelId of channelIds) insert.run(id, channelId);
  }

  private writeRuntime(id: string, state: RuntimeState): void {
    this.db
      .prepare(
        `UPDATE monitors SET status = ?, status_since = ?, consecutive_failures = ?,
           cert_expires_at = ?, last_cert_alert_days = ? WHERE id = ?`,
      )
      .run(state.status, state.statusSince, state.consecutiveFailures, state.certExpiresAt, state.lastCertAlertDays, id);
  }

  private applyIncidentEvents(id: string, events: StateEvent[]): void {
    for (const event of events) {
      if (event.type === 'incident-open') {
        this.db
          .prepare('INSERT INTO incidents (id, monitor_id, started_at, resolved_at, cause) VALUES (?, ?, ?, NULL, ?)')
          .run(randomUUID(), id, event.at, event.cause);
      } else if (event.type === 'incident-close') {
        this.db.prepare('UPDATE incidents SET resolved_at = ? WHERE monitor_id = ? AND resolved_at IS NULL').run(event.at, id);
      }
    }
  }

  /**
   * Runs the state machine for one check result and persists the outcome atomically.
   * Returns null when the monitor is gone or paused, so a late result changes nothing.
   */
  applyResult(id: string, result: CheckOutcome, options: { signal?: boolean; ignoreRetries?: boolean } = {}): AppliedResult | null {
    const applied = transaction(this.db, (): { alerts: Alert[]; retry: boolean } | null => {
      const row = this.get(id);
      if (!row || row.status === 'paused') return null;

      const config = parseConfig(row);
      const transition = nextState(
        {
          ...runtimeOf(row),
          retries: options.ignoreRetries ? 0 : row.retries,
          certWarnDays: certWarnDays(config),
        },
        result,
      );

      this.writeRuntime(id, transition.state);
      this.db
        .prepare(
          `UPDATE monitors SET last_check_at = ?, last_latency_ms = ?, last_message = ?,
             last_signal_at = CASE WHEN ? THEN ? ELSE last_signal_at END
           WHERE id = ?`,
        )
        .run(result.at, result.latencyMs, result.message, options.signal ? 1 : 0, result.at, id);

      this.db
        .prepare('INSERT INTO heartbeats (monitor_id, at, status, latency_ms, message) VALUES (?, ?, ?, ?, ?)')
        .run(id, result.at, transition.heartbeat, result.latencyMs, transition.heartbeat === 'up' ? null : result.message);

      // Attempts inside the retry budget do not count towards uptime.
      if (transition.heartbeat !== 'pending') {
        const isUp = transition.heartbeat !== 'down';
        const latency = isUp ? result.latencyMs : null;
        this.db
          .prepare(
            `INSERT INTO daily_stats (monitor_id, day, up_checks, down_checks, latency_sum, latency_count)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (monitor_id, day) DO UPDATE SET
               up_checks = up_checks + excluded.up_checks,
               down_checks = down_checks + excluded.down_checks,
               latency_sum = latency_sum + excluded.latency_sum,
               latency_count = latency_count + excluded.latency_count`,
          )
          .run(id, dayKey(result.at), isUp ? 1 : 0, isUp ? 0 : 1, latency ?? 0, latency === null ? 0 : 1);
      }

      this.applyIncidentEvents(id, transition.events);

      const alerts: Alert[] = [];
      for (const event of transition.events) {
        if (event.type === 'alert') alerts.push(event.alert);
      }
      return { alerts, retry: transition.retry };
    });

    if (!applied) return null;
    return { row: this.get(id) as MonitorRow, ...applied };
  }

  pause(id: string, at: number): MonitorRow | null {
    return transaction(this.db, () => {
      const row = this.get(id);
      if (!row) return null;
      if (row.status === 'paused') return row;
      const { state, events } = pauseState(runtimeOf(row), at);
      this.writeRuntime(id, state);
      this.applyIncidentEvents(id, events);
      return this.get(id);
    });
  }

  resume(id: string, at: number): MonitorRow | null {
    return transaction(this.db, () => {
      const row = this.get(id);
      if (!row) return null;
      if (row.status !== 'paused') return row;
      this.writeRuntime(id, resumeState(runtimeOf(row), at));
      return this.get(id);
    });
  }

  // ── Read models ────────────────────────────────────────────────────────

  private uptimeSince(id: string, since: number): number | null {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(status IN ('up', 'warn')), 0) AS good, COALESCE(SUM(status = 'down'), 0) AS bad
         FROM heartbeats WHERE monitor_id = ? AND at > ?`,
      )
      .get(id, since) as { good: number; bad: number };
    return percent(row.good, row.good + row.bad);
  }

  /** Uptime over the last `days` calendar days, today included, from the daily totals. */
  uptimeDays(id: string, days: number, now: number): number | null {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(up_checks), 0) AS good, COALESCE(SUM(down_checks), 0) AS bad
         FROM daily_stats WHERE monitor_id = ? AND day >= ?`,
      )
      .get(id, dayKey(now, -(days - 1))) as { good: number; bad: number };
    return percent(row.good, row.good + row.bad);
  }

  private beats(id: string): Beat[] {
    const rows = this.db
      .prepare('SELECT at, status, latency_ms, message FROM heartbeats WHERE monitor_id = ? ORDER BY at DESC, id DESC LIMIT ?')
      .all(id, BEAT_POINTS) as { at: number; status: string; latency_ms: number | null; message: string | null }[];
    return rows.reverse().map((row) => {
      const status = BEAT_STATUSES.has(row.status) ? (row.status as Beat['status']) : 'down';
      return { at: row.at, status, latencyMs: row.latency_ms, message: status === 'up' ? null : row.message };
    });
  }

  summary(row: MonitorRow, now: number): MonitorSummary {
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      target: monitorTarget(parseConfig(row)),
      group: row.group_name,
      status: row.status,
      statusSince: row.status_since,
      retrying: row.status === 'down' ? 0 : row.consecutive_failures,
      lastCheckAt: row.last_check_at,
      lastLatencyMs: row.last_latency_ms,
      lastMessage: row.last_message,
      certExpiresAt: row.cert_expires_at,
      uptime24h: this.uptimeSince(row.id, now - DAY_MS),
      beats: this.beats(row.id),
    };
  }

  detail(row: MonitorRow, now: number, baseUrl: string): MonitorDetail {
    const avg = this.db
      .prepare(
        `SELECT AVG(latency_ms) AS value FROM heartbeats
         WHERE monitor_id = ? AND at > ? AND status IN ('up', 'warn')`,
      )
      .get(row.id, now - DAY_MS) as { value: number | null };
    return {
      ...this.summary(row, now),
      intervalSeconds: row.interval_seconds,
      timeoutSeconds: row.timeout_seconds,
      retries: row.retries,
      retryIntervalSeconds: row.retry_interval_seconds,
      config: parseConfig(row),
      channelIds: this.channelIds(row.id),
      pushUrl: row.push_token ? `${baseUrl}/api/push/${row.push_token}` : null,
      uptime7d: this.uptimeDays(row.id, 7, now),
      uptime30d: this.uptimeDays(row.id, 30, now),
      uptime90d: this.uptimeDays(row.id, 90, now),
      avgLatency24hMs: avg.value === null ? null : Math.round(avg.value),
      createdAt: row.created_at,
    };
  }

  history(id: string, range: HistoryRange, now: number): HistoryPoint[] {
    const span = RANGE_MS[range];
    const width = Math.ceil(span / MAX_HISTORY_BUCKETS);
    const from = now - span;
    const rows = this.db
      .prepare(
        `SELECT CAST((at - :from - 1) / :width AS INTEGER) AS bucket,
           AVG(CASE WHEN status IN ('up', 'warn') THEN latency_ms END) AS avg_ms,
           MIN(CASE WHEN status IN ('up', 'warn') THEN latency_ms END) AS min_ms,
           MAX(CASE WHEN status IN ('up', 'warn') THEN latency_ms END) AS max_ms,
           SUM(status IN ('up', 'warn')) AS up,
           SUM(status = 'warn') AS warn,
           SUM(status = 'down') AS down
         FROM heartbeats
         WHERE monitor_id = :id AND at > :from AND at <= :now AND status != 'pending'
         GROUP BY bucket ORDER BY bucket`,
      )
      .all({ id, from, width, now }) as {
      bucket: number;
      avg_ms: number | null;
      min_ms: number | null;
      max_ms: number | null;
      up: number;
      warn: number;
      down: number;
    }[];
    return rows.map((row) => ({
      at: from + row.bucket * width,
      avgMs: row.avg_ms === null ? null : Math.round(row.avg_ms),
      minMs: row.min_ms,
      maxMs: row.max_ms,
      up: row.up,
      warn: row.warn,
      down: row.down,
    }));
  }

  /**
   * The 24-hour status bars of every monitor, in one query. Monitors without checks in the
   * window are missing from the map; `emptyStatusBars` gives them the all-zero sections.
   */
  statusBars(now: number): Map<string, StatusBar[]> {
    const first = statusBarStart(now);
    const end = first + STATUS_BAR_COUNT * STATUS_BAR_MS;
    // CROSS JOIN keeps monitors as the outer loop, so SQLite searches idx_heartbeats_monitor_at by
    // monitor and time range instead of scanning every heartbeat of the retention period.
    const rows = this.db
      .prepare(
        `SELECT h.monitor_id AS monitor_id, CAST((h.at - :first) / :width AS INTEGER) AS bucket,
           SUM(h.status = 'up') AS up, SUM(h.status = 'warn') AS warn, SUM(h.status = 'down') AS down
         FROM monitors m CROSS JOIN heartbeats h ON h.monitor_id = m.id AND h.at >= :first AND h.at < :end
         WHERE h.status IN ('up', 'warn', 'down')
         GROUP BY h.monitor_id, bucket`,
      )
      .all({ first, end, width: STATUS_BAR_MS }) as { monitor_id: string; bucket: number; up: number; warn: number; down: number }[];
    const bars = new Map<string, StatusBar[]>();
    for (const row of rows) {
      let list = bars.get(row.monitor_id);
      if (!list) bars.set(row.monitor_id, (list = emptyStatusBars(now)));
      const bar = list[row.bucket];
      if (!bar) continue;
      bar.up = row.up;
      bar.warn = row.warn;
      bar.down = row.down;
    }
    return bars;
  }

  incidents(id: string, limit: number): Incident[] {
    const rows = this.db
      .prepare(
        `SELECT id, monitor_id, started_at, resolved_at, cause FROM incidents
         WHERE monitor_id = ? ORDER BY started_at DESC, id LIMIT ?`,
      )
      .all(id, limit) as { id: string; monitor_id: string; started_at: number; resolved_at: number | null; cause: string }[];
    return rows.map((row) => ({
      id: row.id,
      monitorId: row.monitor_id,
      startedAt: row.started_at,
      resolvedAt: row.resolved_at,
      cause: row.cause,
    }));
  }

  dailyStats(id: string, fromDay: string): Map<string, { good: number; bad: number }> {
    const rows = this.db
      .prepare('SELECT day, up_checks, down_checks FROM daily_stats WHERE monitor_id = ? AND day >= ?')
      .all(id, fromDay) as { day: string; up_checks: number; down_checks: number }[];
    return new Map(rows.map((row) => [row.day, { good: row.up_checks, bad: row.down_checks }]));
  }

  /**
   * Checks counted per span of `size` ms from `start`, keyed by the span's index. Attempts inside
   * the retry budget count for neither side, as in the daily totals.
   */
  spanStats(id: string, start: number, size: number, count: number): Map<number, { good: number; bad: number }> {
    const rows = this.db
      .prepare(
        `SELECT CAST((at - ?) / ? AS INTEGER) AS span, SUM(status IN ('up', 'warn')) AS good, SUM(status = 'down') AS bad
         FROM heartbeats WHERE monitor_id = ? AND at >= ? AND at < ? GROUP BY span`,
      )
      .all(start, size, id, start, start + size * count) as { span: number; good: number; bad: number }[];
    return new Map(rows.map((row) => [row.span, { good: row.good, bad: row.bad }]));
  }

  /** Newest incidents across several monitors, for the public page. */
  recentIncidents(ids: string[], since: number, limit: number): { monitor_id: string; started_at: number; resolved_at: number | null }[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(', ');
    return this.db
      .prepare(
        `SELECT monitor_id, started_at, resolved_at FROM incidents
         WHERE monitor_id IN (${placeholders}) AND started_at >= ?
         ORDER BY started_at DESC LIMIT ?`,
      )
      .all(...ids, since, limit) as { monitor_id: string; started_at: number; resolved_at: number | null }[];
  }
}

/** Start of the oldest of the 48 sections whose last one contains `now`. */
function statusBarStart(now: number): number {
  return (Math.floor(now / STATUS_BAR_MS) - (STATUS_BAR_COUNT - 1)) * STATUS_BAR_MS;
}

/** The 48 sections up to `now` with all counts 0. */
export function emptyStatusBars(now: number): StatusBar[] {
  const first = statusBarStart(now);
  return Array.from({ length: STATUS_BAR_COUNT }, (_, index) => {
    const at = first + index * STATUS_BAR_MS;
    return { at, end: at + STATUS_BAR_MS, up: 0, warn: 0, down: 0 };
  });
}
