import { AnimatePresence, motion } from 'motion/react';
import { Fragment, useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent } from 'react';
import type { MonitorSummary } from '../../../shared/api.ts';
import { formatClock, formatLatency } from '../lib/format.ts';
import {
  buildSections,
  collapsedAfterRename,
  groupNames,
  hasGroups,
  headerKey,
  matchesSearch,
  navKeys,
  NO_GROUP_LABEL,
  outlineStep,
  parseCollapsed,
  rovingStop,
  rowKey,
  sectionAlerts,
  type Section,
} from '../lib/groups.ts';
import { useIsNarrow, useReducedMotion } from '../lib/hooks.ts';
import { thinTicks } from '../lib/ticks.ts';
import { StatusSymbol, statusTone } from '../ui/StatusSymbol.tsx';
import { GroupRenameDialog, type RenameTarget } from './GroupRename.tsx';
import { IconChevronDown, IconPencil, IconPlus, IconPulse, IconSearch } from './icons.tsx';
import { FADE, SPRING_DEFAULT, SPRING_FAST } from './motion.ts';
import { linkHandler, monitorPath, navigate } from './router.ts';
import { overallState, STATUS_LABEL, useMonitors, warnText } from './store.tsx';
import { ErrorState } from './ui.tsx';

function Sparkline({ values, width = 56, height = 22 }: { values: (number | null)[]; width?: number; height?: number }) {
  if (values.length < 2) return null;
  const measured = values.filter((value): value is number => value !== null);
  const max = Math.max(1, ...measured);
  const min = Math.min(max, ...measured);
  const span = Math.max(max - min, max * 0.25, 1);
  const step = width / Math.max(1, values.length - 1);
  const pad = 2;
  const y = (value: number) => pad + (height - pad * 2 - 3) * (1 - (value - min) / span);

  let path = '';
  let penDown = false;
  const failures: number[] = [];
  values.forEach((value, index) => {
    const x = index * step;
    if (value === null) {
      failures.push(x);
      penDown = false;
      return;
    }
    path += `${penDown ? 'L' : 'M'}${x.toFixed(1)} ${y(value).toFixed(1)}`;
    penDown = true;
  });

  return (
    <svg className="sparkline" width={`${width / 16}rem`} height={`${height / 16}rem`} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <path d={path} className="sparkline-line" />
      {thinTicks(failures, 4).map((x) => (
        <rect key={x} x={x - 1} y={height - 6} width={2} height={6} rx={1} className="sparkline-failure" />
      ))}
    </svg>
  );
}

function rowDetail(monitor: MonitorSummary): string {
  if (monitor.status === 'paused') return 'Pausiert';
  if (monitor.status === 'pending' && monitor.retrying === 0) return 'Wartet auf das erste Ergebnis';
  if (monitor.retrying > 0) return `Versuch ${monitor.retrying} fehlgeschlagen`;
  // The expected range is for the detail page; here it only breaks the line.
  if (monitor.status === 'down') return monitor.lastMessage?.replace(/, erwartet .*$/, '') ?? STATUS_LABEL.down;
  if (monitor.status === 'warn') return monitor.lastMessage ? warnText(monitor.lastMessage) : STATUS_LABEL.warn;
  return monitor.lastLatencyMs === null ? STATUS_LABEL[monitor.status] : `${STATUS_LABEL[monitor.status]} · ${formatLatency(monitor.lastLatencyMs)}`;
}

