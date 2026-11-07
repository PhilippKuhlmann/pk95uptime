import { animate, AnimatePresence, motion, useMotionValue, useTransform } from 'motion/react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useReducedMotion } from '../lib/hooks.ts';
import { IconCheck, IconClose } from './icons.tsx';
import { FADE, SPRING_DEFAULT, SPRING_FAST } from './motion.ts';
import { consumePageFocus } from './router.ts';

// ── Page frame: large title that collapses into a glass bar when scrolled ───

type PageProps = {
  title: string;
  subtitle?: ReactNode;
  /** Left slot in the bar, such as a back button. */
  leading?: ReactNode;
  /** Right slot in the bar. */
  actions?: ReactNode;
  children: ReactNode;
};

export function Page({ title, subtitle, leading, actions, children }: PageProps) {
  const sentinelRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [compact, setCompact] = useState(false);

  // Runs on every render, because a page can stay mounted while its route comes back.
  useLayoutEffect(() => {
    if (consumePageFocus()) titleRef.current?.focus({ preventScroll: true });
  });

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      ([entry]) => setCompact(entry ? !entry.isIntersecting : false),
      { root: scrollRef.current, rootMargin: `-${barRef.current?.offsetHeight ?? 52}px 0px 0px 0px` },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="page" ref={scrollRef}>
      <div ref={barRef} className={`page-bar${compact ? ' is-compact' : ''}`}>
        <div className="edge-material" aria-hidden="true" />
        <div className="page-bar-side">{leading}</div>
        <div className="page-bar-title" aria-hidden={!compact}>
          {title}
        </div>
        <div className="page-bar-side page-bar-side-end">{actions}</div>
      </div>
      <div className="page-content">
        <div className="page-heading">
          <h1 ref={titleRef} tabIndex={-1}>
            {title}
          </h1>
          {subtitle && <div className="page-subtitle">{subtitle}</div>}
          <div ref={sentinelRef} className="page-sentinel" aria-hidden="true" />
        </div>
        {children}
      </div>
    </div>
  );
}

// ── Grouped lists and form rows ─────────────────────────────────────────────

export function Group({
  title,
  footer,
  action,
  children,
}: {
  title?: string;
  footer?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="group">
      {(title || action) && (
        <div className="group-head">
          {title && <h2>{title}</h2>}
          {action}
        </div>
      )}
      <div className="group-body">{children}</div>
      {footer && <div className="group-footer">{footer}</div>}
    </section>
  );
}

type RowProps = {
  label: string;
  error?: string;
  hint?: ReactNode;
  stacked?: boolean;
  children: (ids: { id: string; describedBy: string | undefined; invalid: boolean }) => ReactNode;
};

