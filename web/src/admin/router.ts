import { useSyncExternalStore, type MouseEvent } from 'react';

export type Route =
  | { name: 'monitors' }
  | { name: 'monitor'; id: string }
  | { name: 'channels' }
  | { name: 'status-pages' }
  | { name: 'status-page'; id: string }
  | { name: 'settings' }
  | { name: 'account' }
  | { name: 'login' }
  | { name: 'not-found' };

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener('popstate', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('popstate', listener);
  };
}

export function parseRoute(pathname: string): Route {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (path === '/') return { name: 'monitors' };
  if (path === '/channels') return { name: 'channels' };
  // The single page of before lived here.
  if (path === '/status-pages' || path === '/status-page') return { name: 'status-pages' };
  if (path === '/settings') return { name: 'settings' };
  if (path === '/account') return { name: 'account' };
  if (path === '/login') return { name: 'login' };
  const monitor = /^\/monitors\/([^/]+)$/.exec(path);
  if (monitor?.[1]) {
    try {
      return { name: 'monitor', id: decodeURIComponent(monitor[1]) };
    } catch {
      // A malformed escape cannot name any monitor.
      return { name: 'not-found' };
    }
  }
  const statusPage = /^\/status-pages\/([^/]+)$/.exec(path);
  if (statusPage?.[1]) {
    try {
      return { name: 'status-page', id: decodeURIComponent(statusPage[1]) };
    } catch {
      return { name: 'not-found' };
    }
  }
  return { name: 'not-found' };
}

export function monitorPath(id: string): string {
  return `/monitors/${encodeURIComponent(id)}`;
}

export function statusPagePath(id: string): string {
  return `/status-pages/${encodeURIComponent(id)}`;
}

let cachedPath = '';
let cachedRoute: Route = { name: 'monitors' };

function getRoute(): Route {
  const path = window.location.pathname;
  if (path !== cachedPath) {
    cachedPath = path;
    cachedRoute = parseRoute(path);
  }
  return cachedRoute;
}

export function useRoute(): Route {
  return useSyncExternalStore(subscribe, getRoute);
}

// A route change moves keyboard focus to the new page's title. The page that mounts for the new
// route picks this up, which also covers a detail that only appears after loading.
let pageFocusPending = false;

window.addEventListener('popstate', () => {
  pageFocusPending = true;
});

export function consumePageFocus(): boolean {
  const pending = pageFocusPending;
  pageFocusPending = false;
  return pending;
}

type NavigateOptions = { replace?: boolean; keepFocus?: boolean };

export function navigate(path: string, options: NavigateOptions = {}): void {
  if (path === window.location.pathname) return;
  pageFocusPending = !options.keepFocus;
  // `fromList` lets the back button pop history instead of stacking a new entry.
  const state = { fromList: window.location.pathname === '/' };
  if (options.replace) window.history.replaceState(window.history.state, '', path);
  else window.history.pushState(state, '', path);
  notify();
}

/** Back from a monitor detail to the list, along the same path it came. */
export function goBackToList(): void {
  const state = window.history.state as { fromList?: boolean } | null;
  if (state?.fromList) window.history.back();
  else navigate('/');
}

/** Click handler for plain <a href>: client-side navigation, except for modified clicks. */
export function linkHandler(path: string, after?: () => void, options?: NavigateOptions) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(path, options);
    after?.();
  };
}