function Row({ monitor, selected, tabStop, narrow, onFocus }: { monitor: MonitorSummary; selected: boolean; tabStop: boolean; narrow: boolean; onFocus: () => void }) {
  const reduced = useReducedMotion();
  const path = monitorPath(monitor.id);
  const detail = rowDetail(monitor);
  return (
    <motion.li layout={reduced ? false : 'position'} transition={SPRING_DEFAULT}>
      <a
        href={path}
        className={`monitor-row pressable${selected ? ' is-selected' : ''}`}
        aria-current={selected ? 'page' : undefined}
        data-monitor-row={monitor.id}
        data-nav={rowKey(monitor.id)}
        tabIndex={tabStop ? 0 : -1}
        onFocus={onFocus}
        // Enter moves on to the detail. A mouse click stays in the list, where the arrow keys work.
        onClick={(event: MouseEvent<HTMLAnchorElement>) => linkHandler(path, undefined, { keepFocus: !narrow && event.detail > 0 })(event)}
      >
        <StatusSymbol status={monitor.status} size={20} />
        <span className="monitor-row-text">
          <span className="monitor-row-name" title={monitor.name}>
            {monitor.name}
          </span>
          <span className={`monitor-row-detail ${statusTone(monitor.status)}${monitor.status === 'down' || monitor.status === 'warn' ? ' is-alert' : ''}`} title={detail}>
            {detail}
          </span>
        </span>
        <Sparkline values={monitor.sparkline} />
      </a>
    </motion.li>
  );
}

const COLLAPSED_KEY = 'uptime.sidebar.collapsed';

function readCollapsed(): Set<string> {
  try {
    return parseCollapsed(window.localStorage.getItem(COLLAPSED_KEY));
  } catch {
    return new Set();
  }
}

/** From what is stored now rather than from this tab's state, so another tab's choices stay. */
function storeCollapsed(change: (stored: Set<string>) => Set<string>): void {
  try {
    window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...change(readCollapsed())]));
  } catch {
    // Without storage the state simply lasts until the page is reloaded.
  }
}

/** Fades out fast, so the sections below can slide over it without the text ever mixing. */
const SECTION_EXIT = { opacity: 0, transition: { duration: 0.12, ease: 'linear' } } as const;

function MonitorSection({
  section,
  open,
  searching,
  stop,
  selectedId,
  narrow,
  onToggle,
  onRename,
  onHeaderFocus,
  onRowFocus,
}: {
  section: Section;
  open: boolean;
  searching: boolean;
  stop: string | undefined;
  selectedId: string | null;
  narrow: boolean;
  onToggle: (group: string, button: HTMLButtonElement) => void;
  onRename: (group: string, button: HTMLButtonElement) => void;
  onHeaderFocus: (group: string) => void;
  onRowFocus: (id: string) => void;
}) {
  const reduced = useReducedMotion();
  const rowsId = useId();
  const { group, monitors } = section;
  const label = group || NO_GROUP_LABEL;
  const key = headerKey(group);
  const stopHere = stop === key ? 0 : -1;
  // The detail still shows this monitor, so the header says where it went.
  const holdsSelection = !open && monitors.some((monitor) => monitor.id === selectedId);
  return (
    // The rows of a closing section leave the flow at once. The sections below are opaque and painted
    // later, so they slide over those rows, and on opening uncover the new ones.
    <motion.li className="monitor-section" layout={reduced ? false : 'position'} transition={SPRING_DEFAULT}>
      <div className="section-head">
        <h2 className="section-heading">
          <button
            type="button"
            className={`section-toggle pressable${holdsSelection ? ' is-selected-within' : ''}`}
            aria-expanded={open}
            aria-current={holdsSelection ? 'true' : undefined}
            aria-controls={open ? rowsId : undefined}
            aria-disabled={searching || undefined}
            data-nav={key}
            data-section-toggle={group}
            tabIndex={stopHere}
            onFocus={() => onHeaderFocus(group)}
            onClick={(event) => onToggle(group, event.currentTarget)}
          >
            <motion.span className="section-chevron" initial={false} animate={{ rotate: open ? 0 : -90 }} transition={reduced ? { duration: 0 } : SPRING_FAST}>
              <IconChevronDown size={14} />
            </motion.span>
            <span className="section-title">
              <span className="section-label">
                <span className="section-name" title={label}>
                  {label}
                </span>
                <span className="section-count tabular">
                  {monitors.length}
                  <span className="sr-only"> {monitors.length === 1 ? 'Monitor' : 'Monitore'}</span>
                </span>
              </span>
              {sectionAlerts(monitors).map((alert) => (
                <span key={alert.status} className={`section-alert tabular ${statusTone(alert.status)}`}>
                  <StatusSymbol status={alert.status} size={14} />
                  {alert.text}
                </span>
              ))}
            </span>
          </button>
        </h2>
        {group !== '' && !searching && (
          <button
            type="button"
            className="section-rename pressable"
            aria-label={`Gruppe ${group} umbenennen`}
            title="Umbenennen"
            data-nav-owner={key}
            tabIndex={stopHere}
            onFocus={() => onHeaderFocus(group)}
            onClick={(event) => onRename(group, event.currentTarget)}
          >
            <IconPencil size={14} />
          </button>
        )}
      </div>
      <AnimatePresence initial={false} mode="popLayout">
        {open && (
          <motion.ul key="rows" id={rowsId} className="monitor-list" aria-label={label} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={reduced ? undefined : SECTION_EXIT} transition={FADE}>
            {monitors.map((monitor) => (
              <Row key={monitor.id} monitor={monitor} selected={monitor.id === selectedId} tabStop={stop === rowKey(monitor.id)} narrow={narrow} onFocus={() => onRowFocus(monitor.id)} />
            ))}
          </motion.ul>
        )}
      </AnimatePresence>
    </motion.li>
  );
}

