import { animate, motion, useMotionValue, useTransform, type AnimationPlaybackControls, type MotionValue } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import type { AuthState, MonitorDetail, MonitorSummary } from '../../../shared/api.ts';
import { ApiFailure, errorMessage, setUnauthorizedHandler } from '../lib/http.ts';
import { useIsNarrow, useReducedMotion } from '../lib/hooks.ts';
import { BootSkeleton } from '../ui/BootSkeleton.tsx';
import { api } from './api.ts';
import './admin.css';
import { AuthScreen } from './Auth.tsx';
import { ChannelsPage } from './Channels.tsx';
import { IconBell, IconGlobe, IconOffline, IconPerson, IconPulse } from './icons.tsx';
import { DetailSkeleton, MonitorDetailView } from './MonitorDetail.tsx';
import { MonitorSheet, type SheetState } from './MonitorSheet.tsx';
import { FADE, project, pushSample, releaseVelocity, rubberband, SPRING_DEFAULT, SPRING_FLICK, type Sample } from './motion.ts';
import { consumePageFocus, goBackToList, linkHandler, monitorPath, navigate, useRoute, type Route } from './router.ts';
import { SettingsPage } from './Settings.tsx';
import { capturePointer } from './Sheet.tsx';
import { MonitorSidebarContent } from './Sidebar.tsx';
import { StatusPageEditor, StatusPagesList } from './StatusPageAdmin.tsx';
import { StatusPageDraftProvider } from './statusPageDraft.tsx';
import { MonitorsProvider, outageCountText, useMonitors } from './store.tsx';
import { ErrorState, ToastProvider } from './ui.tsx';

const TABS = [
  { path: '/', label: 'Monitore', icon: <IconPulse size={22} />, match: (route: Route) => route.name === 'monitors' || route.name === 'monitor' },
  { path: '/channels', label: 'Mittei\u00ADlungen', icon: <IconBell size={22} />, match: (route: Route) => route.name === 'channels' },
  {
    path: '/status-pages',
    label: 'Status\u00ADseiten',
    icon: <IconGlobe size={22} />,
    match: (route: Route) => route.name === 'status-pages' || route.name === 'status-page',
  },
  { path: '/settings', label: 'Konto', icon: <IconPerson size={22} />, match: (route: Route) => route.name === 'settings' },
];

function TabBar({ route }: { route: Route }) {
  const reduced = useReducedMotion();
  const index = Math.max(
    0,
    TABS.findIndex((tab) => tab.match(route)),
  );
  const position = useMotionValue(index);
  const x = useTransform(position, (value) => `${value * 100}%`);

  useEffect(() => {
    if (reduced) {
      position.set(index);
      return;
    }
    const controls = animate(position, index, SPRING_DEFAULT);
    return () => controls.stop();
  }, [index, position, reduced]);

  return (
    <nav className="tabbar" aria-label="Hauptnavigation">
      <div className="tabbar-items" style={{ '--segments': TABS.length } as React.CSSProperties}>
        <motion.span className="tabbar-pill" style={{ x }} aria-hidden="true" />
        {TABS.map((tab) => {
          const active = tab.match(route);
          return (
            <a
              key={tab.path}
              href={tab.path}
              className={`tab pressable${active ? ' is-active' : ''}`}
              aria-current={active ? 'page' : undefined}
              onClick={linkHandler(tab.path)}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </a>
          );
        })}
      </div>
    </nav>
  );
}

const EDGE_HYSTERESIS = 10;

function ConnectionNotice() {
  const { connectionLost } = useMonitors();
  if (!connectionLost) return null;
  return (
    <div className="connection-notice fade-in" role="status">
      <IconOffline size={16} />
      <span>Keine Verbindung, Daten evtl. veraltet</span>
    </div>
  );
}

function EmptyDetail() {
  const { monitors } = useMonitors();
  const empty = monitors?.length === 0;
  // The last monitor was just deleted. There is no page title now, so focus goes to the next step.
  useLayoutEffect(() => {
    if (empty && consumePageFocus()) document.querySelector<HTMLElement>('.sidebar .placeholder .btn')?.focus();
  }, [empty]);
  if (!empty) return <DetailSkeleton onBack={null} />;
  return (
    <div className="page page-center">
      <div className="placeholder">
        <h2>Hier erscheinen die Details</h2>
        <p>Sobald du einen Monitor angelegt hast, siehst du hier seinen Verlauf und seine Vorfälle.</p>
      </div>
    </div>
  );
}

