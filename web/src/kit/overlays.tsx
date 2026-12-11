// Form dialog, confirm dialog and toasts of PK95 Core's UI kit (x-modal, the confirm store and the
// toasts of layout.html), with the behaviour of pk95.js: focus into the first field, Tab stays
// inside, Esc and the backdrop ask before throwing changes away, the page does not scroll behind.

import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Icon } from './icons.tsx';
import { Button, cx } from './kit.tsx';

// ── Confirm ─────────────────────────────────────────────────────────────

export type ConfirmOptions = {
  title: string;
  text?: string;
  /** Label of the confirm button. */
  button?: string;
  tone?: 'red' | 'blue';
  ok: () => void;
};

type ConfirmState = ConfirmOptions & { from: Element | null };

const ConfirmContext = createContext<{ ask: (options: ConfirmOptions) => void; isOpen: () => boolean } | null>(null);

/** $store.confirm.ask() of the kit. */
export function useConfirm(): (options: ConfirmOptions) => void {
  const context = useContext(ConfirmContext);
  if (!context) throw new Error('useConfirm außerhalb des ConfirmProvider');
  return context.ask;
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ConfirmState | null>(null);
  const openRef = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  const ask = useCallback((options: ConfirmOptions) => {
    openRef.current = true;
    setState({ ...options, from: document.activeElement });
  }, []);

  const close = useCallback((confirmed: boolean) => {
    setState((current) => {
      if (!current) return null;
      openRef.current = false;
      if (confirmed) setTimeout(current.ok, 0);
      // Back to where the question came from (a button, or a field of an open form dialog).
      else if (current.from instanceof HTMLElement && current.from.isConnected) {
        const from = current.from;
        setTimeout(() => from.focus(), 0);
      }
      return null;
    });
  }, []);

  useEffect(() => {
    if (!state) return;
    const timer = setTimeout(() => cancelRef.current?.focus(), 30);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [state, close]);

  const value = useMemo(() => ({ ask, isOpen: () => openRef.current }), [ask]);
  const blue = state?.tone === 'blue';

  return (
    <ConfirmContext.Provider value={value}>
      {children}
      {state && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
          <div onClick={() => close(false)} aria-hidden="true" className="absolute inset-0 bg-gray-900/60 dark:bg-black/70" />
          <div role="alertdialog" aria-modal="true" aria-labelledby={titleId} className="relative w-full max-w-md rounded-lg border border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-800">
            <div className="flex gap-4 p-6">
              <span
                className={cx(
                  'flex h-10 w-10 shrink-0 items-center justify-center rounded-full',
                  blue ? 'bg-cerulean-100 text-cerulean-600 dark:bg-cerulean-900 dark:text-cerulean-300' : 'bg-red-100 text-red-600 dark:bg-red-900 dark:text-red-400',
                )}
                aria-hidden="true"
              >
                <Icon name={blue ? 'refresh' : 'trash'} className="h-5 w-5" />
              </span>
              <div className="min-w-0 flex-1">
                <h2 id={titleId} className="font-DINPro-bold text-gray-900 dark:text-gray-100">
                  {state.title}
                </h2>
                {state.text && <p className="mt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400">{state.text}</p>}
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-gray-200 px-6 py-4 dark:border-gray-700">
              <Button ref={cancelRef} color="gray" id="confirm-cancel" onClick={() => close(false)}>
                Abbrechen
              </Button>
              <Button color={blue ? 'blue' : 'red'} onClick={() => close(true)}>
                {state.button ?? 'Bestätigen'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </ConfirmContext.Provider>
  );
}

// ── Toasts ──────────────────────────────────────────────────────────────

type Notice = (kind: 'success' | 'error', text: string) => void;

const NoticeContext = createContext<Notice | null>(null);

/** pk95.notice() of the kit: success hides after 4 s, an error stays until closed. */
export function useNotice(): Notice {
  const notice = useContext(NoticeContext);
  if (!notice) throw new Error('useNotice außerhalb des ToastProvider');
  return notice;
}

const CLOSE_BUTTON =
  'ml-auto -mx-1.5 -my-1.5 shrink-0 bg-white text-gray-400 hover:text-gray-900 rounded-lg focus:ring-2 focus:ring-gray-300 p-1.5 hover:bg-gray-100 inline-flex h-8 w-8 dark:text-gray-500 dark:hover:text-white dark:bg-gray-800 dark:hover:bg-gray-700';

export function ToastProvider({ children }: { children: ReactNode }) {
  const [success, setSuccess] = useState<{ text: string; key: number } | null>(null);
  const [error, setError] = useState<{ text: string; key: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notice = useCallback<Notice>((kind, text) => {
    const entry = { text, key: Date.now() };
    if (kind === 'error') {
      setError(entry);
      return;
    }
    setSuccess(entry);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setSuccess(null), 4000);
  }, []);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  return (
    <NoticeContext.Provider value={notice}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-full max-w-sm flex-col items-end gap-2">
        {error && (
          <div
            key={error.key}
            className="pointer-events-auto flex items-start p-4 w-full max-w-sm text-gray-700 bg-white border border-red-200 rounded-xl shadow-lg dark:text-gray-200 dark:bg-gray-800 dark:border-red-900"
            role="alert"
          >
            <div className="inline-flex shrink-0 justify-center items-center w-8 h-8 text-red-500 bg-red-100 rounded-lg dark:bg-red-800 dark:text-red-200">
              <Icon name="warn" className="h-5 w-5" sw={2.2} />
            </div>
            <div className="ml-3 mr-2 self-center text-sm font-normal wrap-anywhere">{error.text}</div>
            <button type="button" onClick={() => setError(null)} className={CLOSE_BUTTON}>
              <span className="sr-only">Schließen</span>
              <Icon name="x" className="h-5 w-5" />
            </button>
          </div>
        )}
        {success && (
          <div
            key={success.key}
            className="pointer-events-auto flex items-center p-4 w-full max-w-xs text-gray-700 bg-white border border-gray-100 rounded-xl shadow-lg dark:text-gray-200 dark:bg-gray-800 dark:border-gray-700"
            role="status"
            aria-live="polite"
          >
            <div className="inline-flex shrink-0 justify-center items-center w-8 h-8 text-green-500 bg-green-100 rounded-lg dark:bg-green-800 dark:text-green-200">
              <Icon name="check" className="h-5 w-5" sw={2.2} />
            </div>
            <div className="ml-3 mr-2 text-sm font-normal">{success.text}</div>
            <button type="button" onClick={() => setSuccess(null)} className={CLOSE_BUTTON}>
              <span className="sr-only">Schließen</span>
              <Icon name="x" className="h-5 w-5" />
            </button>
          </div>
        )}
      </div>
    </NoticeContext.Provider>
  );
}

// ── Form dialog ─────────────────────────────────────────────────────────

const MODAL_WIDTHS = { md: 'sm:max-w-lg', lg: 'sm:max-w-2xl', xl: 'sm:max-w-3xl', '2xl': 'sm:max-w-4xl' } as const;

let modalsOpen = 0;

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

type ModalProps = {
  title: ReactNode;
  /** Closes the dialog (the page stops rendering it). */
  onClose: () => void;
  /** With onSubmit a form with "Abbrechen" and the save button; without it only "Schließen". */
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  saveLabel?: string;
  busy?: boolean;
  size?: keyof typeof MODAL_WIDTHS;
  /** Left of the buttons in the foot (below sm a row of its own). */
  actions?: ReactNode;
  /** Changes that a close should ask about, also those not made by typing (a reorder, …). */
  dirty?: boolean;
  children: ReactNode;
};

/**
 * x-modal: head with title and X, the body scrolls, the foot stays. Below sm a full screen sheet.
 * Layers: page bar 50 < dialog 55 < confirm and toasts 60 < tooltip 70.
 */
export function Modal({ title, onClose, onSubmit, saveLabel = 'Speichern', busy = false, size = 'xl', actions, dirty: dirtyProp = false, children }: ModalProps) {
  const confirm = useContext(ConfirmContext);
  const [shown, setShown] = useState(false);
  const [typed, setTyped] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const dirty = Boolean(onSubmit) && (typed || dirtyProp);

  const requestClose = useCallback(() => {
    if (confirm?.isOpen()) return;
    if (!dirty || !confirm) {
      onClose();
      return;
    }
    confirm.ask({
      title: 'Änderungen verwerfen?',
      text: 'Was du in diesem Formular geändert hast, wird nicht gespeichert.',
      button: 'Verwerfen',
      ok: onClose,
    });
  }, [confirm, dirty, onClose]);

  useEffect(() => {
    const returnTo = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    if (modalsOpen++ === 0) document.documentElement.classList.add('overflow-hidden');
    const frame = requestAnimationFrame(() => {
      setShown(true);
      const body = bodyRef.current;
      const preferred = body?.querySelector<HTMLElement>('[data-modal-focus]');
      const fields = [...(body?.querySelectorAll<HTMLElement>('input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled])') ?? [])].filter(
        (element) => element.getClientRects().length > 0,
      );
      const target = preferred ?? fields[0] ?? panelRef.current?.querySelector<HTMLElement>(FOCUSABLE);
      target?.focus();
      // Focus puts the caret at the end and scrolls a long value there; show its beginning instead.
      if (target instanceof HTMLInputElement) target.scrollLeft = 0;
    });
    return () => {
      cancelAnimationFrame(frame);
      modalsOpen = Math.max(0, modalsOpen - 1);
      if (modalsOpen === 0) document.documentElement.classList.remove('overflow-hidden');
      setTimeout(() => {
        if (returnTo?.isConnected) returnTo.focus();
      }, 30);
    };
  }, []);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      requestClose();
      return;
    }
    if (event.key !== 'Tab' || !panelRef.current) return;
    const list = [...panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.getClientRects().length > 0);
    if (list.length === 0) return;
    const first = list[0] as HTMLElement;
    const last = list[list.length - 1] as HTMLElement;
    if (!panelRef.current.contains(document.activeElement)) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const body = (
    <>
      <div
        ref={bodyRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 [&>*:first-child]:mt-0"
        onInput={onSubmit ? () => setTyped(true) : undefined}
        onChange={onSubmit ? () => setTyped(true) : undefined}
      >
        {children}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-gray-200 px-5 py-3 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))] dark:border-gray-700">
        {actions && <div className="mr-auto flex flex-wrap items-center gap-2 max-sm:w-full max-sm:justify-between">{actions}</div>}
        {onSubmit ? (
          <>
            <Button color="gray" onClick={requestClose} className="max-sm:min-h-11">
              Abbrechen
            </Button>
            <Button type="submit" disabled={busy} busy={busy} className="max-sm:min-h-11">
              {saveLabel}
            </Button>
          </>
        ) : (
          <Button color="gray" onClick={requestClose} className="max-sm:min-h-11">
            Schließen
          </Button>
        )}
      </div>
    </>
  );

  return (
    <div className="fixed inset-0 z-[55] flex items-stretch justify-center sm:items-center sm:p-4" onKeyDown={onKeyDown} data-modal>
      <div
        className={cx('absolute inset-0 bg-gray-900/60 transition-opacity duration-150 dark:bg-black/70', shown ? 'opacity-100' : 'opacity-0')}
        onClick={requestClose}
        aria-hidden="true"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cx(
          'relative flex h-dvh w-full flex-col bg-white shadow-xl transition-opacity duration-150 sm:h-auto sm:max-h-[calc(100dvh-2rem)] sm:rounded-xl sm:border sm:border-gray-200 dark:bg-gray-800 sm:dark:border-gray-700',
          MODAL_WIDTHS[size],
          shown ? 'opacity-100' : 'opacity-0',
        )}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-gray-200 px-5 py-4 dark:border-gray-700">
          <h2 id={titleId} className="min-w-0 text-lg font-CoconPro text-gray-900 dark:text-gray-100">
            {title}
          </h2>
          <button
            type="button"
            onClick={requestClose}
            aria-label="Schließen"
            data-tip="Schließen"
            className="-m-1.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 hover:text-gray-900 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-cerulean-500 max-sm:h-11 max-sm:w-11 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-white"
          >
            <Icon name="x" className="h-5 w-5" sw={2} />
          </button>
        </div>
        {onSubmit ? (
          <form
            className="flex min-h-0 flex-1 flex-col"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy) onSubmit(event);
            }}
          >
            {body}
          </form>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">{body}</div>
        )}
      </div>
    </div>
  );
}
