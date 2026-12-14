import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import type { AuthState } from '../../../shared/api.ts';
import { Button, Callout, EmptyState, LinkButton, SkeletonRows } from '../kit/kit.tsx';
import { Shell, type NavItem } from '../kit/Layout.tsx';
import { ConfirmProvider, ToastProvider, useNotice } from '../kit/overlays.tsx';
import { ApiFailure, errorMessage, setCsrfToken, setDemoLockedHandler, setUnauthorizedHandler } from '../lib/http.ts';
import { api } from './api.ts';
import { LoginPage } from './Login.tsx';
import { ChannelsPage } from './pages/Channels.tsx';
import { MonitorDetailPage } from './pages/MonitorDetail.tsx';
import { MonitorsPage } from './pages/Monitors.tsx';
import { AccountPage } from './pages/Account.tsx';
import { SettingsPage } from './pages/Settings.tsx';
import { StatusPagesPage } from './pages/StatusPages.tsx';
import { consumePageFocus, linkHandler, navigate, useRoute, type Route } from './router.ts';
import { MonitorsProvider, useMonitors } from './store.tsx';

const AFTER_LOGIN = 'uptime-nach-anmeldung';

const TITLES: Record<Route['name'], string> = {
  monitors: 'Monitore',
  monitor: 'Monitor',
  channels: 'Benachrichtigungen',
  'status-pages': 'Statusseiten',
  'status-page': 'Statusseiten',
  settings: 'Einstellungen',
  account: 'Passkeys',
  login: 'Anmeldung',
  'not-found': 'Nicht gefunden',
};

function navItems(route: Route): NavItem[] {
  const item = (href: string, label: string, icon: NavItem['icon'], active: boolean): NavItem => ({ href, label, icon, active, onClick: linkHandler(href) });
  return [
    item('/', 'Monitore', 'signal', route.name === 'monitors' || route.name === 'monitor'),
    item('/status-pages', 'Statusseiten', 'globe', route.name === 'status-pages' || route.name === 'status-page'),
    item('/channels', 'Benachrichtigungen', 'bell', route.name === 'channels'),
    item('/settings', 'Einstellungen', 'cog', route.name === 'settings'),
  ];
}

/** The stream to the server broke: what is on screen may be old. */
function ConnectionNotice() {
  const { connectionLost } = useMonitors();
  if (!connectionLost) return null;
  return (
    <Callout tone="gelb" title="Keine Verbindung zum Server" className="m-3" role="status">
      Die Anzeige ist vielleicht nicht aktuell. PK95 Uptime verbindet sich von selbst wieder.
    </Callout>
  );
}

function Page({ route, auth, onLoggedOut }: { route: Route; auth: AuthState; onLoggedOut: () => void }) {
  switch (route.name) {
    case 'monitors':
      return <MonitorsPage />;
    case 'monitor':
      return <MonitorDetailPage key={route.id} id={route.id} />;
    case 'channels':
      return <ChannelsPage />;
    case 'status-pages':
      return <StatusPagesPage />;
    case 'status-page':
      return <StatusPagesPage editId={route.id} />;
    case 'settings':
      return <SettingsPage username={auth.username} onLoggedOut={onLoggedOut} />;
    case 'account':
      return <AccountPage />;
    default:
      return (
        <EmptyState message="Diese Seite gibt es nicht.">
          <LinkButton href="/" color="gray" onClick={linkHandler('/')}>
            Zu den Monitoren
          </LinkButton>
        </EmptyState>
      );
  }
}

