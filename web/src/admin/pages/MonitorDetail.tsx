// The page of one monitor (/monitors/:id) in the design of PK95 Core: header with status and the
// actions of Core's row, the uptime figures, the latest checks, the response time over a chosen
// range, the details of Core's expanded row and the latest incidents. Follows the live stream.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { HistoryPoint, HistoryRange, Incident, MonitorDetail } from '../../../../shared/api.ts';
import { Button, Callout, cx, DetailCard, EmptyState, Figure, IconButton, Kv, LinkButton, LoadingArea, PageHeader, Panel, Segments, SkeletonRows } from '../../kit/kit.tsx';
import { useConfirm, useNotice } from '../../kit/overlays.tsx';
import { daysUntil, formatAbsolute, formatClock, formatDuration, formatLatency, formatPercent, formatRelative } from '../../lib/format.ts';
import { ApiFailure, errorMessage } from '../../lib/http.ts';
import { useNow } from '../../lib/hooks.ts';
import { liveMonitor } from '../../lib/monitorDraft.ts';
import { api } from '../api.ts';
import { MonitorFormDialog } from '../MonitorForm.tsx';
import { goBackToList, linkHandler, navigate } from '../router.ts';
import { StatusBadge, TYPE_LABELS } from '../status.tsx';
import { useMonitors } from '../store.tsx';
import { BeatsStrip } from './detail/Beats.tsx';
import { LatencyChart } from './detail/LatencyChart.tsx';

const RANGE_OPTIONS: { value: HistoryRange; label: string }[] = [
  { value: '1h', label: '1 h' },
  { value: '24h', label: '24 h' },
  { value: '7d', label: '7 Tage' },
  { value: '30d', label: '30 Tage' },
];

const PANEL_TITLE = 'font-DINPro-bold text-gray-900 dark:text-gray-100';
const MUTED = 'text-gray-500 dark:text-gray-400';

const pad = (value: number) => String(value).padStart(2, '0');

