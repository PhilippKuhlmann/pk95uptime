import { animate, motion, useMotionValue, useTransform, type AnimationPlaybackControls } from 'motion/react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useIsNarrow, useReducedMotion } from '../lib/hooks.ts';
import { FADE, project, pushSample, releaseVelocity, rubberband, SPRING_DEFAULT, SPRING_FAST, SPRING_FLICK, type Sample } from './motion.ts';

// Only the topmost modal is interactive: everything below it is inert.
const stack: HTMLElement[] = [];

function syncInert(): void {
  const root = document.getElementById('root');
  if (root) root.inert = stack.length > 0;
  stack.forEach((element, index) => {
    element.inert = index !== stack.length - 1;
  });
}

/** Tracking must continue outside the element. A pointer that already ended cannot be captured. */
export function capturePointer(event: PointerEvent<HTMLElement>): void {
  try {
    event.currentTarget.setPointerCapture(event.pointerId);
  } catch {
    // The drag simply runs without capture.
  }
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

type SheetProps = {
  open: boolean;
  /** Return false to veto the close: the sheet then springs back, for unsaved changes. */
  onClose: () => boolean | void;
  /** Called once the exit has finished and the sheet has left the DOM. */
  onExited?: () => void;
  /** The user caught a closing sheet and put it back: the parent should open it again. */
  onReopen?: () => void;
  /** The control that opened this sheet: the dialog grows from it, and focus returns to it. */
  trigger?: HTMLElement | null;
  label: string;
  /** "alert" is a small centred confirmation, on phones as well. */
  variant?: 'form' | 'alert';
  children: ReactNode;
};

/**
 * Phone: a sheet from the bottom. It tracks the finger 1:1, rubber-bands past the top, hands the
 * release velocity to the spring and uses momentum projection to decide about dismissal. Grabbing
 * it mid-flight just stops the spring and continues from the live value.
 * Desktop: a dialog growing out of its trigger.
 */
export function Sheet({ open, onClose, onExited, onReopen, trigger, label, variant = 'form', children }: SheetProps) {
  const narrow = useIsNarrow();
  const reduced = useReducedMotion();
  const usesSlide = narrow && variant === 'form';

  const [present, setPresent] = useState(open);
  if (open && !present) setPresent(true);

  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const controls = useRef<AnimationPlaybackControls | null>(null);
  const handoffVelocity = useRef(0);
  const shown = useRef(false);
  const focusToken = useRef(0);
  const height = useRef(800);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onExitedRef = useRef(onExited);
  onExitedRef.current = onExited;
  const onReopenRef = useRef(onReopen);
  onReopenRef.current = onReopen;
  const openRef = useRef(open);
  openRef.current = open;

  // y: sheet offset in px. progress: 0 hidden to 1 visible, for fades and the dialog scale.
  const y = useMotionValue(0);
  const progress = useMotionValue(0);
  const modeRef = useRef({ usesSlide, reduced, narrow });
  modeRef.current = { usesSlide, reduced, narrow };

  const scale = useTransform(progress, (value) => {
    const mode = modeRef.current;
    return mode.usesSlide || mode.reduced ? 1 : 0.42 + 0.58 * value;
  });
  const panelOpacity = useTransform(progress, (value) => {
    const mode = modeRef.current;
    if (mode.reduced) return value;
    return mode.usesSlide ? 1 : Math.min(1, value * 2.2);
  });
  const scrimOpacity = useTransform([y, progress], (values) => {
    const [offset = 0, visible = 0] = values as number[];
    return visible * (1 - Math.min(1, Math.max(0, offset / height.current)));
  });

  const finishExit = useCallback(() => {
    shown.current = false;
    setPresent(false);
    onExitedRef.current?.();
  }, []);

  // Stack registration, inert background, focus entry and return. All of it follows `open`, not
  // the exit animation: the page takes input again the moment a modal starts leaving, and a modal
  // reopened mid-exit gets its focus back.
  const active = present && open;
  useLayoutEffect(() => {
    if (!active) return;
    const panel = panelRef.current;
    if (!panel) return;
    const token = ++focusToken.current;
    const target = trigger ?? (document.activeElement as HTMLElement | null);
    panel.inert = false;
    stack.push(panel);
    syncInert();
    const firstFocus =
      panel.querySelector<HTMLElement>('[data-autofocus]') ??
      // On a phone, focusing an input would throw the keyboard over the sheet at once.
      (modeRef.current.narrow ? panel : panel.querySelector<HTMLElement>('.sheet-body input:not(.sr-only), .sheet-body select')) ??
      panel.querySelector<HTMLElement>(FOCUSABLE) ??
      panel;
    firstFocus.focus({ preventScroll: true });
    return () => {
      const position = stack.indexOf(panel);
      if (position >= 0) stack.splice(position, 1);
      panel.inert = !modeRef.current.usesSlide;
      syncInert();
      // After the commit, when every modal closing with this one has left the stack. Focus that a
      // route change already placed elsewhere stays where it is.
      queueMicrotask(() => {
        if (focusToken.current !== token || !target?.isConnected || target.closest('[inert]')) return;
        const current = document.activeElement;
        if (!current || current === document.body || current.closest('.modal')) target.focus({ preventScroll: true });
      });
    };
    // The trigger is read once on entry: it must not re-register when the parent re-renders.
  }, [active]);

  // Enter and exit animations. Each one starts from the live value and is therefore interruptible.
  useLayoutEffect(() => {
    if (!present) return;
    const panel = panelRef.current;
    if (!panel) return;
    height.current = panel.offsetHeight || 800;

    if (open) {
      if (!shown.current) {
        shown.current = true;
        if (usesSlide && !reduced) {
          y.set(height.current);
          progress.set(1);
        } else {
          y.set(0);
          progress.set(0);
          if (!usesSlide && trigger?.isConnected) {
            // Grow from the trigger: its centre, in the panel's own coordinates, is the origin.
            const rect = trigger.getBoundingClientRect();
            const originX = rect.left + rect.width / 2 - panel.offsetLeft;
            const originY = rect.top + rect.height / 2 - panel.offsetTop;
            panel.style.transformOrigin = `${originX}px ${originY}px`;
          } else {
            panel.style.transformOrigin = '50% 50%';
          }
        }
      }
      controls.current?.stop();
      if (usesSlide && !reduced) {
        progress.set(1);
        const velocity = handoffVelocity.current;
        handoffVelocity.current = 0;
        controls.current = animate(y, 0, { ...SPRING_DEFAULT, velocity });
      } else {
        y.set(0);
        controls.current = animate(progress, 1, reduced ? FADE : SPRING_FAST);
      }
    } else {
      controls.current?.stop();
      const velocity = handoffVelocity.current;
      handoffVelocity.current = 0;
      if (usesSlide && !reduced) {
        controls.current = animate(y, height.current, { ...SPRING_FAST, velocity, onComplete: finishExit });
      } else {
        controls.current = animate(progress, 0, { ...(reduced ? FADE : SPRING_FAST), onComplete: finishExit });
      }
    }
    return () => controls.current?.stop();
  }, [open, present, usesSlide, reduced, y, progress, trigger, finishExit]);

  // ── Drag ───────────────────────────────────────────────────────────────

  const drag = useRef<{ grabOffset: number; samples: Sample[] } | null>(null);

  const beginDrag = useCallback(
    (clientY: number, time: number) => {
      // Interrupt whatever runs right now and continue from the on-screen position.
      controls.current?.stop();
      const samples: Sample[] = [];
      pushSample(samples, clientY, time);
      drag.current = { grabOffset: clientY - y.get(), samples };
    },
    [y],
  );

  const moveDrag = useCallback(
    (clientY: number, time: number) => {
      const active = drag.current;
      if (!active) return;
      pushSample(active.samples, clientY, time);
      const raw = clientY - active.grabOffset;
      y.set(raw < 0 ? -rubberband(-raw, height.current) : raw);
    },
    [y],
  );

  const endDrag = useCallback(
    (time: number) => {
      const active = drag.current;
      if (!active) return;
      drag.current = null;
      const velocity = releaseVelocity(active.samples, time);
      const current = y.get();
      const projected = current + project(velocity);
      const dismiss = projected > height.current / 2;
      if (!openRef.current) {
        // Caught while it was already closing: either finish that, or bring it back.
        if (dismiss) {
          controls.current = animate(y, height.current, { ...SPRING_FAST, velocity, onComplete: finishExit });
        } else {
          handoffVelocity.current = velocity;
          onReopenRef.current?.();
        }
        return;
      }
      if (dismiss) {
        handoffVelocity.current = velocity;
        if (onCloseRef.current() !== false) return;
        handoffVelocity.current = 0;
      }
      // Stays open: back to rest, inheriting the finger's velocity. A flick may overshoot a touch.
      const spring = modeRef.current.reduced ? FADE : Math.abs(velocity) > 400 ? SPRING_FLICK : SPRING_DEFAULT;
      controls.current = animate(y, 0, modeRef.current.reduced ? spring : { ...spring, velocity });
    },
    [y, finishExit],
  );

  const onHandlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!usesSlide || event.button !== 0) return;
    if ((event.target as HTMLElement).closest('button, a, input, select')) return;
    capturePointer(event);
    beginDrag(event.clientY, event.timeStamp);
  };
  const onHandlePointerMove = (event: PointerEvent<HTMLDivElement>) => moveDrag(event.clientY, event.timeStamp);
  const onHandlePointerEnd = (event: PointerEvent<HTMLDivElement>) => endDrag(event.timeStamp);

  // Pulling down on the form while it is scrolled to its top moves the sheet instead.
  useEffect(() => {
    const body = bodyRef.current;
    if (!body || !usesSlide || !present) return;
    let startY = 0;
    let tracking = false;
    let dragging = false;

    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      tracking = event.touches.length === 1 && body.scrollTop <= 0 && Boolean(touch);
      dragging = false;
      startY = touch?.clientY ?? 0;
    };
    const onMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!tracking || !touch) return;
      const delta = touch.clientY - startY;
      if (!dragging) {
        if (delta < -8) {
          tracking = false;
          return;
        }
        // Claim the gesture before the browser commits to scrolling or overscrolling.
        if (delta > 0 && event.cancelable) event.preventDefault();
        if (delta > 8 && body.scrollTop <= 0) {
          dragging = true;
          beginDrag(touch.clientY, event.timeStamp);
        }
        return;
      }
      if (event.cancelable) event.preventDefault();
      moveDrag(touch.clientY, event.timeStamp);
    };
    const onEnd = (event: TouchEvent) => {
      if (dragging) endDrag(event.timeStamp);
      tracking = false;
      dragging = false;
    };

    body.addEventListener('touchstart', onStart, { passive: true });
    body.addEventListener('touchmove', onMove, { passive: false });
    body.addEventListener('touchend', onEnd);
    body.addEventListener('touchcancel', onEnd);
    return () => {
      body.removeEventListener('touchstart', onStart);
      body.removeEventListener('touchmove', onMove);
      body.removeEventListener('touchend', onEnd);
      body.removeEventListener('touchcancel', onEnd);
    };
  }, [usesSlide, present, beginDrag, moveDrag, endDrag]);

  // ── Keyboard: Escape and the focus trap, handled by the topmost modal only ─

  // On the document, so they keep working if focus ever ends up outside the panel.
  useEffect(() => {
    if (!present) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const panel = panelRef.current;
      if (!panel || stack[stack.length - 1] !== panel) return;
      if (event.key === 'Escape') {
        if (event.isComposing) return;
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.offsetParent !== null);
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) {
        event.preventDefault();
        return;
      }
      const current = document.activeElement;
      if (!panel.contains(current)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (current === first || current === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && current === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [present]);

  if (!present) return null;

  const context = (
    <div className={`modal modal-${variant}${usesSlide ? ' is-sheet' : ' is-dialog'}`}>
      <motion.div
        className={`modal-scrim${open ? '' : ' is-leaving'}`}
        style={{ opacity: scrimOpacity }}
        onClick={() => {
          if (openRef.current) onCloseRef.current();
        }}
        aria-hidden="true"
      />
      <motion.div
        ref={panelRef}
        className={`modal-panel${open ? '' : ' is-leaving'}`}
        role={variant === 'alert' ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        style={{ y, scale, opacity: panelOpacity }}
      >
        <SheetRegionContext
          handle={{
            onPointerDown: onHandlePointerDown,
            onPointerMove: onHandlePointerMove,
            onPointerUp: onHandlePointerEnd,
            onPointerCancel: onHandlePointerEnd,
          }}
          bodyRef={bodyRef}
          usesSlide={usesSlide}
        >
          {children}
        </SheetRegionContext>
      </motion.div>
    </div>
  );

  return createPortal(context, document.body);
}

// ── Regions ──────────────────────────────────────────────────────────────

type HandleProps = {
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerCancel: (event: PointerEvent<HTMLDivElement>) => void;
};

const RegionContext = createContext<{ handle: HandleProps; bodyRef: RefObject<HTMLDivElement | null>; usesSlide: boolean } | null>(null);

function SheetRegionContext({
  handle,
  bodyRef,
  usesSlide,
  children,
}: {
  handle: HandleProps;
  bodyRef: RefObject<HTMLDivElement | null>;
  usesSlide: boolean;
  children: ReactNode;
}) {
  return <RegionContext.Provider value={{ handle, bodyRef, usesSlide }}>{children}</RegionContext.Provider>;
}

function useRegion() {
  const value = useContext(RegionContext);
  if (!value) throw new Error('Sheet-Bereich außerhalb von Sheet');
  return value;
}

/** Top of a form sheet: grab handle on phones, Cancel, title and the confirming action. */
export function SheetHeader({
  title,
  cancelLabel = 'Abbrechen',
  onCancel,
  action,
}: {
  title: string;
  cancelLabel?: string;
  onCancel: () => void;
  action?: ReactNode;
}) {
  const { handle, usesSlide } = useRegion();
  return (
    <div className="sheet-header" {...handle}>
      {usesSlide && <div className="sheet-grabber" aria-hidden="true" />}
      <div className="sheet-header-row">
        <div className="sheet-header-side">
          <button type="button" className="btn btn-plain" onClick={onCancel}>
            {cancelLabel}
          </button>
        </div>
        <h2 className="sheet-title">{title}</h2>
        <div className="sheet-header-side sheet-header-side-end">{action}</div>
      </div>
    </div>
  );
}

export function SheetBody({ children }: { children: ReactNode }) {
  const { bodyRef } = useRegion();
  return (
    <div className="sheet-body" ref={bodyRef}>
      {children}
    </div>
  );
}

/** Small confirmation dialog, used for the few things that cannot be undone. */
export function Confirm({
  open,
  title,
  text,
  confirmLabel,
  danger,
  busy,
  onConfirm,
  onCancel,
  trigger,
}: {
  open: boolean;
  title: string;
  text: string;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  trigger?: HTMLElement | null;
}) {
  return (
    <Sheet open={open} onClose={onCancel} variant="alert" label={title} trigger={trigger}>
      <div className="alert">
        <h2>{title}</h2>
        <p>{text}</p>
        <div className="alert-actions">
          {/* The harmless choice takes the initial focus, so Enter cannot destroy anything. */}
          <button type="button" className="btn" data-autofocus onClick={onCancel}>
            Abbrechen
          </button>
          <button
            type="button"
            className={`btn ${danger ? 'btn-danger-solid' : 'btn-primary'}`}
            aria-disabled={busy}
            onClick={() => {
              if (!busy) onConfirm();
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
