// The public status page (/status, /status/<slug>), without login, in the design of PK95 Core's UI
// kit: the top bar without menu and user, the content centred below it. Its own chunk: it must
// never pull in admin code, so it imports only the kit, lib/format, lib/hooks and the shared types.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { PublicBar, PublicMonitor, PublicStatus, PublicStatusResponse, StatusPageRange } from '../../../shared/api.ts';
import { Icon, type IconName } from '../kit/icons.tsx';
import { Badge, Button, Callout, cx, PageHeader, Panel, type BADGE_TONES } from '../kit/kit.tsx';
import { Brand, ThemeToggle } from '../kit/Layout.tsx';
import { formatAbsolute, formatDuration, formatPercent, formatRelative, formatSpan, formatSpanDative } from '../lib/format.ts';
import { useNow } from '../lib/hooks.ts';

const REFRESH_MS = 60_000;

/** The classes of the kit's SectionLabel, on a heading (the kit's one is a div). */
const SECTION_LABEL = 'mb-2 px-1 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400';
const MAX_INCIDENTS = 8;

/** "in den letzten …" */
const RANGE_DATIVE: Record<StatusPageRange, string> = { '24h': '24 Stunden', '7d': '7 Tagen', '30d': '30 Tagen', '90d': '90 Tagen' };

/** The address of this page: /status/homelab, or plain /status for the first public page. */
function slugFromPath(pathname: string): string | null {
  return /^\/status\/([^/]+)\/?$/.exec(pathname)?.[1] ?? null;
}

/**
 * GET without lib/http.ts: that module carries the admin's session handling (CSRF, 401), which this
 * page has no use for. The messages are the same.
 */
async function fetchStatus(signal?: AbortSignal): Promise<PublicStatusResponse> {
  const slug = slugFromPath(window.location.pathname);
  let response: Response;
  try {
    response = await fetch(slug ? `/api/public/status/${slug}` : '/api/public/status', { credentials: 'same-origin', signal });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    throw new Error('Der Server ist gerade nicht erreichbar');
  }
  if (response.ok) return (await response.json()) as PublicStatusResponse;
  let message: string | null = null;
  try {
    message = ((await response.json()) as { error?: string }).error ?? null;
  } catch {
    // A proxy error page: the generic message below covers it.
  }
  throw new Error(message ?? `Anfrage fehlgeschlagen (${response.status})`);
}

const OVERALL_TEXT: Record<PublicStatus, string> = {
  operational: 'Alle Dienste in Betrieb',
  degraded: 'Einige Dienste eingeschränkt',
  outage: 'Es gibt einen Ausfall',
  paused: 'Überwachung pausiert',
  unknown: 'Zustand wird ermittelt',
};

/** Label, badge tone and dot of a service (Core's status tones: green, amber, rose, grey). */
const SERVICE: Record<PublicStatus, { label: string; tone: keyof typeof BADGE_TONES; dot: string }> = {
  operational: { label: 'In Betrieb', tone: 'green', dot: 'bg-green-500' },
  degraded: { label: 'Eingeschränkt', tone: 'amber', dot: 'bg-amber-500' },
  outage: { label: 'Ausfall', tone: 'rose', dot: 'bg-rose-500' },
  paused: { label: 'Pausiert', tone: 'muted', dot: 'bg-gray-300' },
  unknown: { label: 'Unbekannt', tone: 'gray', dot: 'bg-gray-400' },
};

