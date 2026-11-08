import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { MonitorStatus, PublicBar, PublicMonitor, PublicStatus, PublicStatusResponse, StatusPageRange } from '../../../shared/api.ts';
import { formatAbsolute, formatDuration, formatPercent, formatSpan, formatSpanDative } from '../lib/format.ts';
import { errorMessage, request } from '../lib/http.ts';
import { useNow } from '../lib/hooks.ts';
import { RelTime } from '../ui/RelTime.tsx';
import { StatusSymbol, statusTone } from '../ui/StatusSymbol.tsx';
import './public.css';

const REFRESH_MS = 60_000;

/** "in den letzten …" */
const RANGE_DATIVE: Record<StatusPageRange, string> = { '24h': '24 Stunden', '7d': '7 Tagen', '30d': '30 Tagen', '90d': '90 Tagen' };

/** The address of this page: /status/homelab, or plain /status for the first public page. */
function slugFromPath(pathname: string): string | null {
  return /^\/status\/([^/]+)\/?$/.exec(pathname)?.[1] ?? null;
}
const MAX_INCIDENTS = 8;

const OVERALL_TEXT: Record<PublicStatus, string> = {
  operational: 'Alle Dienste in Betrieb',
  degraded: 'Einige Dienste eingeschränkt',
  outage: 'Es gibt einen Ausfall',
  paused: 'Überwachung pausiert',
  unknown: 'Zustand wird ermittelt',
};

const SERVICE_TEXT: Record<PublicStatus, string> = {
  operational: 'In Betrieb',
  degraded: 'Eingeschränkt',
  outage: 'Ausfall',
  paused: 'Pausiert',
  unknown: 'Unbekannt',
};

function asMonitorStatus(status: PublicStatus): MonitorStatus {
  switch (status) {
    case 'operational':
      return 'up';
    case 'degraded':
      return 'warn';
    case 'outage':
      return 'down';
    case 'paused':
      return 'paused';
    case 'unknown':
      return 'pending';
  }
}

type DayGrade = 'none' | 'good' | 'partial' | 'bad';

function gradeDay(uptime: number | null): DayGrade {
  if (uptime === null) return 'none';
  if (uptime >= 99.9) return 'good';
  if (uptime >= 95) return 'partial';
  return 'bad';
}

const GRADE_TEXT: Record<DayGrade, string> = {
  none: 'Keine Messwerte',
  good: 'In Betrieb',
  partial: 'Teilweise gestört',
  bad: 'Ausfall',
};

