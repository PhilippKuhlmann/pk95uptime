// The page frame of PK95 Core's UI kit (ui-kit/templates/layout.html): top bar with menu, logo,
// theme toggle and user menu; the sidebar (collapsible on desktop, a drawer on phones); content.

import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Icon, type IconName } from './icons.tsx';
import { cx } from './kit.tsx';

export const APP_ID = 'uptime';
export const APP_NAME = 'Uptime';
export const LOGO = `/ui/logos/${APP_ID}.svg`;

function isDark(): boolean {
  return document.documentElement.classList.contains('dark');
}

/** The theme toggle: same key as PK95 Core ("color-theme"); theme.js applies it before drawing. */
export function ThemeToggle({ className = 'bar-btn' }: { className?: string }) {
  const [dark, setDark] = useState(isDark);
  const label = 'Zwischen hellem und dunklem Erscheinungsbild wechseln';
  return (
    <button
      id="theme-toggle"
      type="button"
      data-tip={label}
      aria-label={label}
      className={className}
      onClick={() => {
        const next = document.documentElement.classList.toggle('dark');
        try {
          localStorage.setItem('color-theme', next ? 'dark' : 'light');
        } catch {
          // Private mode: the choice lasts for this page only.
        }
        setDark(next);
      }}
    >
      <Icon name={dark ? 'sun' : 'moon'} />
    </button>
  );
}

/** Logo and name of the app, as in the top bar. */
export function Brand() {
  return (
    <span className="flex min-w-0 items-center gap-2 max-[360px]:gap-1.5">
      <img src={LOGO} alt="" width={32} height={32} className="h-8 w-8 shrink-0 max-[360px]:h-[26px] max-[360px]:w-[26px]" />
      <span className="truncate whitespace-nowrap font-CoconPro text-2xl leading-normal tracking-[-0.01em] text-chathams-blue-800 max-[720px]:text-lg max-[480px]:text-[17px] max-[360px]:text-[15px] dark:text-gray-100">
        <span className="max-[480px]:hidden">PK95 </span>
        {APP_NAME}
      </span>
    </span>
  );
}

export type NavItem = { href: string; label: string; icon: IconName; active: boolean; onClick?: (event: MouseEvent<HTMLAnchorElement>) => void };

function NavLink({ item, onNavigate }: { item: NavItem; onNavigate: () => void }) {
  return (
    <li>
      <a
        href={item.href}
        aria-current={item.active ? 'page' : undefined}
        onClick={(event) => {
          item.onClick?.(event);
          onNavigate();
        }}
        className={cx(
          'group flex items-center w-full rounded-lg font-medium transition-colors p-2 text-sm/normal',
          item.active
            ? 'bg-cerulean-50 text-cerulean-700 dark:bg-gray-700 dark:text-cerulean-400'
            : 'text-gray-700 hover:bg-gray-100 hover:text-cerulean-700 dark:text-gray-200 dark:hover:bg-gray-700/50 dark:hover:text-cerulean-400',
        )}
      >
        <Icon
          name={item.icon}
          className={cx(
            'w-5 h-5 shrink-0 transition-colors',
            item.active ? 'text-cerulean-600 dark:text-cerulean-500' : 'text-gray-400 group-hover:text-cerulean-600 dark:text-gray-500 dark:group-hover:text-cerulean-500',
          )}
        />
        <span className="flex-1 text-left truncate ml-3">{item.label}</span>
      </a>
    </li>
  );
}

export type MenuLink = { href: string; label: string; icon: IconName; onClick?: (event: MouseEvent<HTMLAnchorElement>) => void };