/**
 * The phone's navigation stack: the detail slides in from the right and leaves the same way.
 * A swipe from the left edge drags it back 1:1 and may be interrupted at any point.
 */
function PhoneStack({
  id,
  x,
  onEdit,
}: {
  id: string | null;
  x: MotionValue<number>;
  onEdit: (monitor: MonitorDetail, trigger: HTMLElement) => void;
}) {
  const reduced = useReducedMotion();
  const [shownId, setShownId] = useState<string | null>(id);
  if (id && id !== shownId) setShownId(id);
  const panelRef = useRef<HTMLDivElement>(null);
  const controls = useRef<AnimationPlaybackControls | null>(null);
  const handoff = useRef(0);
  const entered = useRef(false);
  const lastRowId = useRef<string | null>(id);
  const opacity = useMotionValue(1);

  const width = () => panelRef.current?.offsetWidth ?? window.innerWidth;

  useLayoutEffect(() => {
    controls.current?.stop();
    if (reduced) {
      x.set(0);
      if (id) {
        lastRowId.current = id;
        if (!entered.current) opacity.set(0);
        entered.current = true;
        controls.current = animate(opacity, 1, FADE);
      } else if (entered.current) {
        controls.current = animate(opacity, 0, {
          ...FADE,
          onComplete: () => {
            entered.current = false;
            setShownId(null);
          },
        });
      }
    } else if (id) {
      lastRowId.current = id;
      opacity.set(1);
      if (!entered.current) x.set(width());
      entered.current = true;
      controls.current = animate(x, 0, SPRING_DEFAULT);
    } else if (entered.current) {
      const velocity = handoff.current;
      handoff.current = 0;
      controls.current = animate(x, width(), {
        ...SPRING_DEFAULT,
        velocity,
        onComplete: () => {
          entered.current = false;
          setShownId(null);
        },
      });
    } else {
      x.set(width());
    }
    return () => controls.current?.stop();
  }, [id, opacity, reduced, x]);

  // The push moves focus to the page title (see Page). The pop returns it to the row, or to the
  // top of the list if that monitor was just deleted.
  useEffect(() => {
    if (id || !lastRowId.current) return;
    const row = document.querySelector<HTMLElement>(`[data-monitor-row="${CSS.escape(lastRowId.current)}"]`);
    (row ?? document.querySelector<HTMLElement>('[data-nav], .sidebar .placeholder .btn'))?.focus({ preventScroll: true });
  }, [id]);

  // offset stays null until the finger has shown it means a horizontal drag.
  const drag = useRef<{ startX: number; startY: number; offset: number | null; samples: Sample[] } | null>(null);

  const onEdgeDown = (event: PointerEvent<HTMLDivElement>) => {
    capturePointer(event);
    const samples: Sample[] = [];
    pushSample(samples, event.clientX, event.timeStamp);
    // A panel caught in flight is grabbed at once. One at rest waits for the direction.
    const inFlight = Math.abs(x.get()) > 0.5;
    if (inFlight) controls.current?.stop();
    drag.current = { startX: event.clientX, startY: event.clientY, offset: inFlight ? event.clientX - x.get() : null, samples };
  };
  const onEdgeMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (!active) return;
    pushSample(active.samples, event.clientX, event.timeStamp);
    if (active.offset === null) {
      const dx = Math.abs(event.clientX - active.startX);
      const dy = Math.abs(event.clientY - active.startY);
      if (dx <= EDGE_HYSTERESIS || dx <= dy) return;
      active.offset = event.clientX - x.get();
    }
    const raw = event.clientX - active.offset;
    x.set(raw < 0 ? -rubberband(-raw, width()) : raw);
  };
  const onEdgeUp = (event: PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    if (active.offset === null) return;
    const velocity = releaseVelocity(active.samples, event.timeStamp);
    const leaving = x.get() + project(velocity) > width() / 2;
    if (leaving && id) {
      handoff.current = velocity;
      goBackToList();
    } else if (leaving) {
      // Caught during the pop and thrown back out.
      controls.current = animate(x, width(), {
        ...SPRING_DEFAULT,
        velocity,
        onComplete: () => {
          entered.current = false;
          setShownId(null);
        },
      });
    } else {
      // Caught during the pop and pulled back: the route follows the gesture.
      if (!id && shownId) navigate(monitorPath(shownId));
      else controls.current = animate(x, 0, { ...(Math.abs(velocity) > 400 ? SPRING_FLICK : SPRING_DEFAULT), velocity });
    }
  };

  if (!shownId) return null;
  return (
    <motion.div ref={panelRef} className="stack-detail" style={{ x, opacity }}>
      <div
        className="stack-edge"
        aria-hidden="true"
        onPointerDown={onEdgeDown}
        onPointerMove={onEdgeMove}
        onPointerUp={onEdgeUp}
        onPointerCancel={onEdgeUp}
      />
      <MonitorDetailView key={shownId} id={shownId} onEdit={onEdit} />
    </motion.div>
  );
}

