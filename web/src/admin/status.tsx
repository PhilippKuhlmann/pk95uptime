// Status and type names of PK95 Core's Uptime module (app/Modules/Uptime, monitors.blade.php), so
// the own interface says the same as Core.

import type { MonitorStatus, MonitorType, StatusBar } from '../../../shared/api.ts';
import { Badge, type BADGE_TONES } from '../kit/kit.tsx';
import { formatClock } from '../lib/format.ts';

export const STATUS: Record<MonitorStatus, { label: string; tone: keyof typeof BADGE_TONES; dot: string }> = {
  up: { label: 'Online', tone: 'green', dot: 'bg-green-500' },
  warn: { label: 'Warnung', tone: 'amber', dot: 'bg-amber-500' },
  down: { label: 'Offline', tone: 'rose', dot: 'bg-rose-500' },
  pending: { label: 'Ausstehend', tone: 'gray', dot: 'bg-gray-400' },
  paused: { label: 'Pausiert', tone: 'muted', dot: 'bg-gray-300' },
};

export const TYPE_LABELS: Record<MonitorType, string> = {
  http: 'HTTP(S)',
  tcp: 'TCP-Port',
  ping: 'Ping',
  dns: 'DNS',
  certificate: 'Zertifikat',
  push: 'Push',
};

/** The status label of a monitor, as in Core's list. */
export function StatusBadge({ status, className }: { status: MonitorStatus; className?: string }) {
  const { label, tone } = STATUS[status];
  return (
    <Badge tone={tone} className={className}>
      {label}
    </Badge>
  );
}

/** Tones of the bars, the same as the status dots (Core: Bars::TONES). */
export const BAR_TONES = {
  down: 'bg-rose-500',
  warn: 'bg-amber-500',
  up: 'bg-green-500',
  none: 'bg-gray-200 dark:bg-gray-600',
} as const;

/** down beats warn beats up; nothing counted = no data (Core: Bars::tone). */
export function barTone(bar: StatusBar): keyof typeof BAR_TONES {
  if (bar.down > 0) return 'down';
  if (bar.warn > 0) return 'warn';
  if (bar.up > 0) return 'up';
  return 'none';
}

function dayAndClock(at: number): string {
  const date = new Date(at);
  return `${String(date.getDate()).padStart(2, '0')}.${String(date.getMonth() + 1).padStart(2, '0')}. ${formatClock(at)}`;
}

/** "11.11. 14:00 bis 14:30" ("bis jetzt" for the running section) and what was counted (Core: Bars::title). */
export function barTitle(bar: StatusBar, now: number): string {
  const span = `${dayAndClock(bar.at)} bis ${bar.end > now ? 'jetzt' : formatClock(bar.end)}`;
  if (bar.up + bar.warn + bar.down === 0) return `${span}\nKeine Daten oder pausiert`;
  const parts = [bar.up ? `${bar.up} OK` : null, bar.warn ? `${bar.warn} mit Warnung` : null, bar.down ? `${bar.down} fehlgeschlagen` : null].filter(Boolean);
  return `${span}\n${parts.join(', ')}`;
}

/** For screen readers: "24 h: 99,3 % verfügbar, 1 Ausfall" (Core: Bars::label). */
export function barsLabel(bars: StatusBar[]): string {
  let ok = 0;
  let all = 0;
  let outages = 0;
  let inOutage = false;
  for (const bar of bars) {
    ok += bar.up + bar.warn;
    all += bar.up + bar.warn + bar.down;
    if (bar.down > 0 && !inOutage) outages += 1;
    inOutage = bar.down > 0;
  }
  if (all === 0) return '24 h: keine Daten';
  const pct = (ok / all) * 100;
  const pctText = pct >= 99.95 || pct === 0 ? `${Math.round(pct)} %` : `${pct.toFixed(1).replace('.', ',')} %`;
  const outageText = outages === 0 ? 'keine Ausfälle' : outages === 1 ? '1 Ausfall' : `${outages} Ausfälle`;
  return `24 h: ${pctText} verfügbar, ${outageText}`;
}
