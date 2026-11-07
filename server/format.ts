const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;

/** Collapses control characters (including newlines) and cuts to `max` characters. */
export function clean(text: string, max: number): string {
  const flat = text.replace(CONTROL_CHARS, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** "Zeitüberschreitung nach 10 s" style seconds, without a pointless ".0". */
export function formatSeconds(ms: number): string {
  const seconds = ms / 1000;
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} s`;
}

/** German outage duration: "45 Sek.", "12 Min.", "3 Std. 5 Min.", "2 Tage 4 Std." */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds} Sek.`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes} Min.`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const minutes = totalMinutes % 60;
    return minutes > 0 ? `${totalHours} Std. ${minutes} Min.` : `${totalHours} Std.`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const dayLabel = days === 1 ? '1 Tag' : `${days} Tage`;
  return hours > 0 ? `${dayLabel} ${hours} Std.` : dayLabel;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** YYYY-MM-DD in the process time zone (TZ), which defines day boundaries. */
export function dayKey(at: number, offsetDays = 0): string {
  const date = new Date(at);
  // Stepping via the calendar stays correct across daylight saving changes.
  date.setDate(date.getDate() + offsetDays);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days until `expiresAt`, rounded down; negative once it has passed. */
export function daysUntil(expiresAt: number, now: number): number {
  return Math.floor((expiresAt - now) / DAY_MS);
}

/**
 * Two decimals, rounded down: 100 appears only when nothing failed. Multiplying first
 * keeps exact values exact: in floating point 57 / 100 * 10000 is 5699.999…, which would
 * floor to 56.99.
 */
export function percent(good: number, total: number): number | null {
  if (total <= 0) return null;
  return Math.floor((good * 10000) / total) / 100;
}
