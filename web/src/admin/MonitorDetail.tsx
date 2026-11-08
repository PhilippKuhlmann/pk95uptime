import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { HistoryPoint, HistoryRange, Incident, MonitorDetail as Detail, MonitorStatus, MonitorSummary } from '../../../shared/api.ts';
import { daysUntil, formatAbsolute, formatClock, formatDate, formatDuration, formatInterval, formatLatency, formatPercent, formatSpanDative } from '../lib/format.ts';
import { ApiFailure, errorMessage } from '../lib/http.ts';
import { useIsNarrow, useNow } from '../lib/hooks.ts';
import { liveMonitor } from '../lib/monitorDraft.ts';
import { RelTime } from '../ui/RelTime.tsx';
import { StatusSymbol, statusTone } from '../ui/StatusSymbol.tsx';
import { api } from './api.ts';
import { IconCheck, IconChevronLeft, IconCopy, IconPause, IconPencil, IconPlay, IconRefresh, IconTrash } from './icons.tsx';
import { BeatsBar } from './Beats.tsx';
import { LatencyChart } from './LatencyChart.tsx';
import { goBackToList, linkHandler, navigate } from './router.ts';
import { Confirm } from './Sheet.tsx';
import { useMonitors, warnText } from './store.tsx';
import { ErrorState, Group, Page, Segmented, useToast } from './ui.tsx';

const RANGE_OPTIONS: { value: HistoryRange; label: string }[] = [
  { value: '1h', label: '1 Std.' },
  { value: '24h', label: '24 Std.' },
  { value: '7d', label: '7 Tage' },
  { value: '30d', label: '30 Tage' },
];

const TYPE_LABEL: Record<Detail['type'], string> = {
  http: 'Website (HTTP)',
  tcp: 'Port (TCP)',
  ping: 'Ping',
  dns: 'DNS',
  push: 'Push',
  certificate: 'Zertifikat',
};

function statusSentence(status: MonitorStatus, since: number, now: number, retrying: number): string {
  const span = formatSpanDative(now - since);
  switch (status) {
    case 'up':
      return retrying > 0 ? `Versuch ${retrying} fehlgeschlagen, wird wiederholt` : `Seit ${span} in Betrieb`;
    case 'warn':
      return `Seit ${span} mit Warnung`;
    case 'down':
      return `Seit ${span} ausgefallen`;
    case 'pending':
      return retrying > 0 ? `Versuch ${retrying} fehlgeschlagen, wird wiederholt` : 'Wartet auf das erste Ergebnis';
    case 'paused':
      return `Seit ${span} pausiert`;
  }
}

export function StatusCapsule({ monitor, now, stale }: { monitor: MonitorSummary; now: number; stale?: boolean }) {
  return (
    <span className={`capsule ${statusTone(monitor.status)}${stale ? ' is-stale' : ''}`} title={`Seit ${formatAbsolute(monitor.statusSince)}`}>
      <StatusSymbol status={monitor.status} size={16} />
      {statusSentence(monitor.status, monitor.statusSince, now, monitor.retrying)}
    </span>
  );
}

function Metric({ label, value, note, tone }: { label: string; value: ReactNode; note?: ReactNode; tone?: string }) {
  return (
    <div className={`metric${tone ? ` ${tone}` : ''}`}>
      <dt>{label}</dt>
      <dd>
        <span className="metric-value">{value}</span>
        {note && <span className="metric-note">{note}</span>}
      </dd>
    </div>
  );
}

function CopyField({ label, value, multiline }: { label: string; value: string; multiline?: boolean }) {
  const [copied, setCopied] = useState(false);
  const toast = useToast();
  const textRef = useRef<HTMLElement>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // Clipboard needs HTTPS. Select the text so that the system's copy command is one key away.
      const selection = window.getSelection();
      if (textRef.current && selection) {
        selection.selectAllChildren(textRef.current);
      }
      toast('Automatisch kopieren geht hier nicht, der Text ist markiert.', 'error');
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="row copy-row">
      <div className="copy-text">
        <span className="field-label">{label}</span>
        <code ref={textRef} className={multiline ? 'is-multiline' : undefined}>
          {value}
        </code>
      </div>
      <button type="button" className="btn btn-icon pressable" onClick={copy} aria-label={`${label} kopieren`}>
        {copied ? <IconCheck size={18} /> : <IconCopy size={18} />}
      </button>
      <span className="sr-only" role="status">
        {copied ? 'Kopiert' : ''}
      </span>
    </div>
  );
}

