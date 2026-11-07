import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { DeletedEvent, MonitorStatus, MonitorSummary } from '../../../shared/api.ts';
import { ApiFailure, errorMessage } from '../lib/http.ts';
import { api } from './api.ts';

export const STATUS_LABEL: Record<MonitorStatus, string> = {
  up: 'In Betrieb',
  warn: 'Warnung',
  down: 'Ausfall',
  pending: 'Ausstehend',
  paused: 'Pausiert',
};

const STATUS_ORDER: Record<MonitorStatus, number> = { down: 0, warn: 1, pending: 2, up: 3, paused: 4 };

/** Outages first, then warnings; alphabetical inside each group, so rows do not shuffle. */
export function sortMonitors(list: MonitorSummary[]): MonitorSummary[] {
  return [...list].sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name, 'de'),
  );
}

/** The status code is routine on a warning; what matters is what the message says after it. */
export function warnText(message: string): string {
  return message.replace(/^Statuscode \d+, /, '');
}

export function outageCountText(down: number): string {
  return down === 1 ? '1 Ausfall' : `${down} Ausfälle`;
}

/** tone is null when there is nothing to report on. parts must not break inside a part. */
export type Overall = { title: string; tone: MonitorStatus | null; parts: string[] };

export function overallState(list: MonitorSummary[]): Overall {
  const count = (status: MonitorStatus) => list.filter((monitor) => monitor.status === status).length;
  const down = count('down');
  const warn = count('warn');
  const paused = count('paused');
  const pending = count('pending');
  const total = list.length;

  const parts = [`${total} ${total === 1 ? 'Monitor' : 'Monitore'}`];
  if (paused > 0) parts.push(`${paused} pausiert`);
  if (pending > 0) parts.push(`${pending} ausstehend`);

  if (down > 0) return { title: outageCountText(down), tone: 'down', parts };
  if (warn > 0) return { title: warn === 1 ? '1 Warnung' : `${warn} Warnungen`, tone: 'warn', parts };
  if (total === 0) return { title: 'Keine Monitore', tone: null, parts: [] };
  if (paused === total) return { title: 'Alles pausiert', tone: 'paused', parts };
  if (pending > 0 && count('up') === 0) return { title: 'Wird geprüft', tone: 'pending', parts };
  return { title: 'Alles in Betrieb', tone: 'up', parts };
}

type MonitorsContextValue = {
  monitors: MonitorSummary[] | null;
  loadError: string | null;
  connectionLost: boolean;
  /** When the stream broke: what is on screen is the state of that moment. */
  staleSince: number | null;
  /** Increases after a reconnect, so open views can reload what they fetched themselves. */
  reconnects: number;
  reload: () => Promise<void>;
  upsert: (monitor: MonitorSummary) => void;
  remove: (id: string) => void;
};

const MonitorsContext = createContext<MonitorsContextValue | null>(null);

export function useMonitors(): MonitorsContextValue {
  const value = useContext(MonitorsContext);
  if (!value) throw new Error('useMonitors außerhalb des Providers');
  return value;
}

const LOST_GRACE_MS = 3000;
const MAX_RETRY_MS = 30_000;

export function MonitorsProvider({ children, onSessionLost }: { children: ReactNode; onSessionLost: () => void }) {
  const [byId, setById] = useState<Map<string, MonitorSummary> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  const [staleSince, setStaleSince] = useState<number | null>(null);
  const [reconnects, setReconnects] = useState(0);
  const [announcement, setAnnouncement] = useState('');
  const byIdRef = useRef<Map<string, MonitorSummary>>(new Map());

  const commit = useCallback((next: Map<string, MonitorSummary>) => {
    byIdRef.current = next;
    setById(next);
  }, []);

  const reload = useCallback(async () => {
    try {
      const list = await api.monitors.list();
      commit(new Map(list.map((monitor) => [monitor.id, monitor])));
      setLoadError(null);
    } catch (cause) {
      if (cause instanceof ApiFailure && cause.status === 401) return;
      setLoadError(errorMessage(cause));
    }
  }, [commit]);

  const upsert = useCallback(
    (monitor: MonitorSummary) => {
      const previous = byIdRef.current.get(monitor.id);
      if (previous && previous.status !== monitor.status) {
        setAnnouncement(`${monitor.name}: ${STATUS_LABEL[monitor.status]}`);
      }
      const next = new Map(byIdRef.current);
      // A detail payload carries extra fields; only the summary belongs in the list.
      next.set(monitor.id, { ...previous, ...monitor });
      commit(next);
    },
    [commit],
  );

  const remove = useCallback(
    (id: string) => {
      if (!byIdRef.current.has(id)) return;
      const next = new Map(byIdRef.current);
      next.delete(id);
      commit(next);
    },
    [commit],
  );

  useEffect(() => {
    void reload();

    let source: EventSource | null = null;
    let lostTimer: ReturnType<typeof setTimeout> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    let disturbed = false;
    let disturbedAt = 0;
    let stopped = false;

    const connect = () => {
      source = new EventSource('/api/events');
      source.onopen = () => {
        attempts = 0;
        if (lostTimer) clearTimeout(lostTimer);
        lostTimer = null;
        if (disturbed) {
          disturbed = false;
          setConnectionLost(false);
          setStaleSince(null);
          setReconnects((count) => count + 1);
          void reload();
        }
      };
      source.addEventListener('monitor', (event) => {
        upsert(JSON.parse((event as MessageEvent<string>).data) as MonitorSummary);
      });
      source.addEventListener('deleted', (event) => {
        remove((JSON.parse((event as MessageEvent<string>).data) as DeletedEvent).id);
      });
      source.onerror = () => {
        if (!disturbed) disturbedAt = Date.now();
        disturbed = true;
        lostTimer ??= setTimeout(() => {
          setStaleSince(disturbedAt);
          setConnectionLost(true);
        }, LOST_GRACE_MS);
        // CONNECTING means the browser retries by itself. CLOSED means it gave up, for example on a 401.
        if (source?.readyState !== EventSource.CLOSED) return;
        source.close();
        const delay = Math.min(MAX_RETRY_MS, 1000 * 2 ** attempts);
        attempts += 1;
        retryTimer = setTimeout(() => {
          void api.auth
            .state()
            .then((state) => {
              if (stopped) return;
              if (!state.authenticated) onSessionLost();
              else connect();
            })
            .catch(() => {
              if (!stopped) source?.onerror?.(new Event('error'));
            });
        }, delay);
      };
    };
    connect();

    return () => {
      stopped = true;
      source?.close();
      if (lostTimer) clearTimeout(lostTimer);
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [onSessionLost, reload, remove, upsert]);

  const monitors = useMemo(() => (byId ? sortMonitors([...byId.values()]) : null), [byId]);

  const value = useMemo(
    () => ({ monitors, loadError, connectionLost, staleSince, reconnects, reload, upsert, remove }),
    [monitors, loadError, connectionLost, staleSince, reconnects, reload, upsert, remove],
  );

  return (
    <MonitorsContext.Provider value={value}>
      {children}
      <div className="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>
    </MonitorsContext.Provider>
  );
}
