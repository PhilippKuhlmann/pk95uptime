// The building blocks of PK95 Core's UI kit (ui-kit/templates/components.html, Core's Blade
// components) as React components, with the same classes. Kept close to the markup of the kit, so
// an update of the kit can be compared line by line.

import { useId, useState, type AnchorHTMLAttributes, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type Ref, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { ErrorMark, Icon, type IconName } from './icons.tsx';

export function cx(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ');
}

// ── Buttons ─────────────────────────────────────────────────────────────

const BUTTON_BASE =
  'items-center justify-center gap-1.5 rounded-lg font-DINPro-bold shadow-xs transition-colors focus:outline-hidden focus:ring-2 focus:ring-offset-2 disabled:opacity-50 dark:focus:ring-offset-gray-800';
const BUTTON_SIZES = {
  md: 'inline-flex px-4 py-2 text-sm',
  sm: 'inline-flex px-3 py-1.5 text-xs',
  feld: 'inline-flex shrink-0 whitespace-nowrap px-3 py-2 text-sm leading-6 border border-transparent',
  blatt: 'flex w-full px-4 py-2.5',
} as const;
const BUTTON_COLORS = {
  blue: 'bg-cerulean-600 text-white hover:bg-cerulean-700 focus:ring-cerulean-500',
  red: 'bg-red-600 text-white hover:bg-red-700 focus:ring-red-500',
  gray: 'bg-white text-gray-700 border border-gray-300 hover:bg-gray-50 focus:ring-cerulean-500 dark:bg-gray-700 dark:text-gray-200 dark:border-gray-600 dark:hover:bg-gray-600',
  tint: 'border border-cerulean-300 bg-white text-cerulean-700 shadow-none hover:bg-cerulean-100 focus:ring-cerulean-500 dark:bg-transparent dark:border-cerulean-700 dark:text-cerulean-300 dark:hover:bg-cerulean-900/30',
} as const;

export type ButtonColor = keyof typeof BUTTON_COLORS;

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  color?: ButtonColor;
  size?: keyof typeof BUTTON_SIZES;
  /** A running action: the label gives way to a spinner, the width stays ([data-busy-button]). */
  busy?: boolean;
  ref?: Ref<HTMLButtonElement>;
};

/** x-input.button */
export function Button({ color = 'blue', size = 'md', busy = false, type = 'button', className, children, ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(BUTTON_BASE, BUTTON_SIZES[size], BUTTON_COLORS[color], className)}
      aria-busy={busy || undefined}
      data-busy-button={busy ? (color === 'gray' || color === 'tint' ? 'dark' : 'light') : undefined}
      {...rest}
    >
      {children}
    </button>
  );
}

type LinkButtonProps = AnchorHTMLAttributes<HTMLAnchorElement> & { color?: ButtonColor; size?: 'md' | 'sm' };

/** x-input.linkbutton: a link that looks like a button. */
export function LinkButton({ color = 'blue', size = 'md', className, children, ...rest }: LinkButtonProps) {
  const base = BUTTON_BASE.replace(' disabled:opacity-50', '');
  return (
    <a className={cx(base, BUTTON_SIZES[size], BUTTON_COLORS[color], className)} {...rest}>
      {children}
    </a>
  );
}

const ICON_BUTTON_BASE =
  'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-white shadow-xs transition-colors focus:outline-hidden focus:ring-2 focus:ring-offset-2 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800 dark:hover:bg-gray-700 dark:focus:ring-offset-gray-800';
const ICON_BUTTON_TONES = {
  blau: 'text-cerulean-600 hover:border-cerulean-300 hover:bg-cerulean-50 focus:ring-cerulean-500 dark:text-cerulean-400',
  rot: 'text-red-600 hover:border-red-300 hover:bg-red-50 focus:ring-red-500 dark:text-red-400',
  grau: 'text-gray-600 hover:border-gray-300 hover:bg-gray-50 focus:ring-cerulean-500 dark:text-gray-300',
} as const;

type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  /** Tooltip and accessible name: the icon alone has no name. */
  title: string;
  icon: IconName;
  tone?: keyof typeof ICON_BUTTON_TONES;
  ref?: Ref<HTMLButtonElement>;
};

/** x-input.symbolknopf: the square button with only an icon. */
export function IconButton({ title, icon, tone = 'blau', className, ...rest }: IconButtonProps) {
  return (
    <button type="button" data-tip={title} aria-label={title} className={cx(ICON_BUTTON_BASE, ICON_BUTTON_TONES[tone], className)} {...rest}>
      <Icon name={icon} className="h-4 w-4" />
    </button>
  );
}