function IncidentRow({ incident, now }: { incident: Incident; now: number }) {
  const open = incident.resolvedAt === null;
  return (
    <li className="row incident-row">
      <StatusSymbol status={open ? 'down' : 'up'} size={18} />
      <div className="incident-body">
        <span className="incident-cause">{incident.cause}</span>
        <span className="incident-meta">
          <RelTime at={incident.startedAt} />
          {' · '}
          {open ? `dauert an, bisher ${formatDuration(now - incident.startedAt)}` : `Dauer ${formatDuration((incident.resolvedAt ?? now) - incident.startedAt)}`}
        </span>
      </div>
    </li>
  );
}

export function DetailSkeleton({ onBack }: { onBack: ReactNode }) {
  return (
    <div className="page">
      <div className="page-bar">
        <div className="page-bar-side">{onBack}</div>
      </div>
      <div className="page-content" aria-busy="true">
        <span className="sr-only">Monitor wird geladen</span>
        <div className="page-heading">
          <span className="skeleton" style={{ width: '55%', height: '2.25rem' }} />
          <span className="skeleton" style={{ width: '40%', height: '1rem', marginTop: '0.5rem' }} />
        </div>
        <div className="detail-status">
          <span className="skeleton" style={{ width: '13rem', height: '1.875rem', borderRadius: 999 }} />
          <div className="detail-meta">
            <span className="skeleton" style={{ width: '9rem', height: '0.875rem', marginBlock: '0.1875rem' }} />
          </div>
        </div>
        <div className="skeleton-grid">
          {[0, 1, 2, 3].map((key) => (
            <span key={key} className="skeleton skeleton-actions" />
          ))}
        </div>
        <div className="skeleton-grid">
          {[0, 1, 2, 3].map((key) => (
            <span key={key} className="skeleton" style={{ height: '4.5rem', borderRadius: '0.75rem' }} />
          ))}
        </div>
        <span className="skeleton" style={{ height: '17rem', borderRadius: '1rem' }} />
      </div>
    </div>
  );
}

type Props = {
  id: string;
  onEdit: (monitor: Detail, trigger: HTMLElement) => void;
};

