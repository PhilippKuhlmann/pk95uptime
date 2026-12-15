import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Incident, MonitorDetail, MonitorSummary, StatusBar } from '../../../../shared/api.ts';
import { Button, Callout, EmptyState, ErrorBanner, Field, IconButton, Kv, LinkButton, PageHeader, Panel, SearchInput, SkeletonRows, TextInput, cx } from '../../kit/kit.tsx';
import { Icon } from '../../kit/icons.tsx';
import { Modal, useConfirm, useNotice } from '../../kit/overlays.tsx';
import { formatDate, formatDuration, formatLatency, formatPercent, formatRelative } from '../../lib/format.ts';
import { buildSections, groupNames, matchesSearch, sameGroupName } from '../../lib/groups.ts';
import { useNow } from '../../lib/hooks.ts';
import { ApiFailure, errorMessage, isDemoLocked } from '../../lib/http.ts';
import { liveMonitor } from '../../lib/monitorDraft.ts';
import { api } from '../api.ts';
import { MonitorFormDialog } from '../MonitorForm.tsx';
import { linkHandler, monitorPath } from '../router.ts';
import { BAR_TONES, barTitle, barTone, barsLabel, StatusBadge, TYPE_LABELS } from '../status.tsx';
import { useMonitors } from '../store.tsx';

/** The list fetch carries the 24-hour bars; the live events do not. */
type ListMonitor = MonitorSummary & { bars24h?: StatusBar[] };

/** The bars only move every half hour: a fresh list now and then is enough. */
const BARS_REFRESH_MS = 60_000;

const pad = (value: number) => String(value).padStart(2, '0');

