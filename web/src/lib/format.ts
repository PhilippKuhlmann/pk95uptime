const NBSP = ' ';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const dateTime = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
const dateOnly = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'short', year: 'numeric' });
const number = new Intl.NumberFormat('de-DE');
const twoDecimals = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatDate(at: number): string {
  return dateOnly.format(at);
}

const clock = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });

export function formatClock(at: number): string {
  return clock.format(at);
}

const shortDateTime = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/** "07.11., 13:04": for a narrow table column. */
export function formatShortDateTime(at: number): string {
  return shortDateTime.format(at);
}

export function formatAbsolute(at: number): string {
  return `${dateTime.format(at)} Uhr`;
}

/** "gerade eben", "vor 5 Min.", "vor 2 Std.", "vor 3 Tagen", "in 2 Tagen". */
export function formatRelative(at: number, now: number): string {
  const delta = now - at;
  const distance = Math.abs(delta);
  if (distance < 45 * SECOND) return 'gerade eben';
  const prefix = delta >= 0 ? 'vor' : 'in';
  if (distance < HOUR) return `${prefix} ${Math.max(1, Math.round(distance / MINUTE))}${NBSP}Min.`;
  if (distance < DAY) return `${prefix} ${Math.round(distance / HOUR)}${NBSP}Std.`;
  const days = Math.round(distance / DAY);
  return `${prefix} ${days}${NBSP}${days === 1 ? 'Tag' : 'Tagen'}`;
}

/** Dative span that fits after "seit": "45 Sek.", "12 Min.", "3 Tagen". */
export function formatSpanDative(ms: number): string {
  const distance = Math.max(0, ms);
  if (distance < MINUTE) return `${Math.max(1, Math.round(distance / SECOND))}${NBSP}Sek.`;
  if (distance < HOUR) return `${Math.round(distance / MINUTE)}${NBSP}Min.`;
  if (distance < DAY) return `${Math.round(distance / HOUR)}${NBSP}Std.`;
  const days = Math.round(distance / DAY);
  return `${days}${NBSP}${days === 1 ? 'Tag' : 'Tagen'}`;
}

/** Outage length: "45 Sek.", "12 Min.", "3 Std. 5 Min.", "2 Tage 4 Std." */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / SECOND));
  if (totalSeconds < 60) return `${totalSeconds}${NBSP}Sek.`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}${NBSP}Min.`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const minutes = totalMinutes % 60;
    return minutes > 0 ? `${totalHours}${NBSP}Std. ${minutes}${NBSP}Min.` : `${totalHours}${NBSP}Std.`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const dayLabel = days === 1 ? `1${NBSP}Tag` : `${days}${NBSP}Tage`;
  return hours > 0 ? `${dayLabel} ${hours}${NBSP}Std.` : dayLabel;
}

/** "100 %" when exact, otherwise two decimals: "99,98 %". Never rounds up to 100. */
export function formatPercent(value: number | null): string {
  if (value === null) return '–';
  if (value >= 100) return `100${NBSP}%`;
  // The server already rounds down to two decimals, and flooring again here would lose a hundredth
  // to floating point (81.85 * 100 is 8184.99…). The cap only keeps formatting from reaching 100.
  return `${twoDecimals.format(Math.min(value, 99.99))}${NBSP}%`;
}

export function formatLatency(ms: number | null): string {
  if (ms === null) return '–';
  if (ms >= 10_000) return `${number.format(Math.round(ms / 1000))}${NBSP}s`;
  if (ms >= 1000) return `${twoDecimals.format(ms / 1000)}${NBSP}s`;
  return `${number.format(Math.round(ms))}${NBSP}ms`;
}

export function formatNumber(value: number): string {
  return number.format(value);
}

/** "20 Sek.", "5 Min.", "1 Std.", "90 Sek." */
export function formatInterval(seconds: number): string {
  if (seconds < 60 || seconds % 60 !== 0) return `${number.format(seconds)}${NBSP}Sek.`;
  if (seconds < 3600 || seconds % 3600 !== 0) return `${number.format(seconds / 60)}${NBSP}Min.`;
  return `${number.format(seconds / 3600)}${NBSP}Std.`;
}

/** "3. Nov. 2026" for a YYYY-MM-DD key, read as a local calendar date. */
export function formatDayKey(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  return dateOnly.format(new Date(year ?? 1970, (month ?? 1) - 1, date ?? 1));
}

const dayMonth = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'short' });
const hourOf = (at: number): string => String(new Date(at).getHours()).padStart(2, '0');

/**
 * Label of a status bar: "3. Nov. 2026" for a whole day, "8. Nov., 14–15 Uhr" for hours. A day
 * is read at its middle, so a viewer a few time zones away still sees the server's date.
 */
export function formatSpan(start: number, end: number): string {
  if (end - start >= 20 * HOUR) return dateOnly.format(start + (end - start) / 2);
  const to = hourOf(end) === '00' ? '24' : hourOf(end);
  return `${dayMonth.format(start)}, ${hourOf(start)}–${to}${NBSP}Uhr`;
}

export function daysUntil(at: number, now: number): number {
  return Math.floor((at - now) / DAY);
}

export { DAY, HOUR, MINUTE };