export const APP_NAME = 'PK95 Uptime';

const PAGE_TITLE: Partial<Record<Route['name'], string>> = {
  channels: 'Mitteilungen',
  'status-pages': 'Statusseiten',
  'status-page': 'Statusseite',
  settings: 'Konto',
  'not-found': 'Nicht gefunden',
};

/** "Mitteilungen · 4 Ausfälle · PK95 Uptime": where you are first, and any outage even in a background tab. */
function usePageTitle(route: Route, monitors: MonitorSummary[] | null): void {
  const down = monitors?.filter((monitor) => monitor.status === 'down').length ?? 0;
  const page = route.name === 'monitor' ? monitors?.find((monitor) => monitor.id === route.id)?.name : PAGE_TITLE[route.name];
  useEffect(() => {
    document.title = [page, down > 0 ? outageCountText(down) : null, APP_NAME].filter(Boolean).join(' · ');
  }, [page, down]);
  // A login screen left on a shared display must not keep reporting the outage count.
  useEffect(
    () => () => {
      document.title = APP_NAME;
    },
    [],
  );
}

function Shell({ auth, onLoggedOut }: { auth: AuthState; onLoggedOut: () => void }) {
  const route = useRoute();
  const narrow = useIsNarrow();
  const reduced = useReducedMotion();
  const { monitors, connectionLost } = useMonitors();
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const nextKey = useRef(1);
  const mainRef = useRef<HTMLElement>(null);
  // Only opening the app at "/" counts: a later redirect, such as after a delete, moves focus.
  const firstRedirect = useRef(true);
  if (route.name !== 'monitors') firstRedirect.current = false;

  usePageTitle(route, monitors);

  const stackX = useMotionValue(window.innerWidth);
  const narrowRef = useRef(narrow);
  narrowRef.current = narrow;
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  // The list drifts a little behind the pushed detail and dims under it, for depth.
  const listX = useTransform(stackX, (value) => (narrowRef.current && !reducedRef.current ? (value - window.innerWidth) * 0.28 : 0));
  const dimOpacity = useTransform(stackX, (value) => (narrowRef.current && !reducedRef.current ? 1 - Math.min(1, Math.max(0, value / window.innerWidth)) : 0));

  const openNew = useCallback((trigger: HTMLElement) => setSheet({ monitor: null, trigger, key: nextKey.current++ }), []);
  const openEdit = useCallback((monitor: MonitorDetail, trigger: HTMLElement) => setSheet({ monitor, trigger, key: nextKey.current++ }), []);

  const monitorId = route.name === 'monitor' ? route.id : null;
  const onMonitorsTab = route.name === 'monitors' || route.name === 'monitor';

  // On wide windows the list and detail show together, so "/" opens the top of the list:
  // outages come first, which puts the thing most worth looking at right there.
  useEffect(() => {
    if (narrow || route.name !== 'monitors' || !monitors) return;
    const first = monitors[0];
    // Opening the app leaves focus at the start of the document, for the skip link.
    if (first) navigate(monitorPath(first.id), { replace: true, keepFocus: firstRedirect.current });
    firstRedirect.current = false;
  }, [monitors, narrow, route.name]);

  // A deleted monitor must not stay open as a ghost.
  useEffect(() => {
    if (monitorId && monitors && !monitors.some((monitor) => monitor.id === monitorId)) {
      // Give a just-created monitor a moment: its detail page arrives before the list knows it.
      const timer = setTimeout(() => {
        navigate('/', { replace: true });
      }, 1500);
      return () => clearTimeout(timer);
    }
  }, [monitorId, monitors]);

  const showDetailOnWide = !narrow && onMonitorsTab;
  const showPage = !onMonitorsTab;

  const skipToContent = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    const main = mainRef.current;
    const target =
      main?.querySelector<HTMLElement>('h1[tabindex]') ??
      (narrow && route.name === 'monitors' ? document.querySelector<HTMLElement>('.sidebar [data-nav][tabindex="0"]') : null) ??
      main;
    target?.focus();
  };

  return (
    <div className={`shell${narrow ? ' is-narrow' : ''}${onMonitorsTab ? ' on-monitors' : ''}${connectionLost ? ' is-stale' : ''}`}>
      <a href="#main" className="skip-link" onClick={skipToContent}>
        Zum Inhalt springen
      </a>
      <motion.aside
        className="sidebar"
        style={{ x: listX }}
        hidden={narrow && !onMonitorsTab}
        inert={narrow && monitorId !== null}
        aria-label="Monitore"
      >
        <div className="sidebar-scroll">
          <MonitorSidebarContent selectedId={narrow ? null : monitorId} revealId={monitorId} onAdd={openNew} />
        </div>
        {narrow && <motion.div className="stack-dim" style={{ opacity: dimOpacity }} aria-hidden="true" />}
      </motion.aside>

      <TabBar route={route} />

      <main ref={mainRef} id="main" className="content" tabIndex={-1}>
        {showDetailOnWide &&
          (monitorId ? <MonitorDetailView key={monitorId} id={monitorId} onEdit={openEdit} /> : <EmptyDetail />)}
        {narrow && onMonitorsTab && <PhoneStack id={monitorId} x={stackX} onEdit={openEdit} />}
        {showPage && route.name === 'channels' && <ChannelsPage />}
        {showPage && route.name === 'status-pages' && <StatusPagesList />}
        {showPage && route.name === 'status-page' && <StatusPageEditor id={route.id} />}
        {showPage && route.name === 'settings' && <SettingsPage username={auth.username} onLoggedOut={onLoggedOut} />}
        {showPage && route.name === 'not-found' && (
          <div className="page page-center">
            <div className="placeholder">
              <h2>Diese Seite gibt es nicht</h2>
              <a href="/" className="btn btn-tinted" onClick={linkHandler('/')}>
                Zu den Monitoren
              </a>
            </div>
          </div>
        )}
      </main>

      <ConnectionNotice />
      <MonitorSheet state={sheet} onClose={() => setSheet(null)} onReopen={setSheet} />
    </div>
  );
}

export default function AdminApp() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setAuth(await api.auth.state());
    } catch (cause) {
      if (cause instanceof ApiFailure && cause.status === 401) return;
      setError(errorMessage(cause));
    }
  }, []);

  const onSessionLost = useCallback(() => {
    setAuth({ setupRequired: false, authenticated: false, username: null });
  }, []);

  useEffect(() => {
    void load();
    setUnauthorizedHandler(onSessionLost);
    return () => setUnauthorizedHandler(null);
  }, [load, onSessionLost]);

  if (error) {
    return (
      <div className="auth">
        <ErrorState message={error} onRetry={() => void load()} />
      </div>
    );
  }

  if (!auth) return <BootSkeleton />;

  if (!auth.authenticated) {
    return <AuthScreen setupRequired={auth.setupRequired} onAuthenticated={setAuth} />;
  }

  return (
    <ToastProvider>
      <MonitorsProvider onSessionLost={onSessionLost}>
        <StatusPageDraftProvider>
          <Shell auth={auth} onLoggedOut={onSessionLost} />
        </StatusPageDraftProvider>
      </MonitorsProvider>
    </ToastProvider>
  );
}