export function FieldRow({ label, error, hint, stacked, children }: RowProps) {
  const id = useId();
  const noteId = `${id}-note`;
  const hasNote = Boolean(error || hint);
  return (
    <div className={`row field-row${stacked ? ' is-stacked' : ''}${error ? ' has-error' : ''}`}>
      <div className="field-main">
        <label className="field-label" htmlFor={id}>
          {label}
        </label>
        <div className="field-control">{children({ id, describedBy: hasNote ? noteId : undefined, invalid: Boolean(error) })}</div>
      </div>
      {error ? (
        <p className="field-error" id={noteId}>
          {error}
        </p>
      ) : hint ? (
        <p className="field-hint" id={noteId}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

type TextRowProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> & {
  label: string;
  value: string;
  onValue: (value: string) => void;
  error?: string;
  hint?: ReactNode;
  stacked?: boolean;
  suffix?: string;
};

export function TextRow({ label, value, onValue, error, hint, stacked, suffix, ...input }: TextRowProps) {
  return (
    <FieldRow label={label} error={error} hint={hint} stacked={stacked}>
      {({ id, describedBy, invalid }) => (
        <>
          <input
            id={id}
            className="field-input"
            value={value}
            onChange={(event) => onValue(event.target.value)}
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            {...input}
          />
          {suffix && <span className="field-suffix">{suffix}</span>}
        </>
      )}
    </FieldRow>
  );
}

const SIZES_ITSELF = typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content');

type TextAreaRowProps = {
  label: string;
  value: string;
  onValue: (value: string) => void;
  error?: string;
  placeholder?: string;
  autoCapitalize?: string;
};

/** A value too long for one line, always readable in full: it grows with its content. */
export function TextAreaRow({ label, value, onValue, error, ...input }: TextAreaRowProps) {
  const ref = useRef<HTMLTextAreaElement>(null);

  // Where the browser has no field-sizing. Depends on the value, since the height follows from it.
  useLayoutEffect(() => {
    const element = ref.current;
    if (SIZES_ITSELF || !element) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
  }, [value]);

  return (
    <FieldRow label={label} error={error} stacked>
      {({ id, describedBy, invalid }) => (
        <textarea
          ref={ref}
          id={id}
          className="field-input field-textarea"
          rows={2}
          value={value}
          onChange={(event) => onValue(event.target.value)}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          autoCorrect="off"
          spellCheck={false}
          {...input}
        />
      )}
    </FieldRow>
  );
}

type SelectRowProps<T extends string> = {
  label: string;
  value: T;
  onValue: (value: T) => void;
  options: { value: T; label: string }[];
  error?: string;
  hint?: ReactNode;
};

export function SelectRow<T extends string>({ label, value, onValue, options, error, hint }: SelectRowProps<T>) {
  return (
    <FieldRow label={label} error={error} hint={hint}>
      {({ id, describedBy, invalid }) => (
        <select
          id={id}
          className="field-input field-select"
          value={value}
          onChange={(event) => onValue(event.target.value as T)}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )}
    </FieldRow>
  );
}

export function SwitchRow({
  label,
  checked,
  onChange,
  hint,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  hint?: ReactNode;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <label className="row switch-row" htmlFor={id}>
      <span className="switch-text">
        <span>{label}</span>
        {hint && <span className="field-hint">{hint}</span>}
      </span>
      <Switch id={id} checked={checked} onChange={onChange} disabled={disabled} />
    </label>
  );
}

export function Switch({
  id,
  checked,
  onChange,
  disabled,
  label,
}: {
  id?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <span className="switch">
      <input
        id={id}
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
    </span>
  );
}

// ── Segmented control: the pill glides on a spring, transform only ──────────

type SegmentedProps<T extends string> = {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: string }[];
};

export function Segmented<T extends string>({ label, value, onChange, options }: SegmentedProps<T>) {
  const reduced = useReducedMotion();
  const index = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );
  // One row while the labels fit, otherwise two: a large text size must not clip them.
  const [columns, setColumns] = useState(options.length);
  const rows = Math.ceil(options.length / columns);
  const column = useMotionValue(index % columns);
  const row = useMotionValue(Math.floor(index / columns));
  const x = useTransform(column, (current) => `${current * 100}%`);
  const y = useTransform(row, (current) => `${current * 100}%`);
  const buttonsRef = useRef<HTMLDivElement>(null);
  const previousColumns = useRef(columns);

  useLayoutEffect(() => {
    const element = buttonsRef.current;
    if (!element) return;
    const measure = () => {
      const labels = [...element.querySelectorAll<HTMLElement>('.segmented-label')];
      const button = element.querySelector('button');
      if (!button || labels.length === 0) return;
      const padding = Number.parseFloat(getComputedStyle(button).paddingLeft) * 2;
      // offsetWidth, because a dialog may be scaling while this runs.
      const widest = Math.max(...labels.map((item) => item.offsetWidth));
      const fits = (widest + padding) * labels.length <= element.clientWidth - 4;
      setColumns(fits ? labels.length : Math.ceil(labels.length / 2));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [options.length]);

  useEffect(() => {
    const targetColumn = index % columns;
    const targetRow = Math.floor(index / columns);
    if (reduced || previousColumns.current !== columns) {
      previousColumns.current = columns;
      column.set(targetColumn);
      row.set(targetRow);
      return;
    }
    // Starts from the live value, so a second tap mid-glide simply redirects the pill.
    const controls = [animate(column, targetColumn, SPRING_DEFAULT), animate(row, targetRow, SPRING_DEFAULT)];
    return () => controls.forEach((control) => control.stop());
  }, [index, columns, column, row, reduced]);

  const onKeyDown = (event: KeyboardEvent) => {
    const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    if (delta === 0) return;
    event.preventDefault();
    const next = (index + delta + options.length) % options.length;
    const option = options[next];
    if (!option) return;
    onChange(option.value);
    buttonsRef.current?.querySelectorAll('button')[next]?.focus();
  };

  return (
    <div
      ref={buttonsRef}
      className="segmented"
      role="radiogroup"
      aria-label={label}
      onKeyDown={onKeyDown}
      style={{ '--columns': columns, '--rows': rows } as React.CSSProperties}
    >
      <motion.span className="segmented-pill" style={{ x, y }} aria-hidden="true" />
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          tabIndex={option.value === value ? 0 : -1}
          className={`segmented-option${option.value === value ? ' is-selected' : ''}`}
          onClick={() => onChange(option.value)}
        >
          <span className="segmented-label">{option.label}</span>
        </button>
      ))}
    </div>
  );
}

// ── Toasts ──────────────────────────────────────────────────────────────────

type Toast = { id: number; text: string; tone: 'ok' | 'error' };
type ToastContextValue = (text: string, tone?: Toast['tone']) => void;

const ToastContext = createContext<ToastContextValue>(() => undefined);

export const useToast = (): ToastContextValue => useContext(ToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);
  const reduced = useReducedMotion();

  const show = useCallback<ToastContextValue>((text, tone = 'ok') => {
    const id = nextId.current++;
    setToasts((current) => [...current.slice(-1), { id, text, tone }]);
    setTimeout(() => setToasts((current) => current.filter((toast) => toast.id !== id)), tone === 'error' ? 6000 : 2600);
  }, []);

  const value = useMemo(() => show, [show]);
  const hidden = reduced ? { opacity: 0 } : { opacity: 0, y: -24, scale: 0.96 };

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        <AnimatePresence initial={false}>
          {toasts.map((toast) => (
            <motion.div
              key={toast.id}
              className={`toast toast-${toast.tone}`}
              initial={hidden}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={hidden}
              transition={reduced ? FADE : SPRING_FAST}
            >
              {toast.tone === 'ok' ? <IconCheck size={16} /> : <IconClose size={16} />}
              <span>{toast.text}</span>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  );
}

// ── Placeholders ────────────────────────────────────────────────────────────

export function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="placeholder" role="alert">
      <h2>Das hat nicht geklappt</h2>
      <p>{message}</p>
      <button type="button" className="btn btn-tinted" onClick={onRetry}>
        Erneut versuchen
      </button>
    </div>
  );
}

export function SkeletonLines({ count = 3 }: { count?: number }) {
  return (
    <div className="skeleton-lines" aria-busy="true">
      <span className="sr-only">Wird geladen</span>
      {Array.from({ length: count }, (_, index) => (
        <span key={index} className="skeleton" style={{ width: `${88 - index * 14}%`, height: '1rem' }} />
      ))}
    </div>
  );
}