function Bars({ service, range }: { service: PublicMonitor; range: StatusPageRange }) {
  const [active, setActive] = useState<number | null>(null);
  const [focusIndex, setFocusIndex] = useState(service.bars.length - 1);
  const trackRef = useRef<HTMLDivElement>(null);
  const tooltipId = useId();
  const days = service.bars;

  const indexFromPointer = (clientX: number): number => {
    const track = trackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    const ratio = (clientX - rect.left) / rect.width;
    return Math.min(days.length - 1, Math.max(0, Math.floor(ratio * days.length)));
  };

  const onPointer = (event: PointerEvent<HTMLDivElement>) => {
    setActive(indexFromPointer(event.clientX));
  };

  const moveFocus = (next: number) => {
    const clamped = Math.min(days.length - 1, Math.max(0, next));
    setFocusIndex(clamped);
    setActive(clamped);
    trackRef.current?.querySelectorAll('button')[clamped]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const moves: Record<string, number> = {
      ArrowLeft: focusIndex - 1,
      ArrowRight: focusIndex + 1,
      Home: 0,
      End: days.length - 1,
    };
    const next = moves[event.key];
    if (next !== undefined) {
      event.preventDefault();
      moveFocus(next);
    } else if (event.key === 'Escape') {
      setActive(null);
    }
  };

  // A tap keeps the tooltip open, and iOS does not move focus on a tap, so nothing would close it.
  const hasActive = active !== null;
  useEffect(() => {
    if (!hasActive) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (!trackRef.current?.contains(event.target as Node)) setActive(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [hasActive]);

  const activeDay: PublicBar | null = active === null ? null : (days[active] ?? null);
  const tooltipLeft = active === null ? 50 : ((active + 0.5) / days.length) * 100;

  return (
    <div className="days">
      <div
        ref={trackRef}
        className="days-track"
        role="group"
        aria-label={`Verfügbarkeit von ${service.name} in den letzten ${RANGE_DATIVE[range]}`}
        onPointerDown={onPointer}
        onPointerMove={onPointer}
        onPointerLeave={(event) => {
          // Touch keeps the tooltip after lifting the finger, so a tap can actually be read.
          if (event.pointerType === 'mouse') setActive(null);
        }}
        onPointerCancel={() => setActive(null)}
        onKeyDown={onKeyDown}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setActive(null);
        }}
      >
        {days.map((day, index) => {
          const grade = gradeDay(day.uptime);
          return (
            <button
              key={day.start}
              type="button"
              className={`day day-${grade}${active === index ? ' is-active' : ''}`}
              tabIndex={index === focusIndex ? 0 : -1}
              aria-label={`${formatSpan(day.start, day.end)}: ${GRADE_TEXT[grade]}${day.uptime === null ? '' : `, ${formatPercent(day.uptime)} Uptime`}`}
              aria-describedby={active === index ? tooltipId : undefined}
              onFocus={() => {
                setFocusIndex(index);
                setActive(index);
              }}
            />
          );
        })}
      </div>
      {activeDay && (
        <div
          id={tooltipId}
          className="day-tooltip"
          role="tooltip"
          data-edge={tooltipLeft < 18 ? 'start' : tooltipLeft > 82 ? 'end' : undefined}
          style={{ left: `${tooltipLeft}%` }}
        >
          <strong className="tabular">{activeDay.uptime === null ? 'Keine Messwerte' : formatPercent(activeDay.uptime)}</strong>
          <span>{formatSpan(activeDay.start, activeDay.end)}</span>
        </div>
      )}
    </div>
  );
}

function Service({ service, range }: { service: PublicMonitor; range: StatusPageRange }) {
  const status = asMonitorStatus(service.status);
  return (
    <li className="service">
      <div className="service-head">
        <h3>{service.name}</h3>
        <span className={`service-status ${statusTone(status)}`}>
          <StatusSymbol status={status} size={16} />
          {SERVICE_TEXT[service.status]}
        </span>
      </div>
      <Bars service={service} range={range} />
      <div className="service-foot">
        <span>Vor {RANGE_DATIVE[range]}</span>
        <span className="tabular">{service.uptime === null ? 'Noch keine Daten' : `${formatPercent(service.uptime)} Uptime`}</span>
        <span>{range === '24h' || range === '7d' ? 'Jetzt' : 'Heute'}</span>
      </div>
    </li>
  );
}

function Legend() {
  const items: { grade: DayGrade; label: string }[] = [
    { grade: 'good', label: 'In Betrieb' },
    { grade: 'partial', label: 'Teilweise gestört' },
    { grade: 'bad', label: 'Ausfall' },
    { grade: 'none', label: 'Keine Messwerte' },
  ];
  return (
    <ul className="legend" aria-label="Legende der Balken">
      {items.map((item) => (
        <li key={item.grade}>
          <span className={`legend-key day-${item.grade}`} aria-hidden="true" />
          {item.label}
        </li>
      ))}
    </ul>
  );
}

function Skeleton() {
  return (
    <div className="public-page" aria-busy="true">
      <span className="sr-only">Status wird geladen</span>
      <header className="hero">
        <span className="skeleton" style={{ width: '3.5rem', height: '3.5rem', borderRadius: '50%' }} />
        <span className="skeleton" style={{ width: '16rem', maxWidth: '80%', height: '2.25rem' }} />
        <span className="skeleton" style={{ width: '10rem', height: '1rem' }} />
      </header>
      <div className="public-card">
        {[0, 1, 2].map((key) => (
          <div className="service" key={key}>
            <span className="skeleton" style={{ width: '40%', height: '1.25rem' }} />
            <span className="skeleton" style={{ width: '100%', height: '2.25rem', marginTop: '0.75rem' }} />
          </div>
        ))}
      </div>
    </div>
  );
}