/** x-input.symbolknopf with href. */
export function IconLink({ title, icon, tone = 'blau', className, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { title: string; icon: IconName; tone?: keyof typeof ICON_BUTTON_TONES }) {
  return (
    <a data-tip={title} aria-label={title} className={cx(ICON_BUTTON_BASE, ICON_BUTTON_TONES[tone], className)} {...rest}>
      <Icon name={icon} className="h-4 w-4" />
    </a>
  );
}

// ── Page structure ──────────────────────────────────────────────────────

type PageHeaderProps = {
  title: ReactNode;
  sub?: ReactNode;
  badge?: ReactNode;
  back?: { href: string; label?: string; onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void };
  children?: ReactNode;
};

/** x-page-header: title (optionally with a back link) left, actions right. */
export function PageHeader({ title, sub, badge, back, children }: PageHeaderProps) {
  return (
    <div className="flex flex-wrap w-full items-center justify-between gap-3 px-3 pt-4 pb-1">
      <div className="flex min-w-0 flex-col">
        {back && (
          <a
            href={back.href}
            onClick={back.onClick}
            className="mb-1 inline-flex w-fit items-center gap-1 text-sm text-gray-500 hover:text-cerulean-600 dark:text-gray-400 dark:hover:text-cerulean-400"
          >
            <Icon name="back" className="h-4 w-4" sw={2} />
            {back.label ?? 'Zurück'}
          </a>
        )}
        <h1 tabIndex={-1} data-page-title className="flex flex-wrap items-center gap-3 text-2xl font-CoconPro text-gray-900 focus:outline-hidden dark:text-gray-100">
          {title}
          {badge}
        </h1>
        {sub && <div className="mt-0.5 text-sm text-gray-500 dark:text-gray-400">{sub}</div>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2 sm:gap-3">{children}</div>}
    </div>
  );
}

const PANEL_PADDING = { keins: '', eng: 'p-4', normal: 'p-5', weit: 'p-10' } as const;

type PanelProps = React.HTMLAttributes<HTMLDivElement> & { polster?: keyof typeof PANEL_PADDING };

/** x-panel: white ground, fine border, barely a shadow. */
export function Panel({ polster = 'normal', className, children, ...rest }: PanelProps) {
  return (
    <div className={cx('rounded-xl border border-gray-200 bg-white shadow-xs dark:border-gray-700 dark:bg-gray-800', PANEL_PADDING[polster], className)} {...rest}>
      {children}
    </div>
  );
}

const CALLOUT_TONES = {
  blau: [
    'rounded-xl border border-cerulean-200 bg-cerulean-50 hover:border-cerulean-400 dark:bg-cerulean-900/10 dark:border-cerulean-800 dark:hover:border-cerulean-600',
    'text-cerulean-900 dark:text-cerulean-200',
    'text-cerulean-700 dark:text-cerulean-400',
  ],
  gelb: ['rounded-xl border border-amber-300 bg-amber-50 dark:border-amber-700/60 dark:bg-amber-900/20', 'text-amber-900 dark:text-amber-200', 'text-amber-800 dark:text-amber-300'],
} as const;

type CalloutProps = { title: ReactNode; tone?: keyof typeof CALLOUT_TONES; actions?: ReactNode; className?: string; children?: ReactNode; role?: string };

/** x-callout: an info card (blue) or a warning card (amber) with optional buttons on the right. */
export function Callout({ title, tone = 'blau', actions, className, children, role }: CalloutProps) {
  const [frame, head, text] = CALLOUT_TONES[tone];
  return (
    <div role={role} className={cx('flex flex-wrap items-center justify-between gap-3 p-4 shadow-xs transition', frame, className)}>
      <div className="min-w-0 flex-1">
        <div className={cx('font-DINPro-bold', head)}>{title}</div>
        {children && <div className={cx('text-sm', text)}>{children}</div>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

/** x-emptystate */
export function EmptyState({ message, children, className }: { message: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div
      className={cx(
        'm-3 flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-gray-300 bg-white/50 px-6 py-12 text-center dark:border-gray-700 dark:bg-gray-800/40',
        className,
      )}
    >
      <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth="1.3" stroke="currentColor" className="h-10 w-10 text-gray-300 dark:text-gray-600" aria-hidden="true">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M20.25 7.5l-.625 10.632a2.25 2.25 0 01-2.247 2.118H6.622a2.25 2.25 0 01-2.247-2.118L3.75 7.5M10 11.25h4M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125z"
        />
      </svg>
      <div className="text-sm text-gray-500 dark:text-gray-400">{message}</div>
      {children && <div className="mt-2">{children}</div>}
    </div>
  );
}

/** x-form-section: a divider inside a form, with an optional part on the right. */
export function FormSection({ title, first = false, children }: { title: ReactNode; first?: boolean; children?: ReactNode }) {
  return (
    <div className={cx('flex flex-wrap items-center justify-between gap-2', first ? 'mt-4' : 'border-t border-gray-100 pt-4 mt-6 dark:border-gray-700')}>
      <span className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">{title}</span>
      {children}
    </div>
  );
}

/** The caption above a list section (the group of monitors in Core). */
export function SectionLabel({ children }: { children: ReactNode }) {
  return <div className="mb-2 px-1 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">{children}</div>;
}

/** x-kv: a row of the detail table. */
export function Kv({ label, value, mono = false, children }: { label: ReactNode; value?: ReactNode; mono?: boolean; children?: ReactNode }) {
  const content = children ?? value;
  return (
    <tr className="border-b border-gray-100 last:border-0 dark:border-gray-700/50">
      <td className="py-1.5 pr-6 align-top text-gray-500 dark:text-gray-400 whitespace-nowrap">{label}</td>
      <td className={cx('py-1.5 wrap-anywhere text-gray-900 dark:text-gray-100', mono && 'font-mono text-[13px]')}>
        {content === null || content === undefined || content === '' ? <span className="text-gray-500 dark:text-gray-400">—</span> : content}
      </td>
    </tr>
  );
}

/** The detail card of the kit: a panel with a title and a key/value table. */
export function DetailCard({ title, children, className }: { title?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <Panel className={className}>
      {title && <div className="font-DINPro-bold text-gray-900 dark:text-gray-100">{title}</div>}
      <table className={cx('w-full text-sm', title ? 'mt-3' : undefined)}>
        <tbody>{children}</tbody>
      </table>
    </Panel>
  );
}

const BADGE_BASE = 'inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide whitespace-nowrap';
export const BADGE_TONES = {
  green: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-100',
  amber: 'bg-amber-100 text-amber-900 dark:bg-amber-900 dark:text-amber-100',
  rose: 'bg-rose-100 text-rose-800 dark:bg-rose-900 dark:text-rose-100',
  gray: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200',
  muted: 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-400',
  blue: 'bg-cerulean-100 text-cerulean-800 dark:bg-cerulean-900 dark:text-cerulean-100',
} as const;

/** The status label of the kit ("Läuft", "Gestört"); `dot` adds the small dot in front. */
export function Badge({ tone, dot, children, className }: { tone: keyof typeof BADGE_TONES; dot?: string; children: ReactNode; className?: string }) {
  return (
    <span className={cx(BADGE_BASE, BADGE_TONES[tone], className)}>
      {dot && <span className={cx('h-1.5 w-1.5 rounded-full', dot)} aria-hidden="true" />}
      {children}
    </span>
  );
}

const FIGURE_TONES = {
  cerulean: 'bg-cerulean-50 text-cerulean-600 group-hover:bg-cerulean-100 dark:bg-gray-700 dark:text-cerulean-400',
  green: 'bg-green-50 text-green-600 group-hover:bg-green-100 dark:bg-gray-700 dark:text-green-400',
  rose: 'bg-rose-50 text-rose-600 group-hover:bg-rose-100 dark:bg-gray-700 dark:text-rose-400',
  amber: 'bg-amber-50 text-amber-600 group-hover:bg-amber-100 dark:bg-gray-700 dark:text-amber-400',
  gray: 'bg-gray-50 text-gray-500 group-hover:bg-gray-100 dark:bg-gray-700 dark:text-gray-400',
} as const;

/** A figure of the kit (stat tile): icon, number, caption. */
export function Figure({ icon, tone = 'cerulean', value, label, tip }: { icon: IconName; tone?: keyof typeof FIGURE_TONES; value: ReactNode; label: ReactNode; tip?: string }) {
  return (
    <div data-tip={tip} className="group flex items-center gap-2 px-2.5 py-2 bg-white rounded-lg border border-gray-200 shadow-xs dark:bg-gray-800 dark:border-gray-700">
      <span className={cx('flex items-center justify-center w-7 h-7 rounded-md transition-colors shrink-0', FIGURE_TONES[tone])}>
        <Icon name={icon} className="w-4 h-4" sw={1.8} />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="text-base font-bold leading-none text-chathams-blue-800 dark:text-gray-100">{value}</span>
        <span className="mt-0.5 text-xs leading-tight break-words hyphens-auto text-gray-500 dark:text-gray-400">{label}</span>
      </span>
    </div>
  );
}

// ── Switchers ───────────────────────────────────────────────────────────

type SegmentsProps<T extends string> = {
  options: { value: T; label: ReactNode }[];
  value: T;
  onChange: (value: T) => void;
  label: string;
  variant?: 'joined' | 'chips';
  size?: 'sm' | 'xs';
  className?: string;
};

/** x-segments: one button per option, the active one blue. */
export function Segments<T extends string>({ options, value, onChange, label, variant = 'joined', size = 'sm', className }: SegmentsProps<T>) {
  const chips = variant === 'chips';
  const wrap = chips ? 'flex flex-wrap gap-1' : 'flex rounded-lg border border-gray-200 bg-white p-0.5 dark:border-gray-700 dark:bg-gray-800';
  const sizes = chips ? { sm: 'px-3 py-1.5 text-sm', xs: 'px-2.5 py-1 text-xs' } : { sm: 'px-3 py-1 text-sm', xs: 'px-2.5 py-1 text-xs max-sm:min-h-9' };
  const on = chips ? 'border-cerulean-600 bg-cerulean-600 text-white' : 'bg-cerulean-600 text-white';
  const off = chips
    ? 'border-gray-200 bg-white text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'
    : 'text-gray-700 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700';
  const base = cx(chips ? 'rounded-lg border transition-colors' : 'rounded-md', sizes[size]);
  return (
    <div className={cx(wrap, className)} role="group" aria-label={label} data-segments={chips ? 'chips' : 'joined'}>
      {options.map((option) => (
        <button key={option.value} type="button" aria-pressed={option.value === value} className={cx(base, option.value === value ? on : off)} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

type TabsProps<T extends string> = { tabs: { value: T; label: ReactNode }[]; active: T; onChange: (value: T) => void; label?: string };

/** x-tabs: a grey bar, the active tab white. */
export function Tabs<T extends string>({ tabs, active, onChange, label = 'Bereiche' }: TabsProps<T>) {
  return (
    <div className="max-w-full overflow-x-auto">
      <div role="tablist" aria-label={label} className="inline-flex min-w-full gap-1 rounded-lg bg-gray-100 p-1 sm:min-w-0 dark:bg-gray-900/60">
        {tabs.map((tab) => (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={tab.value === active}
            data-tab={tab.value}
            onClick={() => onChange(tab.value)}
            className={cx(
              'flex min-h-9 flex-1 items-center justify-center whitespace-nowrap rounded-md px-3 py-1.5 text-sm transition-colors focus:outline-hidden focus-visible:ring-2 focus-visible:ring-cerulean-500 max-sm:min-h-11 sm:flex-none sm:px-4',
              tab.value === active ? 'bg-white font-DINPro-bold text-gray-900 shadow-xs dark:bg-gray-700 dark:text-white' : 'text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white',
            )}
          >
            {tab.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// ── Forms ───────────────────────────────────────────────────────────────

const FIELD_OK = 'border-gray-300 dark:border-gray-700 focus:border-cerulean-500 focus:ring-cerulean-500';
const FIELD_ERROR = 'border-red-500 dark:border-red-500 focus:border-red-500 focus:ring-red-500';

export function Label({ htmlFor, required, children, className }: { htmlFor?: string; required?: boolean; children: ReactNode; className?: string }) {
  return (
    <label htmlFor={htmlFor} className={cx('block font-medium text-sm text-gray-900 dark:text-gray-100', className)}>
      {children}
      {required && (
        <span className="ml-0.5 text-red-500" aria-hidden="true">
          *
        </span>
      )}
    </label>
  );
}

export function Help({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <span id={id} className="mt-1 block text-xs text-gray-500 dark:text-gray-400">
      {children}
    </span>
  );
}

/** x-input.fehler: the message under a field. */
export function FieldError({ message, id, className }: { message?: string | null; id?: string; className?: string }) {
  if (!message) return null;
  return (
    <p id={id} role="status" aria-live="polite" className={cx('flex items-start gap-1.5 text-xs text-red-600 dark:text-red-400', className ?? 'mt-1.5')}>
      <ErrorMark className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span className="flex flex-col gap-0.5">
        <span>{message}</span>
      </span>
    </p>
  );
}

/** x-input.fehler art="banner": the error above a form. */
export function ErrorBanner({ message, className }: { message?: string | null; className?: string }) {
  if (!message) return null;
  return (
    <p
      role="alert"
      aria-live="polite"
      className={cx(
        'flex items-start gap-1.5 gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300',
        className ?? 'mb-4',
      )}
    >
      <ErrorMark className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="flex flex-col gap-0.5">
        <span>{message}</span>
      </span>
    </p>
  );
}

type FieldProps = {
  label: ReactNode;
  /** id of the input; generated when left out and handed to the child function. */
  id?: string;
  help?: ReactNode;
  error?: string | null;
  required?: boolean;
  badge?: ReactNode;
  className?: string;
  children: ReactNode | ((ids: { id: string; describedBy: string | undefined; invalid: boolean }) => ReactNode);
};

/** x-field: label (+ badge on the right) / input / help / error. */
export function Field({ label, id, help, error, required, badge, className, children }: FieldProps) {
  const generated = useId();
  const inputId = id ?? `f${generated.replace(/:/g, '')}`;
  const helpId = help ? `${inputId}-help` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const describedBy = [helpId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <div className={cx('flex min-w-0 flex-col', className)}>
      <div className="flex min-h-5 items-center justify-between gap-2">
        <Label htmlFor={inputId} required={required}>
          {label}
        </Label>
        {badge && <span className="flex shrink-0 items-center gap-1.5">{badge}</span>}
      </div>
      {typeof children === 'function' ? children({ id: inputId, describedBy, invalid: Boolean(error) }) : children}
      {help && <Help id={helpId}>{help}</Help>}
      <FieldError message={error} id={errorId} />
    </div>
  );
}

type TextInputProps = InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean; ref?: Ref<HTMLInputElement> };

/** x-input.text */
export function TextInput({ invalid, className, ...rest }: TextInputProps) {
  return (
    <input
      aria-invalid={invalid || undefined}
      className={cx('rounded-lg shadow-xs dark:bg-gray-700 dark:text-gray-100 disabled:opacity-60', invalid ? FIELD_ERROR : FIELD_OK, className)}
      {...rest}
    />
  );
}

/** A password field with the eye of the login page. */
export function PasswordInput({ invalid, className, ...rest }: TextInputProps) {
  const [show, setShow] = useState(false);
  return (
    <div className={cx('relative', className)}>
      <TextInput {...rest} invalid={invalid} type={show ? 'text' : 'password'} className="block w-full pr-10" />
      <button
        type="button"
        onClick={() => setShow(!show)}
        tabIndex={-1}
        aria-label={show ? 'Passwort verbergen' : 'Passwort anzeigen'}
        className="absolute inset-y-0 right-0 flex items-center px-3 text-gray-400 hover:text-cerulean-600 focus:outline-hidden dark:text-gray-500 dark:hover:text-gray-300"
      >
        <Icon name={show ? 'eye-off' : 'eye'} className="h-5 w-5" sw={1.7} />
      </button>
    </div>
  );
}

type SelectProps = SelectHTMLAttributes<HTMLSelectElement> & { invalid?: boolean };

/** x-input.select */
export function Select({ invalid, className, children, ...rest }: SelectProps) {
  return (
    <select
      aria-invalid={invalid || undefined}
      className={cx(
        'w-full rounded-lg border bg-white px-3 py-2 text-base shadow-xs dark:bg-gray-700 text-gray-900 dark:text-gray-100 disabled:opacity-60',
        invalid ? FIELD_ERROR : 'border-gray-300 dark:border-gray-700 focus:border-cerulean-500 dark:focus:border-cerulean-500 focus:ring-cerulean-500',
        className,
      )}
      {...rest}
    >
      {children}
    </select>
  );
}

/** x-input.textarea (not monospace unless asked: here it carries prose). */
export function Textarea({ invalid, className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean }) {
  return (
    <textarea
      aria-invalid={invalid || undefined}
      className={cx('w-full min-w-0 resize-y text-sm leading-relaxed rounded-lg shadow-xs dark:bg-gray-700 dark:text-gray-100', invalid ? FIELD_ERROR : FIELD_OK, className)}
      {...rest}
    />
  );
}

type CheckboxProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { label: ReactNode; help?: ReactNode };

/** x-input.checkbox */
export function Checkbox({ label, help, className, ...rest }: CheckboxProps) {
  return (
    <label className={cx('mt-1 inline-flex items-start gap-2', className)}>
      <input type="checkbox" className="mt-0.5 rounded border-gray-300 text-cerulean-600 focus:ring-cerulean-500 dark:border-gray-600 dark:bg-gray-700" {...rest} />
      <span className="text-sm text-gray-700 dark:text-gray-300">
        {label}
        {help && <span className="block text-xs text-gray-500 dark:text-gray-400">{help}</span>}
      </span>
    </label>
  );
}

type SearchProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange'> & { value: string; onValue: (value: string) => void; label?: string };

/** x-input.search: magnifier, Esc empties it. */
export function SearchInput({ value, onValue, label, className = 'w-full sm:w-72', placeholder = 'Suche', ...rest }: SearchProps) {
  return (
    <label className={cx('relative block', className)} data-search>
      <span className="sr-only">{label ?? placeholder}</span>
      <Icon name="search" className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" sw={2} />
      <input
        type="search"
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          if (value !== '') onValue('');
          else event.currentTarget.blur();
        }}
        className="w-full rounded-lg border border-gray-300 bg-white py-2 pl-8 pr-3 text-sm text-gray-900 placeholder:text-gray-400 focus:border-cerulean-500 focus:ring-cerulean-500 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
        {...rest}
      />
    </label>
  );
}

type SecretProps = {
  id: string;
  /** A value is stored on the server ("gesetzt"). */
  isSet: boolean;
  value: string;
  onValue: (value: string) => void;
  invalid?: boolean;
  describedBy?: string;
  placeholder?: string;
  autoComplete?: string;
};

/**
 * x-input.secret: a write-only field. The server never hands the value out, only whether one is
 * stored; an empty field keeps it.
 */
export function SecretInput({ id, isSet, value, onValue, invalid, describedBy, placeholder, autoComplete = 'new-password' }: SecretProps) {
  const [open, setOpen] = useState(!isSet);
  const link = 'text-sm font-medium text-cerulean-700 hover:underline dark:text-cerulean-300';
  if (!open) {
    return (
      <div className="mt-1" data-secret-state="set">
        <div className="flex min-h-[42px] flex-wrap items-center gap-x-3 gap-y-1">
          <span className="inline-flex items-center gap-1 rounded bg-green-100 px-1.5 py-0.5 text-xs font-medium text-green-800 dark:bg-green-900/60 dark:text-green-100">
            <Icon name="check" className="h-3 w-3" sw={2.5} />
            gesetzt
          </span>
          <button type="button" className={link} onClick={() => setOpen(true)} data-secret-change>
            Ändern
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="mt-1" data-secret-state="input">
      <PasswordInput
        id={id}
        value={value}
        onChange={(event) => onValue(event.target.value)}
        invalid={invalid}
        aria-describedby={describedBy}
        placeholder={placeholder}
        autoComplete={autoComplete}
        spellCheck={false}
        autoFocus={isSet}
      />
      {isSet && (
        <button
          type="button"
          className={cx('mt-1', link)}
          onClick={() => {
            onValue('');
            setOpen(false);
          }}
        >
          Gespeicherten Wert behalten
        </button>
      )}
    </div>
  );
}

// ── Loading ─────────────────────────────────────────────────────────────

/** Skeleton bars of Core's loading placeholders (invisible for the first 150 ms). */
export function SkeletonRows({ rows = 4, className }: { rows?: number; className?: string }) {
  return (
    <div className={cx('skeleton m-3', className)} aria-hidden="true">
      <Panel polster="keins" className="divide-y divide-gray-100 dark:divide-gray-700">
        {Array.from({ length: rows }, (_, index) => (
          <div key={index} className="flex items-center gap-3 px-4 py-3">
            <span className="skeleton-bar h-5 w-16" />
            <span className="flex min-w-0 flex-1 flex-col gap-1.5">
              <span className="skeleton-bar h-4 w-40 max-w-full" />
              <span className="skeleton-bar h-3 w-56 max-w-full" />
            </span>
            <span className="skeleton-bar hidden h-5 w-48 lg:block" />
          </div>
        ))}
      </Panel>
    </div>
  );
}

/** A loading area: dims while a user action reloads it, with the spinner at its top right. */
export function LoadingArea({ busy, children, className }: { busy: boolean; children: ReactNode; className?: string }) {
  return (
    <div className={cx('loading-area', className)} aria-busy={busy || undefined}>
      {children}
    </div>
  );
}