export function MonitorDetailView({ id, onEdit }: Props) {
  const { monitors, upsert, remove, reconnects, connectionLost, staleSince } = useMonitors();
  const summary = monitors?.find((monitor) => monitor.id === id) ?? null;
  const narrow = useIsNarrow();
  const clock = useNow();
  // Without a connection the page shows the state of that moment, and its durations stop with it.
  const now = connectionLost && staleSince !== null ? staleSince : clock;
  const toast = useToast();

  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<ApiFailure | Error | null>(null);
  const [range, setRange] = useState<HistoryRange>('24h');
  // The range travels with its points: until new data arrives, the chart keeps its old frame.
  const [history, setHistory] = useState<{ range: HistoryRange; points: HistoryPoint[] } | null>(null);
  const [historyRefreshing, setHistoryRefreshing] = useState(false);
  const [historyError, setHistoryError] = useState<{ message: string; range: HistoryRange } | null>(null);
  const [historyTick, setHistoryTick] = useState(0);
  const [incidents, setIncidents] = useState<Incident[] | null>(null);
  const [incidentsError, setIncidentsError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const deleteTrigger = useRef<HTMLElement | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  const lastCheckAt = summary?.lastCheckAt ?? null;
  const status = summary?.status ?? null;

  // Details and incidents follow every new result the live stream reports.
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
    setHistoryRefreshing(true);
    api.monitors
      .history(id, range, controller.signal)
      .then((next) => {
        setHistory({ range, points: next });
        setHistoryError(null);
        setHistoryRefreshing(false);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setHistoryError({ message: errorMessage(cause), range });
        setHistoryRefreshing(false);
      });
    return () => controller.abort();
  }, [id, range, lastCheckAt, reconnects, retryTick, historyTick]);

  const requestRange = (next: HistoryRange) => {
    setHistoryError(null);
    setRange(next);
    setHistoryTick((tick) => tick + 1);
  };

  const runAction = useCallback(
    async (action: () => Promise<Detail>, success?: string) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        const next = await action();
        setDetail(next);
        upsert(next);
        if (success) toast(success);
      } catch (cause) {
        toast(errorMessage(cause), 'error');
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [toast, upsert],
  );

  const checkNow = async () => {
    if (checking) return;
    setChecking(true);
    try {
      const next = await api.monitors.checkNow(id);
      setDetail(next);
      upsert(next);
    } catch (cause) {
      toast(errorMessage(cause), 'error');
    } finally {
      setChecking(false);
    }
  };

  const deleteMonitor = async () => {
    setDeleting(true);
    try {
      await api.monitors.remove(id);
      remove(id);
      setConfirmDelete(false);
      toast('Monitor gelöscht');
      navigate('/', { replace: true });
    } catch (cause) {
      toast(errorMessage(cause), 'error');
    } finally {
      setDeleting(false);
    }
  };

  const backButton = narrow ? (
    <a href="/" className="back-link pressable" onClick={(event: MouseEvent<HTMLAnchorElement>) => {
      if (event.metaKey || event.ctrlKey) return;
      event.preventDefault();
      goBackToList();
    }}>
      <IconChevronLeft size={20} />
      <span>Monitore</span>
    </a>
  ) : null;

  if (error && !detail) {
    if (error instanceof ApiFailure && error.status === 404) {
      return (
        <Page title="Nicht gefunden" leading={backButton}>
          <div className="placeholder">
            <h2>Diesen Monitor gibt es nicht mehr</h2>
            <p>Vielleicht wurde er gerade gelöscht.</p>
            <a href="/" className="btn btn-tinted" onClick={linkHandler('/')}>
              Zur Übersicht
            </a>
          </div>
        </Page>
      );
    }
    return (
      <Page title="Monitor" leading={backButton}>
        <ErrorState message={error.message} onRetry={() => setRetryTick((tick) => tick + 1)} />
      </Page>
    );
  }

  if (!detail) return <DetailSkeleton onBack={backButton} />;

  const monitor = liveMonitor(detail, summary);
  const isPush = monitor.type === 'push';
  const isPaused = monitor.status === 'paused';
  const certDays = monitor.certExpiresAt === null ? null : daysUntil(monitor.certExpiresAt, now);
  const curlExample = monitor.pushUrl ? `curl -fsS -m 10 --retry 3 "${monitor.pushUrl}"` : '';
  const showMessage = monitor.lastMessage && (monitor.status === 'down' || monitor.status === 'warn' || monitor.retrying > 0);

  return (
    <Page
      title={monitor.name}
      leading={backButton}
      subtitle={<span className="detail-target">{monitor.group ? `${monitor.group} · ${monitor.target}` : monitor.target}</span>}
    >
      <div className="detail-status">
        <StatusCapsule monitor={monitor} now={now} stale={connectionLost} />
        <p className="detail-meta">
          {connectionLost && staleSince !== null ? (
            <span className="detail-lastcheck tabular">Stand von {formatClock(staleSince)}, keine Verbindung</span>
          ) : (
            <>
              {showMessage && (
                <span className={`detail-message ${statusTone(monitor.status === 'warn' ? 'warn' : 'down')}`} title={monitor.lastMessage ?? undefined}>
                  {monitor.status === 'warn' && monitor.lastMessage ? warnText(monitor.lastMessage) : monitor.lastMessage}
                </span>
              )}
              {monitor.lastCheckAt !== null && (
                <span className="detail-lastcheck">
                  {isPush ? 'Letztes Signal ' : 'Geprüft '}
                  <RelTime at={monitor.lastCheckAt} />
                </span>
              )}
            </>
          )}
        </p>
      </div>

      <div className="action-row" role="toolbar" aria-label="Aktionen">
        {!isPush && (
          <button type="button" className="action pressable" onClick={checkNow} disabled={isPaused} aria-disabled={checking}>
            <IconRefresh size={18} className={checking ? 'is-spinning' : undefined} />
            <span>{checking ? 'Prüft …' : 'Jetzt prüfen'}</span>
          </button>
        )}
        <button
          type="button"
          className="action pressable"
          aria-disabled={busy}
          onClick={() =>
            void runAction(() => (isPaused ? api.monitors.resume(id) : api.monitors.pause(id)), isPaused ? 'Monitor läuft wieder' : 'Monitor pausiert')
          }
        >
          {isPaused ? <IconPlay size={18} /> : <IconPause size={18} />}
          <span>{isPaused ? 'Fortsetzen' : 'Pausieren'}</span>
        </button>
        <button type="button" className="action pressable" onClick={(event) => onEdit(monitor, event.currentTarget)}>
          <IconPencil size={18} />
          <span>Bearbeiten</span>
        </button>
        <button
          type="button"
          className="action action-danger pressable"
          onClick={(event) => {
            deleteTrigger.current = event.currentTarget;
            setConfirmDelete(true);
          }}
        >
          <IconTrash size={18} />
          <span>Löschen</span>
        </button>
      </div>

      <section className="card beats-card">
        <div className="card-head">
          <h2>Letzte Prüfungen</h2>
        </div>
        <BeatsBar beats={monitor.beats} count={narrow ? 30 : 60} name={monitor.name} now={now} />
      </section>

      <Group title="Uptime">
        <dl className="metrics metrics-uptime">
          <Metric label="24 Std." value={formatPercent(monitor.uptime24h)} />
          <Metric label="7 Tage" value={formatPercent(monitor.uptime7d)} />
          <Metric label="30 Tage" value={formatPercent(monitor.uptime30d)} />
          <Metric label="90 Tage" value={formatPercent(monitor.uptime90d)} />
        </dl>
      </Group>

      <dl className="metrics metrics-detail">
        <Metric
          label="Antwortzeit"
          value={monitor.lastLatencyMs === null ? '–' : formatLatency(monitor.lastLatencyMs)}
          note={monitor.avgLatency24hMs === null ? 'Noch kein Schnitt' : `Ø 24 Std.: ${formatLatency(monitor.avgLatency24hMs)}`}
        />
        {certDays !== null && (
          <Metric
            label="Zertifikat"
            value={certDays < 0 ? 'Abgelaufen' : certDays === 0 ? 'Läuft heute ab' : `Noch ${certDays} ${certDays === 1 ? 'Tag' : 'Tage'}`}
            note={`Bis ${formatDate(monitor.certExpiresAt ?? 0)}`}
          />
        )}
        <Metric label="Takt" value={formatInterval(monitor.intervalSeconds)} note={TYPE_LABEL[monitor.type]} />
      </dl>

      {isPush && monitor.pushUrl && (
        <Group title="Heartbeat" footer="Diese Adresse ist geheim. Wer sie kennt, kann Signale senden. Mit status=down und msg=Text meldest du Fehler aktiv.">
          <CopyField label="Adresse" value={monitor.pushUrl} />
          <CopyField label="Beispiel für einen Cronjob" value={curlExample} multiline />
        </Group>
      )}

      <section className="card chart-card">
        <div className="card-head">
          <h2>Antwortzeit in ms</h2>
          {/* After a failed load the control goes back to what the chart actually shows. */}
          <Segmented label="Zeitraum" value={historyError && history ? history.range : range} onChange={requestRange} options={RANGE_OPTIONS} />
        </div>
        {historyError && !history ? (
          <ErrorState message={historyError.message} onRetry={() => requestRange(historyError.range)} />
        ) : history === null ? (
          <span className="skeleton" style={{ height: narrow ? '12.5rem' : '14.5rem' }} />
        ) : (
          <>
            <LatencyChart points={history.points} range={history.range} now={clock} refreshing={historyRefreshing || historyError !== null} />
            {historyError && (
              <p className="chart-error" role="alert">
                {historyError.range === history.range ? 'Verlauf konnte nicht aktualisiert werden' : 'Zeitraum konnte nicht geladen werden'}
                {' · '}
                <button type="button" className="chart-error-retry" onClick={() => requestRange(historyError.range)}>
                  Erneut versuchen
                </button>
              </p>
            )}
          </>
        )}
      </section>

      <Group title="Vorfälle">
        {incidentsError && !incidents ? (
          <ErrorState message={incidentsError} onRetry={() => setRetryTick((tick) => tick + 1)} />
        ) : incidents === null ? (
          <div className="row">
            <span className="skeleton" style={{ width: '60%', height: '1rem' }} />
          </div>
        ) : incidents.length === 0 ? (
          <div className="row row-muted">Keine Vorfälle bisher.</div>
        ) : (
          <ul>
            {incidents.map((incident) => (
              <IncidentRow key={incident.id} incident={incident} now={now} />
            ))}
          </ul>
        )}
      </Group>

      <Confirm
        open={confirmDelete}
        title={`„${monitor.name}“ löschen?`}
        text="Der gesamte Verlauf und alle Vorfälle dieses Monitors gehen verloren. Das lässt sich nicht rückgängig machen."
        confirmLabel="Löschen"
        danger
        busy={deleting}
        trigger={deleteTrigger.current}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => void deleteMonitor()}
      />
    </Page>
  );
}