function Message({ title, text, action }: { title: string; text: string; action?: { label: string; run: () => void } }) {
  return (
    <div className="public-page public-page-center">
      <div className="placeholder">
        <h1 className="public-message-title">{title}</h1>
        <p>{text}</p>
        {action && (
          <button type="button" className="btn btn-tinted" onClick={action.run}>
            {action.label}
          </button>
        )}
      </div>
    </div>
  );
}

export default function PublicStatusPage() {
  const [data, setData] = useState<PublicStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = useNow();

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const slug = slugFromPath(window.location.pathname);
      const next = await request<PublicStatusResponse>('GET', slug ? `/api/public/status/${slug}` : '/api/public/status', { signal });
      setData(next);
      setError(null);
    } catch (cause) {
      if (signal?.aborted) return;
      setError(errorMessage(cause));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [load]);

  useEffect(() => {
    document.title = data?.enabled ? data.title : 'Status';
  }, [data]);

  if (!data && error) {
    return (
      <Message
        title="Status nicht erreichbar"
        text={`${error}. Bitte versuche es gleich noch einmal.`}
        action={{ label: 'Erneut versuchen', run: () => void load() }}
      />
    );
  }
  if (!data) return <Skeleton />;
  if (!data.enabled) {
    return <Message title="Keine öffentliche Statusseite" text="Unter dieser Adresse ist gerade keine Statusseite freigegeben." />;
  }

  const overall = asMonitorStatus(data.overall);
  const hasServices = data.groups.some((group) => group.monitors.length > 0);
  const outages = data.groups.flatMap((group) => group.monitors).filter((monitor) => monitor.status === 'outage').length;
  const headline = data.overall === 'outage' && outages > 1 ? `Es gibt ${outages} Ausfälle` : OVERALL_TEXT[data.overall];

  return (
    <div className="public-page">
      <header className="hero">
        <StatusSymbol status={overall} size={56} />
        <h1>{headline}</h1>
        <p className="hero-title">{data.title}</p>
        {data.description && <p className="hero-description">{data.description}</p>}
      </header>

      {error && (
        <p className="public-stale" role="status">
          Aktualisierung fehlgeschlagen, die Angaben sind evtl. veraltet.
        </p>
      )}

      {!hasServices && (
        <div className="public-card">
          <div className="placeholder">
            <p>Noch sind keine Dienste freigegeben.</p>
          </div>
        </div>
      )}

      {data.groups.map((group) =>
        group.monitors.length === 0 ? null : (
          <section className="public-group" key={group.name || '__none'} aria-label={group.name || 'Dienste'}>
            {group.name && <h2>{group.name}</h2>}
            <ul className="public-card">
              {group.monitors.map((service) => (
                <Service key={service.key} service={service} range={data.range} />
              ))}
            </ul>
          </section>
        ),
      )}

      {hasServices && <Legend />}

      <section className="public-group" aria-labelledby="public-incidents">
        <h2 id="public-incidents">Jüngste Vorfälle</h2>
        {data.incidents.length === 0 ? (
          <div className="public-card">
            <p className="public-none">Keine Vorfälle in letzter Zeit.</p>
          </div>
        ) : (
          <ul className="public-card">
            {data.incidents.slice(0, MAX_INCIDENTS).map((incident) => {
              const open = incident.resolvedAt === null;
              return (
                <li className="incident" key={`${incident.monitorName}-${incident.startedAt}`}>
                  <StatusSymbol status={open ? 'down' : 'up'} size={18} />
                  <div className="incident-text">
                    <strong>{incident.monitorName}</strong>
                    <span>
                      {open ? (
                        <time title={formatAbsolute(incident.startedAt)}>Ausfall seit {formatSpanDative(now - incident.startedAt)}</time>
                      ) : (
                        <>
                          Ausfall <RelTime at={incident.startedAt} />, Dauer {formatDuration((incident.resolvedAt ?? now) - incident.startedAt)}
                        </>
                      )}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <footer className="public-footer">
        Aktualisiert <RelTime at={data.updatedAt} />
      </footer>
    </div>
  );
}