function ListSkeleton() {
  return (
    <div className="monitor-skeleton" aria-busy="true">
      <span className="sr-only">Monitore werden geladen</span>
      {[0, 1, 2, 3, 4].map((key) => (
        <div className="monitor-skeleton-row" key={key}>
          <span className="skeleton" style={{ width: 20, height: 20, borderRadius: '50%' }} />
          <span className="monitor-skeleton-text">
            <span className="skeleton" style={{ width: `${70 - key * 8}%`, height: '0.875rem' }} />
            <span className="skeleton" style={{ width: `${45 - key * 4}%`, height: '0.75rem' }} />
          </span>
        </div>
      ))}
    </div>
  );
}

type Props = {
  selectedId: string | null;
  /** The monitor open right now, also on a phone, where it covers the list. Its group opens. */
  revealId: string | null;
  onAdd: (trigger: HTMLElement) => void;
};

export function MonitorSidebarContent({ selectedId, revealId, onAdd }: Props) {
  const { monitors, loadError, reload, connectionLost, staleSince } = useMonitors();
  const [query, setQuery] = useState('');
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [focusedHeader, setFocusedHeader] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [renaming, setRenaming] = useState<RenameTarget | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const pendingFocus = useRef<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const narrow = useIsNarrow();

  const overall = monitors ? overallState(monitors) : null;
  const needle = query.trim().toLocaleLowerCase('de');
  const searching = needle !== '';
  const filtered = monitors?.filter((monitor) => matchesSearch(monitor, needle));
  const sections = monitors && filtered && hasGroups(monitors) ? buildSections(filtered) : null;

  // Opens in the same commit as the selection, so the row is there for the scroll below. Only a
  // new selection or group does this: the group can be closed again, and that choice stays stored.
  // A search leaves it all alone, so walking through the hits does not open every group on the way.
  const reveal = monitors?.find((monitor) => monitor.id === revealId);
  const revealKey = reveal ? `${reveal.id}\n${reveal.group}` : null;
  if (!searching && revealKey !== revealed) {
    setRevealed(revealKey);
    if (reveal && collapsed.has(reveal.group)) {
      const next = new Set(collapsed);
      next.delete(reveal.group);
      setCollapsed(next);
    }
  }

  const keys = sections ? navKeys(sections, collapsed, searching) : (filtered ?? []).map((monitor) => rowKey(monitor.id));
  const selected = monitors?.find((monitor) => monitor.id === selectedId);
  // The list is one tab stop, so the keyboard reaches the detail without passing every row.
  const stop = rovingStop(keys, { focusedHeader, selectedId, selectedGroup: selected ? selected.group : null, focusedRowId: focusedId });

  // A deep link can select a row far down the list, and a move to another group takes it there. A
  // live re-sort must not move the scroll position.
  const listReady = monitors !== null;
  const selectedGroup = selected?.group;
  useEffect(() => {
    if (!selectedId || !listReady) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-monitor-row="${CSS.escape(selectedId)}"]`);
    const scroller = row?.closest<HTMLElement>('.sidebar-scroll');
    if (!row || !scroller) return;
    // The search field and title stay stuck on top. Their height follows the text and the summary.
    scroller.style.scrollPaddingTop = `${scroller.querySelector<HTMLElement>('.sidebar-head')?.offsetHeight ?? 0}px`;
    row.scrollIntoView({ block: 'nearest' });
  }, [selectedId, selectedGroup, listReady]);

  const noHits = Boolean(filtered && monitors && monitors.length > 0 && filtered.length === 0);

  const focusFirstOf = (selector: string) => listRef.current?.querySelector<HTMLElement>(selector);

  const onListKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    // These belong to the browser and the system, Alt+Left is "back".
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const active = document.activeElement as HTMLElement | null;
    const current = active?.dataset.nav ?? active?.dataset.navOwner ?? '';
    if (sections && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      const step = outlineStep(event.key, current, sections, collapsed, searching);
      if (!step) return;
      event.preventDefault();
      const header = focusFirstOf(`[data-nav="${CSS.escape(step.kind === 'focus' ? step.key : headerKey(step.group))}"]`);
      if (!(header instanceof HTMLButtonElement)) return;
      if (step.kind === 'focus') header.focus();
      else toggleGroup(step.group, header);
      return;
    }
    const index = keys.indexOf(current);
    const targets: Record<string, number> = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: keys.length - 1 };
    const target = targets[event.key];
    const key = target === undefined ? undefined : keys[target];
    const next = key === undefined ? null : focusFirstOf(`[data-nav="${CSS.escape(key)}"]`);
    if (!next) return;
    event.preventDefault();
    next.focus();
    // Side by side the detail follows the selection. On a phone it would cover the list.
    if (!narrow && next.dataset.monitorRow) navigate(next.getAttribute('href') ?? '/', { keepFocus: true });
  };

  // Leaving the list hands the tab stop back to the selection.
  const onListBlur = (event: FocusEvent<HTMLUListElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setFocusedHeader(null);
  };

  const toggleGroup = (group: string, button: HTMLButtonElement) => {
    if (searching) return;
    const closing = !collapsed.has(group);
    // A click does not focus a button in every browser, and focus must not leave with its row.
    if (closing && button.closest('.monitor-section')?.contains(document.activeElement)) button.focus({ preventScroll: true });
    const apply = (current: ReadonlySet<string>) => {
      const next = new Set(current);
      if (closing) next.add(group);
      else next.delete(group);
      return next;
    };
    setCollapsed(apply(collapsed));
    storeCollapsed(apply);
  };

  const onRenamed = (from: string, to: string, targetExisted: boolean) => {
    const apply = (current: ReadonlySet<string>) => collapsedAfterRename(current, from, to, targetExisted);
    setCollapsed(apply(collapsed));
    storeCollapsed(apply);
    setRenaming(null);
    pendingFocus.current = to;
  };

  // The button that opened the dialog can be gone with the old name. By now the commit has closed
  // the dialog, so the page is no longer inert, and the renamed section is there.
  useEffect(() => {
    if (renaming || pendingFocus.current === null) return;
    const to = pendingFocus.current;
    pendingFocus.current = null;
    (focusFirstOf(`[data-section-toggle="${CSS.escape(to)}"]`) ?? focusFirstOf('[data-nav][tabindex="0"]'))?.focus();
  }, [renaming]);

  return (
    <>
      <div className="sidebar-head">
        <div className="edge-material" aria-hidden="true" />
        <div className="sidebar-title-row">
          <div className={`sidebar-overall${connectionLost ? ' is-stale' : ''}`}>
            {overall ? (
              <>
                <h1>
                  {connectionLost ? <StatusSymbol status="pending" size={24} /> : overall.tone && <StatusSymbol status={overall.tone} size={24} />}
                  <span>{overall.title}</span>
                </h1>
                {connectionLost && staleSince !== null ? (
                  <p className="tabular">Stand von {formatClock(staleSince)}, keine Verbindung</p>
                ) : (
                  overall.parts.length > 0 && (
                    <p className="tabular">
                      {overall.parts.map((part, index) => (
                        // The separator stays outside, so the line may wrap between parts but not inside one.
                        <Fragment key={part}>
                          <span>{part}</span>
                          {index < overall.parts.length - 1 && ' · '}
                        </Fragment>
                      ))}
                    </p>
                  )
                )}
              </>
            ) : loadError ? (
              <h1>Monitore</h1>
            ) : (
              <>
                <span className="skeleton" style={{ width: '11rem', height: '1.75rem' }} />
                <span className="skeleton" style={{ width: '7rem', height: '0.875rem', marginTop: '0.375rem' }} />
              </>
            )}
          </div>
          <button type="button" className="btn btn-icon btn-tinted pressable" aria-label="Neuer Monitor" title="Neuer Monitor" onClick={(event) => onAdd(event.currentTarget)}>
            <IconPlus size={20} />
          </button>
        </div>
        {monitors && monitors.length > 0 && (
          <div className="search">
            <IconSearch size={16} />
            <input
              ref={searchRef}
              type="search"
              name="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Suchen"
              aria-label="Monitore suchen"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
        )}
      </div>

      {loadError && !monitors && <ErrorState message={loadError} onRetry={() => void reload()} />}
      {!loadError && !monitors && <ListSkeleton />}

      {monitors && monitors.length === 0 && (
        <div className="placeholder">
          <IconPulse size={32} className="placeholder-icon" />
          <h2>Noch nichts zu überwachen</h2>
          <p>Lege deinen ersten Monitor an, zum Beispiel für deine Website.</p>
          <button type="button" className="btn btn-primary" onClick={(event) => onAdd(event.currentTarget)}>
            Monitor hinzufügen
          </button>
        </div>
      )}

      {/* Mounted before it has anything to say, or a screen reader would not announce the text. */}
      {monitors && monitors.length > 0 && (
        <div className={noHits ? 'placeholder' : undefined}>
          <p role="status">{noHits && `Keine Treffer für „${query.trim()}“.`}</p>
          {noHits && (
            <button
              type="button"
              className="btn btn-tinted"
              onClick={() => {
                searchRef.current?.focus();
                setQuery('');
              }}
            >
              Suche löschen
            </button>
          )}
        </div>
      )}

      {filtered && filtered.length > 0 && !sections && (
        <ul ref={listRef} className="monitor-list" onKeyDown={onListKeyDown} aria-label="Monitore">
          {filtered.map((monitor) => (
            <Row key={monitor.id} monitor={monitor} selected={monitor.id === selectedId} tabStop={stop === rowKey(monitor.id)} narrow={narrow} onFocus={() => setFocusedId(monitor.id)} />
          ))}
        </ul>
      )}

      {sections && sections.length > 0 && (
        <ul ref={listRef} className="monitor-sections" onKeyDown={onListKeyDown} onBlur={onListBlur} aria-label="Monitore">
          {sections.map((section) => (
            <MonitorSection
              key={headerKey(section.group)}
              section={section}
              open={searching || !collapsed.has(section.group)}
              searching={searching}
              stop={stop}
              selectedId={selectedId}
              narrow={narrow}
              onToggle={toggleGroup}
              onRename={(group, trigger) => setRenaming({ group, trigger })}
              onHeaderFocus={setFocusedHeader}
              onRowFocus={(id) => {
                setFocusedHeader(null);
                setFocusedId(id);
              }}
            />
          ))}
        </ul>
      )}

      <GroupRenameDialog target={renaming} names={groupNames(monitors ?? [])} onClose={() => setRenaming(null)} onRenamed={onRenamed} />
    </>
  );
}