function UserMenu({ user, links, onLogout }: { user: string; links: MenuLink[]; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        data-tip={user}
        data-user-chip
        className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm/normal font-medium text-gray-700 transition-colors hover:bg-gray-100 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-cerulean-500 max-[480px]:px-1.5 dark:text-gray-200 dark:hover:bg-gray-700"
      >
        <span className="sr-only">Benutzermenü öffnen</span>
        <span className="grid h-[30px] w-[30px] shrink-0 place-items-center rounded-full bg-cerulean-100 text-[13px]/normal font-bold uppercase text-cerulean-700" aria-hidden="true">
          {user.slice(0, 2)}
        </span>
        <span className="max-w-40 truncate max-[720px]:hidden" aria-hidden="true">
          {user}
        </span>
      </button>
      {open && (
        <div className="absolute right-0 mt-2 z-50 min-w-56 rounded-lg border border-chathams-blue-200 bg-white text-base shadow-xl dark:border-gray-700 dark:bg-gray-800">
          <div className="border-b border-chathams-blue-100 px-4 py-3 dark:border-gray-700">
            <p className="truncate text-sm text-gray-900 dark:text-gray-100">Angemeldet als</p>
            <p className="mt-0.5 truncate font-mono text-xs text-gray-500 dark:text-gray-400">{user}</p>
          </div>
          {links.length > 0 && (
            <ul className="py-1">
              {links.map((link) => (
                <li key={link.href}>
                  <a
                    className="flex items-center gap-2.5 px-4 py-2 text-sm text-gray-700 transition-colors hover:bg-chathams-blue-50 hover:text-cerulean-700 dark:text-gray-300 dark:hover:bg-gray-700"
                    href={link.href}
                    onClick={(event) => {
                      setOpen(false);
                      link.onClick?.(event);
                    }}
                  >
                    <Icon name={link.icon} className="h-4 w-4 shrink-0 text-gray-400" />
                    {link.label}
                  </a>
                </li>
              ))}
            </ul>
          )}
          <div className="border-t border-chathams-blue-100 py-1 dark:border-gray-700">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onLogout();
              }}
              className="flex w-full items-center gap-2.5 px-4 py-2 text-sm transition-colors text-red-600 hover:bg-red-50 hover:text-red-700 dark:text-red-400 dark:hover:bg-red-900/30 dark:hover:text-red-300"
            >
              <Icon name="logout" className="h-4 w-4 shrink-0" />
              Abmelden
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

type ShellProps = {
  nav: NavItem[];
  user: string;
  /** Entries of the user menu above "Abmelden", e.g. "Passkeys". */
  userLinks?: MenuLink[];
  version: string;
  onLogout: () => void;
  onHome: (event: MouseEvent<HTMLAnchorElement>) => void;
  /** Demo mode: the demo banner above every page. */
  demo?: boolean;
  children: ReactNode;
};

function storedCollapsed(): boolean {
  try {
    return localStorage.getItem('menu-eingeklappt') === '1';
  } catch {
    return false;
  }
}

/** The block between PK95:DEMO in layout.html: on every page, only in demo mode. */
export function DemoBanner() {
  return (
    <div
      className="m-3 mb-0 flex items-center gap-2 rounded-lg border border-cerulean-200 bg-cerulean-50 px-3 py-2 text-sm text-cerulean-800 dark:border-cerulean-900 dark:bg-cerulean-950 dark:text-cerulean-200"
      role="note"
      data-demo-banner
    >
      <Icon name="info" className="h-4 w-4 shrink-0" />
      <span>
        <strong>Demo</strong>: Alle Daten sind Beispieldaten, nichts davon ist echt. Du kannst alles ansehen, Speichern und Ändern ist gesperrt.
      </span>
    </div>
  );
}

/** layout.html: the frame of every signed-in page. */
export function Shell({ nav, user, userLinks = [], version, onLogout, onHome, demo = false, children }: ShellProps) {
  const [collapsed, setCollapsed] = useState(storedCollapsed);
  const [mobileOpen, setMobileOpen] = useState(false);

  useEffect(() => {
    document.body.classList.toggle('overflow-hidden', mobileOpen);
    if (!mobileOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileOpen]);

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem('menu-eingeklappt', next ? '1' : '0');
    } catch {
      // Private mode.
    }
  };

  return (
    <>
      <nav className="fixed top-0 z-50 flex h-16 w-full items-center justify-between gap-3 border-b border-gray-200 bg-white pl-3 pr-5 max-[480px]:gap-1.5 max-[480px]:pl-1 max-[480px]:pr-1.5 dark:border-gray-700 dark:bg-gray-800">
        <div className="flex min-w-0 items-center gap-1">
          <button type="button" onClick={() => setMobileOpen(!mobileOpen)} aria-controls="logo-sidebar" aria-expanded={mobileOpen} className="bar-btn lg:hidden">
            <span className="sr-only">Seitenleiste öffnen</span>
            <Icon name="menu" />
          </button>
          <button type="button" onClick={toggleCollapsed} aria-expanded={!collapsed} data-tip={collapsed ? 'Menü ausklappen' : 'Menü einklappen'} className="bar-btn hidden lg:inline-flex">
            <span className="sr-only">Menü ein- oder ausklappen</span>
            <Icon name="menu" />
          </button>
          <a href="/" onClick={onHome} className="ml-2 flex min-w-0 max-[480px]:ml-0.5" aria-label={`PK95 ${APP_NAME} – Übersicht`}>
            <Brand />
          </a>
        </div>
        <div className="flex shrink-0 items-center gap-1 max-[480px]:gap-0">
          <ThemeToggle />
          <UserMenu user={user} links={userLinks} onLogout={onLogout} />
        </div>
      </nav>

      {mobileOpen && <div onClick={() => setMobileOpen(false)} className="bg-gray-900/50 dark:bg-gray-900/80 fixed inset-0 z-30 lg:hidden" aria-hidden="true" />}

      <aside
        id="logo-sidebar"
        className={cx(
          'fixed top-0 left-0 z-40 w-64 h-screen pt-20 transition-transform -translate-x-full text-gray-900 bg-white border-r border-gray-200 lg:translate-x-0 dark:bg-gray-800 dark:border-gray-700',
          collapsed && 'lg:-translate-x-full!',
          mobileOpen && 'translate-x-0!',
        )}
        aria-label="Seitenleiste"
      >
        <div className="flex justify-between flex-col h-full px-3 pb-4 overflow-y-auto bg-white dark:bg-gray-800">
          <ul className="space-y-1">
            {nav.map((item) => (
              <NavLink key={item.href} item={item} onNavigate={() => setMobileOpen(false)} />
            ))}
          </ul>
          <span className="mt-10 pt-3 text-center text-xs/normal text-gray-500 border-t border-gray-200 dark:border-gray-700 dark:text-gray-400">
            PK95 {APP_NAME} {version}
          </span>
        </div>
      </aside>

      <div className={cx('mt-16 lg:ml-64', collapsed && 'lg:ml-0!')} />

      <main className={cx('lg:ml-64 pb-10', collapsed && 'lg:ml-0!')}>
        {demo && <DemoBanner />}
        {children}
      </main>
    </>
  );
}