/** The overall card: frame and icon in the tone of the state. */
const OVERALL_LOOK: Record<PublicStatus, { frame: string; circle: string; icon: IconName }> = {
  operational: {
    frame: 'border-green-200 dark:border-green-900',
    circle: 'bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-100',
    icon: 'check',
  },
  degraded: {
    frame: 'border-amber-300 dark:border-amber-700/60',
    circle: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-100',
    icon: 'warn',
  },
  outage: {
    frame: 'border-rose-300 dark:border-rose-800',
    circle: 'bg-rose-100 text-rose-700 dark:bg-rose-900 dark:text-rose-100',
    icon: 'x',
  },
  paused: { frame: '', circle: 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-400', icon: 'clock' },
  unknown: { frame: '', circle: 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300', icon: 'refresh' },
};

type Grade = 'none' | 'good' | 'partial' | 'bad';

function grade(uptime: number | null): Grade {
  if (uptime === null) return 'none';
  if (uptime >= 99.9) return 'good';
  if (uptime >= 95) return 'partial';
  return 'bad';
}

const GRADE_TEXT: Record<Grade, string> = {
  none: 'Keine Messwerte',
  good: 'In Betrieb',
  partial: 'Teilweise gestört',
  bad: 'Ausfall',
};

/**
 * Colour (Core's bar tones) and height: calm spans sit lower and a troubled one rises above the
 * row, so the grades tell apart without colour too.
 */
const GRADE_BAR: Record<Grade, string> = {
  none: 'h-[30%] bg-gray-200 dark:bg-gray-600',
  good: 'h-[72%] bg-green-500',
  partial: 'h-[86%] bg-amber-500',
  bad: 'h-full bg-rose-500',
};

function barTip(bar: PublicBar): string {
  const g = grade(bar.uptime);
  return bar.uptime === null ? `${formatSpan(bar.start, bar.end)}\n${GRADE_TEXT[g]}` : `${formatSpan(bar.start, bar.end)}\n${formatPercent(bar.uptime)} Uptime · ${GRADE_TEXT[g]}`;
}

/** German relative time, the absolute time as tooltip. */
function RelTime({ at }: { at: number }) {
  const now = useNow();
  return (
    <time dateTime={new Date(at).toISOString()} data-tip={formatAbsolute(at)}>
      {formatRelative(at, now)}
    </time>
  );
}

/** One bar per span, oldest left. Arrow keys walk the bars; the tooltip says span and uptime. */
function Bars({ service, range }: { service: PublicMonitor; range: StatusPageRange }) {
  const bars = service.bars;
  const [focusIndex, setFocusIndex] = useState(bars.length - 1);
  const trackRef = useRef<HTMLDivElement>(null);
  const current = Math.min(focusIndex, bars.length - 1);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const moves: Record<string, number> = { ArrowLeft: current - 1, ArrowRight: current + 1, Home: 0, End: bars.length - 1 };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const clamped = Math.min(bars.length - 1, Math.max(0, next));
    setFocusIndex(clamped);
    trackRef.current?.querySelectorAll<HTMLElement>('[data-bar]')[clamped]?.focus();
  };

  return (
    <div
      ref={trackRef}
      role="group"
      aria-label={`Verfügbarkeit von ${service.name} in den letzten ${RANGE_DATIVE[range]}`}
      onKeyDown={onKeyDown}
      className="mt-3 flex h-8 touch-pan-y items-end gap-px sm:gap-0.5"
    >
      {bars.map((bar, index) => {
        const tip = barTip(bar);
        return (
          <span
            key={bar.start}
            data-bar
            data-tip={tip}
            aria-label={tip}
            role="img"
            tabIndex={index === current ? 0 : -1}
            onFocus={() => setFocusIndex(index)}
            className={cx(
              'min-w-0 flex-1 rounded-[1px] sm:rounded-sm focus:outline-hidden focus-visible:ring-2 focus-visible:ring-cerulean-500 focus-visible:ring-offset-1 dark:focus-visible:ring-offset-gray-800',
              GRADE_BAR[grade(bar.uptime)],
            )}
          />
        );
      })}
    </div>
  );
}

function ServiceRow({ service, range }: { service: PublicMonitor; range: StatusPageRange }) {
  const state = SERVICE[service.status];
  return (
    <li className="px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="min-w-0 truncate font-DINPro-bold text-gray-900 dark:text-gray-100">{service.name}</h3>
        <Badge tone={state.tone} dot={state.dot}>
          {state.label}
        </Badge>
      </div>
      <Bars service={service} range={range} />
      <div className="mt-1.5 flex items-center justify-between gap-3 text-xs text-gray-500 dark:text-gray-400">
        <span>Vor {RANGE_DATIVE[range]}</span>
        <span className="tabular-nums text-gray-700 dark:text-gray-200" data-tip={`Verfügbarkeit in den letzten ${RANGE_DATIVE[range]}`}>
          {service.uptime === null ? 'Noch keine Daten' : `${formatPercent(service.uptime)} Uptime`}
        </span>
        <span>{range === '24h' || range === '7d' ? 'Jetzt' : 'Heute'}</span>
      </div>
    </li>
  );
}

function Legend() {
  const items: Grade[] = ['good', 'partial', 'bad', 'none'];
  return (
    <ul className="mx-4 mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-gray-400" aria-label="Legende der Balken">
      {items.map((item) => (
        <li key={item} className="flex items-center gap-1.5">
          <span className={cx('h-3 w-1.5 rounded-sm', GRADE_BAR[item].replace(/h-\S+ /, ''))} aria-hidden="true" />
          {GRADE_TEXT[item]}
        </li>
      ))}
    </ul>
  );
}

function Incidents({ incidents }: { incidents: Extract<PublicStatusResponse, { enabled: true }>['incidents'] }) {
  const now = useNow();
  return (
    <section className="m-3 mt-8" aria-labelledby="public-incidents">
      <h2 id="public-incidents" className={SECTION_LABEL}>
        Jüngste Vorfälle
      </h2>
      {incidents.length === 0 ? (
        <Panel className="text-sm text-gray-500 dark:text-gray-400">Keine Vorfälle in letzter Zeit.</Panel>
      ) : (
        <Panel polster="keins">
          <ul className="divide-y divide-gray-100 dark:divide-gray-700">
            {incidents.slice(0, MAX_INCIDENTS).map((incident) => {
              const open = incident.resolvedAt === null;
              return (
                <li key={`${incident.monitorName}-${incident.startedAt}`} className="flex items-start gap-3 px-4 py-3">
                  <span className={cx('mt-1.5 h-2 w-2 shrink-0 rounded-full', open ? 'bg-rose-500' : 'bg-green-500')} aria-hidden="true" />
                  <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <span className="min-w-0 font-DINPro-bold text-gray-900 dark:text-gray-100">{incident.monitorName}</span>
                    {open ? (
                      <Badge tone="rose">
                        <time dateTime={new Date(incident.startedAt).toISOString()} data-tip={formatAbsolute(incident.startedAt)}>
                          Ausfall seit {formatSpanDative(now - incident.startedAt)}
                        </time>
                      </Badge>
                    ) : (
                      <span className="text-sm text-gray-500 dark:text-gray-400">
                        Ausfall <RelTime at={incident.startedAt} />, Dauer {formatDuration((incident.resolvedAt ?? now) - incident.startedAt)}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </Panel>
      )}
    </section>
  );
}

/** The top bar of the kit, without menu button and user menu. */
function TopBar() {
  return (
    <nav className="fixed top-0 z-50 flex h-16 w-full items-center justify-between gap-3 border-b border-gray-200 bg-white pl-4 pr-5 max-[480px]:gap-1.5 max-[480px]:pl-2.5 max-[480px]:pr-1.5 dark:border-gray-700 dark:bg-gray-800">
      <Brand />
      <div className="flex shrink-0 items-center">
        <ThemeToggle />
      </div>
    </nav>
  );
}

function Frame({ children, busy }: { children: ReactNode; busy?: boolean }) {
  return (
    <>
      <TopBar />
      <main className="mx-auto max-w-4xl pt-16 pb-10" aria-busy={busy || undefined}>
        {children}
      </main>
    </>
  );
}

function Skeleton() {
  return (
    <Frame busy>
      <span className="sr-only">Status wird geladen</span>
      <div className="skeleton" aria-hidden="true">
        <div className="flex flex-col gap-2 px-3 pt-4 pb-1">
          <span className="skeleton-bar h-7 w-64 max-w-[80%]" />
          <span className="skeleton-bar h-4 w-40" />
        </div>
        <Panel className="m-3 flex items-center gap-4">
          <span className="skeleton-bar h-10 w-10 rounded-full!" />
          <span className="skeleton-bar h-5 w-56 max-w-[60%]" />
        </Panel>
        <Panel polster="keins" className="m-3 divide-y divide-gray-100 dark:divide-gray-700">
          {[0, 1, 2].map((key) => (
            <div key={key} className="px-4 py-3">
              <span className="skeleton-bar block h-4 w-40 max-w-[60%]" />
              <span className="skeleton-bar mt-3 block h-8 w-full" />
            </div>
          ))}
        </Panel>
      </div>
    </Frame>
  );
}

function Message({ title, text, action }: { title: string; text: string; action?: { label: string; run: () => void } }) {
  return (
    <Frame>
      <div className="m-3 mt-16 flex flex-col items-center gap-2 rounded-xl border border-dashed border-gray-300 bg-white/50 px-6 py-12 text-center dark:border-gray-700 dark:bg-gray-800/40">
        <Icon name="globe" className="h-10 w-10 text-gray-300 dark:text-gray-600" sw={1.3} />
        <h1 tabIndex={-1} className="text-xl font-CoconPro text-gray-900 dark:text-gray-100">
          {title}
        </h1>
        <p className="max-w-md text-sm text-gray-500 dark:text-gray-400">{text}</p>
        {action && (
          <Button color="gray" className="mt-2" onClick={action.run}>
            <Icon name="refresh" className="h-4 w-4" />
            {action.label}
          </Button>
        )}
      </div>
    </Frame>
  );
}

export default function PublicStatusPage() {
  const [data, setData] = useState<PublicStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await fetchStatus(signal);
      setData(next);
      setError(null);
    } catch (cause) {
      if (signal?.aborted) return;
      setError(cause instanceof Error ? cause.message : 'Unbekannter Fehler');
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
    document.title = data?.enabled ? `${data.title} · Status` : 'Status';
  }, [data]);

  if (!data && error) {
    return <Message title="Status nicht erreichbar" text={`${error}. Bitte versuche es gleich noch einmal.`} action={{ label: 'Erneut versuchen', run: () => void load() }} />;
  }
  if (!data) return <Skeleton />;
  if (!data.enabled) {
    return <Message title="Keine öffentliche Statusseite" text="Unter dieser Adresse ist gerade keine Statusseite freigegeben." />;
  }

  const hasServices = data.groups.some((group) => group.monitors.length > 0);
  const outages = data.groups.flatMap((group) => group.monitors).filter((monitor) => monitor.status === 'outage').length;
  const headline = data.overall === 'outage' && outages > 1 ? `Es gibt ${outages} Ausfälle` : OVERALL_TEXT[data.overall];
  const look = OVERALL_LOOK[data.overall];

  return (
    <Frame>
      <PageHeader title={data.title} sub={data.description ? <span className="whitespace-pre-line">{data.description}</span> : undefined} />

      <Panel className={cx('m-3 flex items-center gap-4', look.frame)} role="status">
        <span className={cx('flex h-10 w-10 shrink-0 items-center justify-center rounded-full', look.circle)} aria-hidden="true">
          <Icon name={look.icon} className="h-5 w-5" sw={2} />
        </span>
        <span className="min-w-0 text-lg font-DINPro-bold text-gray-900 dark:text-gray-100">{headline}</span>
      </Panel>

      {error && (
        <Callout tone="gelb" title="Aktualisierung fehlgeschlagen" className="m-3" role="status">
          Die Angaben sind evtl. veraltet.
        </Callout>
      )}

      {!hasServices && <Panel className="m-3 text-sm text-gray-500 dark:text-gray-400">Noch sind keine Dienste freigegeben.</Panel>}

      {data.groups.map((group) =>
        group.monitors.length === 0 ? null : (
          <section key={group.name || '__none'} className="m-3 mt-6" aria-label={group.name || 'Dienste'}>
            {group.name && (
              <h2 className={SECTION_LABEL}>{group.name}</h2>
            )}
            <Panel polster="keins">
              <ul className="divide-y divide-gray-100 dark:divide-gray-700">
                {group.monitors.map((service) => (
                  <ServiceRow key={service.key} service={service} range={data.range} />
                ))}
              </ul>
            </Panel>
          </section>
        ),
      )}

      {hasServices && <Legend />}

      <Incidents incidents={data.incidents} />

      <footer className="mt-8 px-3 text-center text-xs text-gray-500 dark:text-gray-400">
        Zuletzt aktualisiert <RelTime at={data.updatedAt} />
      </footer>
    </Frame>
  );
}