function dayClock(at: number): string {
  const date = new Date(at);
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}. ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fullDateTime(at: number): string {
  const date = new Date(at);
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Last 24 h, oldest left. Below xl (Core: lg, too tight beside the sidebar) a line of its own under the row; on phones the last 12 h. */
function Bars({ bars, now }: { bars: StatusBar[]; now: number }) {
  return (
    <span className="flex items-end gap-px max-xl:order-last max-xl:basis-full" role="img" aria-label={barsLabel(bars)}>
      {bars.map((bar, index) => (
        <span key={bar.at} className={cx('h-5 w-1 shrink-0 rounded-sm', BAR_TONES[barTone(bar)], index < Math.floor(bars.length / 2) && 'max-sm:hidden')} data-tip={barTitle(bar, now)} />
      ))}
    </span>
  );
}

/** What Core shows under an opened row, plus the way to the full history. */
function RowDetail({ monitor }: { monitor: MonitorSummary }) {
  const { reconnects } = useMonitors();
  const now = useNow();
  const [detail, setDetail] = useState<MonitorDetail | null>(null);
  const [incidents, setIncidents] = useState<Incident[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([api.monitors.get(monitor.id, controller.signal), api.monitors.incidents(monitor.id, controller.signal)])
      .then(([loaded, list]) => {
        setDetail(loaded);
        setIncidents(list.slice(0, 5));
        setError(null);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    return () => controller.abort();
    // A new check brings new figures; lastCheckAt changes with every one.
  }, [monitor.id, monitor.lastCheckAt, reconnects]);

  if (error) return <div className="bg-gray-50 px-4 py-4 text-sm text-rose-700 dark:bg-gray-900/40 dark:text-rose-300">{error}</div>;
  if (!detail || !incidents) return <SkeletonRows rows={3} className="bg-gray-50 px-4 py-4 dark:bg-gray-900/40" />;

  const live = liveMonitor(detail, monitor);
  return (
    <div className="grid grid-cols-1 gap-4 bg-gray-50 px-4 py-4 text-sm md:grid-cols-2 dark:bg-gray-900/40">
      <div>
        <table className="w-full">
          <tbody>
            <Kv label="Status seit" value={fullDateTime(live.statusSince)} />
            <Kv label="Letzte Prüfung" value={live.lastCheckAt ? formatRelative(live.lastCheckAt, now) : 'noch nie'} />
            <Kv label="Meldung" value={live.lastMessage ?? '–'} />
            <Kv label="Verfügbarkeit" value={`24 h ${formatPercent(live.uptime24h)} · 7 T ${formatPercent(live.uptime7d)} · 30 T ${formatPercent(live.uptime30d)}`} />
            <Kv label="Ø Antwortzeit 24 h" value={formatLatency(live.avgLatency24hMs)} />
            <Kv label="Intervall" value={`${live.intervalSeconds} s, Zeitlimit ${live.timeoutSeconds} s, ${live.retries} Wiederholungen`} />
            {live.certExpiresAt !== null && <Kv label="Zertifikat bis" value={formatDate(live.certExpiresAt)} />}
            {live.pushUrl && <Kv label="Push-URL" value={live.pushUrl} mono />}
          </tbody>
        </table>
        <LinkButton href={monitorPath(monitor.id)} onClick={linkHandler(monitorPath(monitor.id))} color="gray" size="sm" className="mt-3">
          <Icon name="arrow-right" className="h-4 w-4" />
          Verlauf und Antwortzeiten
        </LinkButton>
      </div>
      <div>
        <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Letzte Vorfälle</div>
        {incidents.length === 0 ? (
          <div className="text-gray-500 dark:text-gray-400">Keine Vorfälle.</div>
        ) : (
          incidents.map((incident) => (
            <div key={incident.id} className="flex gap-3 py-1">
              <span className="shrink-0 font-mono text-xs leading-5 text-gray-500 dark:text-gray-400">{dayClock(incident.startedAt)}</span>
              <span className="min-w-0 break-words text-gray-700 dark:text-gray-200">
                {incident.cause}{' '}
                <span className="text-gray-500 dark:text-gray-400">– {incident.resolvedAt ? `behoben nach ${formatDuration(incident.resolvedAt - incident.startedAt)}` : 'läuft noch'}</span>
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function MonitorRow({ monitor, open, onToggle, onEdit, now }: { monitor: ListMonitor; open: boolean; onToggle: () => void; onEdit: () => void; now: number }) {
  const { upsert, remove } = useMonitors();
  const confirm = useConfirm();
  const notice = useNotice();
  const [busy, setBusy] = useState(false);
  const detailId = `monitor-${monitor.id}-detail`;

  const act = async (run: () => Promise<MonitorDetail>, done: string) => {
    if (busy) return;
    setBusy(true);
    try {
      upsert(await run());
      notice('success', done);
    } catch (cause) {
      notice('error', errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const onDelete = () =>
    confirm({
      title: `Monitor „${monitor.name}“ löschen?`,
      text: 'Verlauf und Vorfälle des Monitors gehen verloren.',
      button: 'Löschen',
      ok: async () => {
        try {
          await api.monitors.remove(monitor.id);
          remove(monitor.id);
          notice('success', 'Monitor gelöscht.');
        } catch (cause) {
          notice('error', errorMessage(cause));
        }
      },
    });

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          aria-controls={detailId}
          className="flex min-w-0 flex-1 items-center gap-3 rounded text-left max-sm:basis-full focus:outline-hidden focus-visible:ring-2 focus-visible:ring-cerulean-500"
        >
          <StatusBadge status={monitor.status} className="shrink-0" />
          <span className="min-w-0">
            <span className="block truncate font-DINPro-bold text-gray-900 dark:text-gray-100">{monitor.name}</span>
            <span className="block truncate font-mono text-xs text-gray-500 dark:text-gray-400">
              {TYPE_LABELS[monitor.type]} · {monitor.target}
            </span>
          </span>
        </button>
        {monitor.bars24h && <Bars bars={monitor.bars24h} now={now} />}
        {/* On phones the name takes the first line, figures and buttons the second. */}
        <span className="w-24 text-right text-sm text-gray-700 max-sm:w-auto max-sm:text-left dark:text-gray-200" data-tip="Verfügbarkeit 24 h">
          <span className="sr-only">Verfügbarkeit 24 h: </span>
          {formatPercent(monitor.uptime24h)}
        </span>
        <span className="w-20 text-right text-sm text-gray-500 max-sm:w-auto max-sm:text-left dark:text-gray-400" data-tip="Letzte Antwortzeit">
          <span className="sr-only">Letzte Antwortzeit: </span>
          {formatLatency(monitor.lastLatencyMs)}
        </span>
        <span className="flex shrink-0 gap-1 max-sm:ml-auto">
          {monitor.type !== 'push' && monitor.status !== 'paused' && (
            <IconButton title="Jetzt prüfen" icon="refresh" disabled={busy} onClick={() => void act(() => api.monitors.checkNow(monitor.id), 'Prüfung ausgeführt.')} />
          )}
          {monitor.status === 'paused' ? (
            <IconButton title="Fortsetzen" icon="play" disabled={busy} onClick={() => void act(() => api.monitors.resume(monitor.id), 'Monitor läuft wieder.')} />
          ) : (
            <IconButton title="Pausieren" icon="stop" disabled={busy} onClick={() => void act(() => api.monitors.pause(monitor.id), 'Monitor pausiert.')} />
          )}
          <IconButton title="Bearbeiten" icon="pencil" onClick={onEdit} />
          <IconButton title="Löschen" icon="trash" tone="rot" onClick={onDelete} />
        </span>
      </div>
      <div id={detailId}>{open && <RowDetail monitor={monitor} />}</div>
    </div>
  );
}

/** Rename, merge into another group or dissolve: what this interface has beyond Core. */
function GroupRenameDialog({ group, names, onClose }: { group: string; names: string[]; onClose: () => void }) {
  const { upsert } = useMonitors();
  const notice = useNotice();
  const [name, setName] = useState(group);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const trimmed = name.trim();
  const mergesInto = names.find((other) => other !== group && sameGroupName(other, trimmed));
  const help = trimmed === '' ? 'Die Monitore haben dann keine Gruppe mehr.' : mergesInto ? `Die Monitore kommen zur vorhandenen Gruppe „${mergesInto}“.` : 'Gilt für alle Monitore der Gruppe.';

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    if (trimmed === group) {
      onClose();
      return;
    }
    setSaving(true);
    setFieldError(null);
    setFormError(null);
    try {
      const result = await api.monitors.renameGroup({ from: group, to: name });
      for (const monitor of result.monitors) upsert(monitor);
      notice('success', result.group === '' ? 'Gruppe aufgelöst.' : mergesInto ? 'Gruppen zusammengeführt.' : 'Gruppe umbenannt.');
      onClose();
    } catch (cause) {
      const message = cause instanceof ApiFailure ? cause.fields.to : undefined;
      if (message) setFieldError(message);
      else if (!isDemoLocked(cause)) setFormError(errorMessage(cause));
      setSaving(false);
    }
  };

  return (
    <Modal title="Gruppe umbenennen" onClose={onClose} onSubmit={onSubmit} busy={saving} size="md" saveLabel={trimmed === '' ? 'Gruppe auflösen' : mergesInto ? 'Zusammenführen' : 'Umbenennen'}>
      <ErrorBanner message={formError} />
      <Field label="Name" help={help} error={fieldError} className="mt-4">
        {(ids) => (
          <TextInput
            id={ids.id}
            aria-describedby={ids.describedBy}
            invalid={ids.invalid}
            value={name}
            onChange={(event) => setName(event.target.value)}
            className="mt-1 w-full"
            autoComplete="off"
            onFocus={(event) => event.target.select()}
          />
        )}
      </Field>
    </Modal>
  );
}

type Editing = { monitor: MonitorDetail | null } | null;

export function MonitorsPage() {
  const { monitors, loadError, reload } = useMonitors();
  const notice = useNotice();
  const now = useNow();
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const opening = useRef(false);

  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void reload();
    }, BARS_REFRESH_MS);
    return () => clearInterval(timer);
  }, [reload]);

  const needle = search.trim().toLocaleLowerCase('de');
  const list = useMemo(() => (monitors ?? []) as ListMonitor[], [monitors]);
  const visible = useMemo(() => list.filter((monitor) => matchesSearch(monitor, needle)), [list, needle]);
  const sections = useMemo(() => buildSections(visible), [visible]);
  const names = useMemo(() => groupNames(list), [list]);

  const count = (status: MonitorSummary['status']) => list.filter((monitor) => monitor.status === status).length;
  const warn = count('warn');
  const paused = count('paused');
  const sub = `${list.length} Monitore · ${count('up')} online · ${count('down')} offline${warn > 0 ? ` · ${warn} mit Warnung` : ''}${paused > 0 ? ` · ${paused} pausiert` : ''}`;

  const edit = async (id: string) => {
    if (opening.current) return;
    opening.current = true;
    try {
      const detail = await api.monitors.get(id);
      setEditing({ monitor: liveMonitor(detail, list.find((monitor) => monitor.id === id) ?? null) });
    } catch (cause) {
      notice('error', errorMessage(cause));
    } finally {
      opening.current = false;
    }
  };

  return (
    <div>
      <PageHeader title="Monitore" sub={monitors ? sub : undefined}>
        <SearchInput value={search} onValue={setSearch} label="Monitore durchsuchen" className="w-full sm:w-56" />
        <Button onClick={() => setEditing({ monitor: null })}>
          <Icon name="plus" className="h-4 w-4" sw={2.2} />
          Monitor anlegen
        </Button>
      </PageHeader>

      {loadError && (
        <Callout title="PK95 Uptime antwortet nicht" tone="gelb" className="m-3">
          {loadError}
        </Callout>
      )}

      {editing && <MonitorFormDialog monitor={editing.monitor} onClose={() => setEditing(null)} />}
      {renaming !== null && <GroupRenameDialog group={renaming} names={names} onClose={() => setRenaming(null)} />}

      {monitors === null && !loadError && <SkeletonRows className="m-3" />}

      {monitors !== null && !loadError && visible.length === 0 && <EmptyState message={needle ? 'Kein Monitor passt zur Suche.' : 'Noch keine Monitore. Lege den ersten an.'} />}

      {sections.map((section) => (
        <div key={section.group || '\u0000'} className="m-3">
          {section.group !== '' && (
            <div className="mb-2 flex items-center gap-1 px-1">
              <span className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">{section.group}</span>
              <button
                type="button"
                onClick={() => setRenaming(section.group)}
                data-tip="Gruppe umbenennen"
                aria-label={`Gruppe „${section.group}“ umbenennen`}
                className="rounded p-1 text-gray-400 hover:bg-gray-200 hover:text-cerulean-600 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-cerulean-500 dark:hover:bg-gray-700 dark:hover:text-cerulean-400"
              >
                <Icon name="pencil" className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          <Panel polster="keins" className="divide-y divide-gray-100 dark:divide-gray-700">
            {section.monitors.map((monitor) => (
              <MonitorRow
                key={monitor.id}
                monitor={monitor as ListMonitor}
                now={now}
                open={expanded === monitor.id}
                onToggle={() => setExpanded((current) => (current === monitor.id ? null : monitor.id))}
                onEdit={() => void edit(monitor.id)}
              />
            ))}
          </Panel>
        </div>
      ))}
    </div>
  );
}