/** "11.12.2026 14:05" as in Core ('d.m.Y H:i'). */
function dateTimeText(at: number): string {
  const date = new Date(at);
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** "11.12.2026" ('d.m.Y'). */
function dateText(at: number): string {
  const date = new Date(at);
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`;
}

/** "11.12. 14:05" ('d.m. H:i'), the start of an incident in Core. */
function shortDateTimeText(at: number): string {
  const date = new Date(at);
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}. ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Green from 99 %, amber from 95 %, rose below, grey without data. */
function uptimeTone(value: number | null): 'green' | 'amber' | 'rose' | 'gray' {
  if (value === null) return 'gray';
  if (value >= 99) return 'green';
  if (value >= 95) return 'amber';
  return 'rose';
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** 'Monitore' back to the list, the way it came. */
const BACK = {
  href: '/',
  label: 'Monitore',
  onClick: (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    goBackToList();
  },
};

/** A small error with a retry inside a panel. */
function InlineError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Callout
      tone="gelb"
      title={message}
      role="alert"
      actions={
        <Button color="gray" size="sm" onClick={onRetry}>
          Erneut versuchen
        </Button>
      }
    />
  );
}

/** Shows `busy` only after 150 ms, so a fast reload does not flicker (as Core's loading areas). */
function useDelayed(busy: boolean, ms = 150): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!busy) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), ms);
    return () => clearTimeout(timer);
  }, [busy, ms]);
  return shown;
}

/** The push URL (and the cronjob line) with a copy button; without HTTPS the text gets selected. */
function CopyValue({ value, label }: { value: string; label: string }) {
  const notice = useNotice();
  const textRef = useRef<HTMLElement>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      notice('success', 'Kopiert.');
    } catch {
      // The clipboard needs HTTPS. Select the text, so the system's copy is one key away.
      const selection = window.getSelection();
      if (textRef.current && selection) selection.selectAllChildren(textRef.current);
      notice('error', 'Automatisch kopieren geht hier nicht, der Text ist markiert.');
    }
  };

  return (
    <span className="flex items-start gap-2">
      <code ref={textRef} className="min-w-0 flex-1 self-center font-mono text-[13px] wrap-anywhere">
        {value}
      </code>
      <IconButton title={`${label} kopieren`} icon="copy" tone="grau" className="-my-1" onClick={() => void copy()} />
    </span>
  );
}

function IncidentsTable({ incidents, now }: { incidents: Incident[]; now: number }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm text-gray-900 dark:text-gray-100">
        <thead className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500 dark:border-gray-700 dark:text-gray-400">
          <tr>
            <th scope="col" className="px-4 py-2.5 whitespace-nowrap">
              Beginn
            </th>
            <th scope="col" className="hidden px-4 py-2.5 sm:table-cell">
              Dauer
            </th>
            <th scope="col" className="px-4 py-2.5">
              Ursache
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
          {incidents.map((incident) => {
            const open = incident.resolvedAt === null;
            const duration = open ? (
              <span className="text-rose-600 dark:text-rose-400" data-tip={`Bisher ${formatDuration(now - incident.startedAt)}`}>
                läuft noch
              </span>
            ) : (
              <span>{formatDuration((incident.resolvedAt ?? now) - incident.startedAt)}</span>
            );
            return (
              <tr key={incident.id}>
                <td className="px-4 py-2.5 align-top whitespace-nowrap">
                  <span className={cx('font-mono text-xs', MUTED)} data-tip={`${formatAbsolute(incident.startedAt)}\n${formatRelative(incident.startedAt, now)}`}>
                    {shortDateTimeText(incident.startedAt)}
                  </span>
                  <span className="block text-xs sm:hidden">{duration}</span>
                </td>
                <td className="hidden px-4 py-2.5 align-top whitespace-nowrap sm:table-cell">{duration}</td>
                <td className="px-4 py-2.5 align-top wrap-anywhere text-gray-700 dark:text-gray-200">{incident.cause}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function MonitorDetailPage({ id }: { id: string }) {
  const { monitors, upsert, remove, reconnects, connectionLost, staleSince } = useMonitors();
  const summary = monitors?.find((monitor) => monitor.id === id) ?? null;
  const clock = useNow();
  // Without a connection the page shows the state of that moment, and its durations stop with it.
  const now = connectionLost && staleSince !== null ? staleSince : clock;
  const notice = useNotice();
  const confirm = useConfirm();

  const [detail, setDetail] = useState<MonitorDetail | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [range, setRange] = useState<HistoryRange>('24h');
  // The range travels with its points: until new data arrives, the chart keeps its old frame.
  const [history, setHistory] = useState<{ range: HistoryRange; points: HistoryPoint[] } | null>(null);
  const [historyLoading, setHistoryLoading] = useState<HistoryRange | null>(null);
  const [historyError, setHistoryError] = useState<{ message: string; range: HistoryRange } | null>(null);
  const [historyTick, setHistoryTick] = useState(0);
  const [incidents, setIncidents] = useState<Incident[] | null>(null);
  const [incidentsError, setIncidentsError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [deleting, setDeleting] = useState(false);
  const [editing, setEditing] = useState(false);
  const [retryTick, setRetryTick] = useState(0);

  const lastCheckAt = summary?.lastCheckAt ?? null;
  const status = summary?.status ?? null;

  // Details and incidents follow every new result the live stream reports, and a reconnect.
  useEffect(() => {
    const controller = new AbortController();
    api.monitors
      .get(id, controller.signal)
      .then((next) => {
        setDetail(next);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause : new Error(errorMessage(cause)));
      });
    return () => controller.abort();
  }, [id, lastCheckAt, status, reconnects, retryTick]);

  useEffect(() => {
    const controller = new AbortController();
    api.monitors
      .incidents(id, controller.signal)
      .then((next) => {
        setIncidents(next);
        setIncidentsError(null);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setIncidentsError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [id, status, reconnects, retryTick]);

  useEffect(() => {
    const controller = new AbortController();
    setHistoryLoading(range);
    api.monitors
      .history(id, range, controller.signal)
      .then((next) => {
        setHistory({ range, points: next });
        setHistoryError(null);
        setHistoryLoading(null);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setHistoryError({ message: errorMessage(cause), range });
        setHistoryLoading(null);
      });
    return () => controller.abort();
  }, [id, range, lastCheckAt, reconnects, retryTick, historyTick]);

  const name = detail ? liveMonitor(detail, summary).name : null;
  useEffect(() => {
    if (name !== null) document.title = `${name} · PK95 Uptime`;
  }, [name]);

  // Dims the chart only when the user switched the range, never for the reload after a check.
  const switching = useDelayed(historyLoading !== null && history !== null && historyLoading !== history.range);

  const requestRange = (next: HistoryRange) => {
    setHistoryError(null);
    setRange(next);
    setHistoryTick((tick) => tick + 1);
  };

  const apply = useCallback(
    (next: MonitorDetail) => {
      setDetail(next);
      upsert(next);
    },
    [upsert],
  );

  const runAction = async (action: () => Promise<MonitorDetail>, success: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      apply(await action());
      notice('success', success);
    } catch (cause) {
      notice('error', errorMessage(cause));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const checkNow = async () => {
    if (checking) return;
    setChecking(true);
    try {
      apply(await api.monitors.checkNow(id));
      notice('success', 'Prüfung ausgeführt.');
    } catch (cause) {
      notice('error', errorMessage(cause));
    } finally {
      setChecking(false);
    }
  };

  const deleteMonitor = async () => {
    setDeleting(true);
    try {
      await api.monitors.remove(id);
      remove(id);
      notice('success', 'Monitor gelöscht.');
      // Replaces the entry, so "back" does not lead to the deleted monitor.
      navigate('/', { replace: true });
    } catch (cause) {
      notice('error', errorMessage(cause));
      setDeleting(false);
    }
  };

  if (error && !detail) {
    if (error instanceof ApiFailure && error.status === 404) {
      return (
        <>
          <PageHeader back={BACK} title="Nicht gefunden" />
          <EmptyState message="Diesen Monitor gibt es nicht (mehr).">
            <LinkButton href="/" color="gray" onClick={linkHandler('/')}>
              Zu den Monitoren
            </LinkButton>
          </EmptyState>
        </>
      );
    }
    return (
      <>
        <PageHeader back={BACK} title={summary?.name ?? 'Monitor'} />
        <div className="m-3">
          <InlineError message={error.message} onRetry={() => setRetryTick((tick) => tick + 1)} />
        </div>
      </>
    );
  }

  if (!detail) {
    // The list usually knows the monitor already: its name stands while the rest loads.
    return (
      <>
        <PageHeader
          back={BACK}
          title={summary?.name ?? <span className="skeleton-bar h-7 w-48 max-w-full" />}
          badge={summary ? <StatusBadge status={summary.status} /> : undefined}
          sub={summary ? `${TYPE_LABELS[summary.type]} · ${summary.target}` : undefined}
        />
        <span className="sr-only" role="status">
          Monitor wird geladen
        </span>
        <div className="skeleton m-3 grid grid-cols-2 gap-3 sm:grid-cols-5" aria-hidden="true">
          {[0, 1, 2, 3, 4].map((key) => (
            <span key={key} className={cx('skeleton-bar h-12 rounded-lg', key === 4 && 'col-span-2 sm:col-span-1')} />
          ))}
        </div>
        <SkeletonRows rows={4} />
      </>
    );
  }

  const monitor = liveMonitor(detail, summary);
  const isPush = monitor.type === 'push';
  const isPaused = monitor.status === 'paused';
  const certDays = monitor.certExpiresAt === null ? null : daysUntil(monitor.certExpiresAt, now);
  const curlExample = monitor.pushUrl ? `curl -fsS -m 10 --retry 3 "${monitor.pushUrl}"` : '';
  const messageTone = monitor.status === 'down' ? 'text-rose-700 dark:text-rose-300' : monitor.status === 'warn' ? 'text-amber-700 dark:text-amber-300' : undefined;

  const figures: { label: string; value: ReactNode; tone: 'green' | 'amber' | 'rose' | 'gray' | 'cerulean'; icon: 'signal' | 'clock'; tip: string }[] = [
    { label: 'Verfügbarkeit 24 h', value: formatPercent(monitor.uptime24h), tone: uptimeTone(monitor.uptime24h), icon: 'signal', tip: 'Anteil erfolgreicher Prüfungen\nder letzten 24 Stunden' },
    { label: 'Verfügbarkeit 7 Tage', value: formatPercent(monitor.uptime7d), tone: uptimeTone(monitor.uptime7d), icon: 'signal', tip: 'Anteil erfolgreicher Prüfungen\nder letzten 7 Tage' },
    { label: 'Verfügbarkeit 30 Tage', value: formatPercent(monitor.uptime30d), tone: uptimeTone(monitor.uptime30d), icon: 'signal', tip: 'Anteil erfolgreicher Prüfungen\nder letzten 30 Tage' },
    { label: 'Verfügbarkeit 90 Tage', value: formatPercent(monitor.uptime90d), tone: uptimeTone(monitor.uptime90d), icon: 'signal', tip: 'Anteil erfolgreicher Prüfungen\nder letzten 90 Tage' },
    {
      label: 'Ø Antwortzeit 24 h',
      value: formatLatency(monitor.avgLatency24hMs),
      tone: 'cerulean',
      icon: 'clock',
      tip: monitor.lastLatencyMs === null ? 'Ø Antwortzeit 24 h' : `Ø Antwortzeit 24 h\nLetzte Antwortzeit: ${formatLatency(monitor.lastLatencyMs)}`,
    },
  ];

  return (
    <>
      <PageHeader
        back={BACK}
        title={monitor.name}
        badge={<StatusBadge status={monitor.status} />}
        sub={
          <>
            {TYPE_LABELS[monitor.type]} · <span className="font-mono wrap-anywhere">{monitor.target}</span>
          </>
        }
      >
        <div className="flex gap-1" role="toolbar" aria-label="Aktionen">
          {!isPush && !isPaused && (
            <IconButton
              title="Jetzt prüfen"
              icon="refresh"
              onClick={() => void checkNow()}
              disabled={checking}
              aria-busy={checking || undefined}
              className={checking ? '[&>svg]:animate-spin' : undefined}
            />
          )}
          <IconButton
            title={isPaused ? 'Fortsetzen' : 'Pausieren'}
            icon={isPaused ? 'play' : 'stop'}
            disabled={busy}
            onClick={() =>
              void runAction(() => (isPaused ? api.monitors.resume(id) : api.monitors.pause(id)), isPaused ? 'Monitor läuft wieder.' : 'Monitor pausiert.')
            }
          />
          <IconButton title="Bearbeiten" icon="pencil" onClick={() => setEditing(true)} />
          <IconButton
            title="Löschen"
            icon="trash"
            tone="rot"
            disabled={deleting}
            onClick={() =>
              confirm({
                title: `Monitor „${monitor.name}“ löschen?`,
                text: 'Verlauf und Vorfälle des Monitors gehen verloren.',
                button: 'Löschen',
                ok: () => void deleteMonitor(),
              })
            }
          />
        </div>
      </PageHeader>

      <div className="m-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
        {figures.map((figure, index) => (
          <div key={figure.label} className={index === figures.length - 1 ? 'col-span-2 sm:col-span-1' : undefined}>
            <Figure icon={figure.icon} tone={figure.tone} value={figure.value} label={figure.label} tip={figure.tip} />
          </div>
        ))}
      </div>

      <Panel className="m-3">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <h2 className={PANEL_TITLE}>Letzte Prüfungen</h2>
          <BeatsStrip beats={monitor.beats} name={monitor.name} now={now} />
        </div>
      </Panel>

      <Panel className="m-3">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className={PANEL_TITLE}>Antwortzeit</h2>
          {/* After a failed load the switcher goes back to what the chart actually shows. */}
          <Segments label="Zeitraum" size="xs" options={RANGE_OPTIONS} value={historyError && history ? history.range : range} onChange={requestRange} />
        </div>
        {historyError && !history ? (
          <InlineError message={historyError.message} onRetry={() => requestRange(historyError.range)} />
        ) : history === null ? (
          <div className="skeleton" aria-hidden="true">
            <span className="skeleton-bar h-52 sm:h-60" />
          </div>
        ) : (
          <>
            <LoadingArea busy={switching} className={cx(historyError !== null && 'opacity-60')}>
              <LatencyChart points={history.points} range={history.range} now={clock} />
            </LoadingArea>
            {historyError && (
              <p className="mt-2 text-sm text-amber-800 dark:text-amber-300" role="alert">
                {historyError.range === history.range ? 'Verlauf konnte nicht aktualisiert werden' : 'Zeitraum konnte nicht geladen werden'}
                {' · '}
                <button type="button" className="font-medium text-cerulean-700 hover:underline dark:text-cerulean-300" onClick={() => requestRange(historyError.range)}>
                  Erneut versuchen
                </button>
              </p>
            )}
          </>
        )}
      </Panel>

      <div className="m-3 grid grid-cols-1 items-start gap-3 lg:grid-cols-2">
        <DetailCard title="Details">
          <Kv label="Status seit">
            <span data-tip={formatAbsolute(monitor.statusSince)}>{dateTimeText(monitor.statusSince)}</span>
            <span className={MUTED}> · {formatRelative(monitor.statusSince, now)}</span>
            {monitor.retrying > 0 && <span className="block text-amber-700 dark:text-amber-300">Versuch {monitor.retrying} fehlgeschlagen, wird wiederholt</span>}
          </Kv>
          <Kv label="Letzte Prüfung">
            {monitor.lastCheckAt === null ? (
              'noch nie'
            ) : (
              <span data-tip={formatAbsolute(monitor.lastCheckAt)}>{formatRelative(monitor.lastCheckAt, now)}</span>
            )}
            {connectionLost && staleSince !== null && <span className={cx('block text-xs', MUTED)}>Stand von {formatClock(staleSince)}, keine Verbindung</span>}
          </Kv>
          <Kv label="Meldung" value={monitor.lastMessage ? <span className={messageTone}>{monitor.lastMessage}</span> : null} />
          <Kv label="Letzte Antwortzeit" value={monitor.lastLatencyMs === null ? null : formatLatency(monitor.lastLatencyMs)} />
          <Kv
            label="Intervall"
            value={`${monitor.intervalSeconds} s, Zeitlimit ${monitor.timeoutSeconds} s, ${plural(monitor.retries, 'Wiederholung', 'Wiederholungen')}`}
          />
          {monitor.group && <Kv label="Gruppe" value={monitor.group} />}
          {monitor.certExpiresAt !== null && certDays !== null && (
            <Kv label="Zertifikat bis">
              {dateText(monitor.certExpiresAt)}
              <span className={certDays < 0 ? 'text-rose-700 dark:text-rose-300' : MUTED}>
                {' · '}
                {certDays < 0 ? 'abgelaufen' : certDays === 0 ? 'läuft heute ab' : `noch ${plural(certDays, 'Tag', 'Tage')}`}
              </span>
            </Kv>
          )}
          {isPush && monitor.pushUrl && (
            <>
              <Kv label="Push-URL">
                <CopyValue value={monitor.pushUrl} label="Push-URL" />
                <span className={cx('mt-1 block text-xs', MUTED)}>
                  Geheim halten: Wer die Adresse kennt, kann Signale senden. Mit status=down und msg=Text meldest du Fehler aktiv.
                </span>
              </Kv>
              <Kv label="Cronjob">
                <CopyValue value={curlExample} label="Cronjob-Zeile" />
              </Kv>
            </>
          )}
        </DetailCard>

        <Panel polster="keins">
          <h2 className={cx(PANEL_TITLE, 'px-5 pt-5 pb-3')}>Letzte Vorfälle</h2>
          {incidentsError && !incidents ? (
            <div className="px-5 pb-5">
              <InlineError message={incidentsError} onRetry={() => setRetryTick((tick) => tick + 1)} />
            </div>
          ) : incidents === null ? (
            <div className="skeleton space-y-2 px-5 pb-5" aria-hidden="true">
              <span className="skeleton-bar h-4 w-3/4" />
              <span className="skeleton-bar h-4 w-1/2" />
            </div>
          ) : incidents.length === 0 ? (
            <p className={cx('px-5 pb-5 text-sm', MUTED)}>Keine Vorfälle.</p>
          ) : (
            <IncidentsTable incidents={incidents} now={now} />
          )}
        </Panel>
      </div>

      {editing && <MonitorFormDialog monitor={monitor} onClose={() => setEditing(false)} onSaved={setDetail} />}
    </>
  );
}
