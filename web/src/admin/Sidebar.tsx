import { motion } from 'motion/react';
import { Fragment, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import type { MonitorSummary } from '../../../shared/api.ts';
import { formatClock, formatLatency } from '../lib/format.ts';
import { useIsNarrow, useReducedMotion } from '../lib/hooks.ts';
import { thinTicks } from '../lib/ticks.ts';
import { StatusSymbol, statusTone } from '../ui/StatusSymbol.tsx';
import { IconPlus, IconPulse, IconSearch } from './icons.tsx';
import { SPRING_DEFAULT } from './motion.ts';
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
  onAdd: (trigger: HTMLElement) => void;
};

export function MonitorSidebarContent({ selectedId, onAdd }: Props) {
  const { monitors, loadError, reload, connectionLost, staleSince } = useMonitors();
  const [query, setQuery] = useState('');
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const narrow = useIsNarrow();

  const overall = monitors ? overallState(monitors) : null;
  const needle = query.trim().toLocaleLowerCase('de');
  const filtered = monitors?.filter(
    (monitor) => !needle || monitor.name.toLocaleLowerCase('de').includes(needle) || monitor.target.toLocaleLowerCase('de').includes(needle),
  );

  // The list is one tab stop, so the keyboard reaches the detail without passing every row.
  const tabStopId = filtered?.find((monitor) => monitor.id === selectedId)?.id ?? filtered?.find((monitor) => monitor.id === focusedId)?.id ?? filtered?.[0]?.id;

  // A deep link can select a row far down the list. A live re-sort must not move the scroll position.
  const listReady = monitors !== null;
  useEffect(() => {
    if (!selectedId || !listReady) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-monitor-row="${CSS.escape(selectedId)}"]`);
    const scroller = row?.closest<HTMLElement>('.sidebar-scroll');
    if (!row || !scroller) return;
    // The search field and title stay stuck on top. Their height follows the text and the summary.
    scroller.style.scrollPaddingTop = `${scroller.querySelector<HTMLElement>('.sidebar-head')?.offsetHeight ?? 0}px`;
    row.scrollIntoView({ block: 'nearest' });
  }, [selectedId, listReady]);

  const noHits = Boolean(filtered && monitors && monitors.length > 0 && filtered.length === 0);

  const onListKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const rows = [...(listRef.current?.querySelectorAll<HTMLAnchorElement>('a') ?? [])];
    const index = rows.indexOf(document.activeElement as HTMLAnchorElement);
    const targets: Record<string, number> = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: rows.length - 1 };
    const target = targets[event.key];
    const next = target === undefined ? undefined : rows[target];
    if (!next) return;
    event.preventDefault();
    next.focus();
    // Side by side the detail follows the selection. On a phone it would cover the list.
    if (!narrow) navigate(next.getAttribute('href') ?? '/', { keepFocus: true });
  };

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

      {filtered && filtered.length > 0 && (
        <ul ref={listRef} className="monitor-list" onKeyDown={onListKeyDown} aria-label="Monitore">
          {filtered.map((monitor) => (
            <Row key={monitor.id} monitor={monitor} selected={monitor.id === selectedId} tabStop={monitor.id === tabStopId} narrow={narrow} onFocus={() => setFocusedId(monitor.id)} />
          ))}
        </ul>
      )}
    </>
  );
}