function SignedIn({ auth, onLoggedOut }: { auth: AuthState; onLoggedOut: () => void }) {
  const route = useRoute();
  const notice = useNotice();

  // Demo mode: a locked action (403 "In der Demo nicht möglich.") always ends in a toast.
  useEffect(() => {
    setDemoLockedHandler((message) => notice('error', message));
    return () => setDemoLockedHandler(null);
  }, [notice]);

  // A route change moves keyboard focus to the title of the new page.
  useLayoutEffect(() => {
    if (!consumePageFocus()) return;
    let tries = 0;
    const focus = () => {
      const title = document.querySelector<HTMLElement>('main h1[data-page-title]');
      if (title) title.focus();
      else if (tries++ < 20) requestAnimationFrame(focus);
    };
    focus();
    window.scrollTo(0, 0);
  }, [route]);

  const logout = async () => {
    try {
      await api.auth.logout();
    } catch (cause) {
      if (!(cause instanceof ApiFailure && cause.status === 401)) {
        notice('error', errorMessage(cause));
        return;
      }
    }
    onLoggedOut();
  };

  return (
    <Shell
      nav={navItems(route)}
      user={auth.username ?? 'admin'}
      userLinks={[{ href: '/account', label: 'Passkeys', icon: 'key', onClick: linkHandler('/account') }]}
      version={auth.version}
      onLogout={() => void logout()}
      onHome={linkHandler('/')}
      demo={auth.demo}
    >
      <ConnectionNotice />
      <Page route={route} auth={auth} onLoggedOut={onLoggedOut} />
    </Shell>
  );
}

export default function AdminApp() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const route = useRoute();

  const load = useCallback(async () => {
    setError(null);
    try {
      const state = await api.auth.state();
      setCsrfToken(state.csrfToken);
      setAuth(state);
    } catch (cause) {
      if (cause instanceof ApiFailure && cause.status === 401) return;
      setError(errorMessage(cause));
    }
  }, []);

  const onSessionLost = useCallback(() => {
    setAuth((current) => (current ? { ...current, authenticated: false, username: null } : current));
  }, []);

  const onAuthenticated = useCallback((state: AuthState) => {
    if (state.csrfToken) setCsrfToken(state.csrfToken);
    setAuth((current) => ({ ...state, version: state.version ?? current?.version ?? '' }));
  }, []);

  useEffect(() => {
    void load();
    setUnauthorizedHandler(onSessionLost);
    return () => setUnauthorizedHandler(null);
  }, [load, onSessionLost]);

  // Signed out: the login page has its own address and brings you back afterwards.
  const signedOut = auth !== null && !auth.authenticated;
  useEffect(() => {
    if (!auth) return;
    if (signedOut && route.name !== 'login') {
      try {
        sessionStorage.setItem(AFTER_LOGIN, window.location.pathname);
      } catch {
        // Private mode: back to the start page instead.
      }
      navigate('/login', { replace: true, keepFocus: true });
    } else if (!signedOut && route.name === 'login') {
      let next = '/';
      try {
        next = sessionStorage.getItem(AFTER_LOGIN) ?? '/';
        sessionStorage.removeItem(AFTER_LOGIN);
      } catch {
        // Private mode.
      }
      navigate(next.startsWith('/') && !next.startsWith('//') && next !== '/login' ? next : '/', { replace: true });
    }
  }, [auth, signedOut, route.name]);

  useEffect(() => {
    document.title = `${TITLES[signedOut ? 'login' : route.name]} · PK95 Uptime`;
  }, [route.name, signedOut]);

  if (error) {
    return (
      <div className="mx-auto max-w-md p-6 pt-24">
        <Callout
          tone="gelb"
          title="PK95 Uptime antwortet nicht"
          actions={
            <Button color="gray" size="sm" onClick={() => void load()}>
              Erneut versuchen
            </Button>
          }
        >
          {error}
        </Callout>
      </div>
    );
  }

  if (!auth) return <SkeletonRows className="mx-auto max-w-3xl pt-20" />;

  if (!auth.authenticated) return <LoginPage setupRequired={auth.setupRequired} version={auth.version} demo={auth.demo} onAuthenticated={onAuthenticated} />;

  return (
    <ToastProvider>
      <ConfirmProvider>
        <MonitorsProvider onSessionLost={onSessionLost}>
          <SignedIn auth={auth} onLoggedOut={onSessionLost} />
        </MonitorsProvider>
      </ConfirmProvider>
    </ToastProvider>
  );
}
