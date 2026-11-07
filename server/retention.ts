import type { DatabaseSync } from 'node:sqlite';
import { DAY_MS, dayKey } from './format.ts';
import { log } from './log.ts';

const DAILY_STATS_DAYS = 400;
const RESOLVED_INCIDENT_DAYS = 400;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Deletes old raw data. Daily totals live far longer, for the 90-day uptime figures, and
 * resolved incidents just as long. An incident still open stays, however old it is.
 */
export function pruneOldData(db: DatabaseSync, retentionDays: number, now: number): void {
  const monitors = db.prepare('SELECT id FROM monitors').all() as { id: string }[];
  // Per monitor, because that is what the (monitor_id, at) index can serve.
  const deleteHeartbeats = db.prepare('DELETE FROM heartbeats WHERE monitor_id = ? AND at < ?');
  const cutoff = now - retentionDays * DAY_MS;
  for (const { id } of monitors) deleteHeartbeats.run(id, cutoff);

  db.prepare('DELETE FROM daily_stats WHERE day < ?').run(dayKey(now, -DAILY_STATS_DAYS));
  db.prepare('DELETE FROM incidents WHERE resolved_at IS NOT NULL AND resolved_at < ?').run(now - RESOLVED_INCIDENT_DAYS * DAY_MS);
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
}

export function startRetention(db: DatabaseSync, retentionDays: number, now: () => number = Date.now): () => void {
  const run = (): void => {
    try {
      pruneOldData(db, retentionDays, now());
    } catch (err) {
      log.error('Bereinigung alter Daten fehlgeschlagen', err);
    }
  };
  run();
  const timer = setInterval(run, PRUNE_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
