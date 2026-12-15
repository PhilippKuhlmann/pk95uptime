// The form dialog of a status page (Core: status-pages.blade.php, x-modal "Neue Statusseite" /
// "Statusseite bearbeiten"): title, address, range, description, public switch, and one row per
// monitor. The order of the chosen monitors is the order on the public page.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { MonitorSummary, StatusPageConfig, StatusPageInput, StatusPageMonitorConfig, StatusPageRange } from '../../../../../shared/api.ts';
import { Checkbox, cx, ErrorBanner, Field, FieldError, FormSection, IconButton, LinkButton, Select, Textarea, TextInput } from '../../../kit/kit.tsx';
import { Modal, useConfirm } from '../../../kit/overlays.tsx';
import { ApiFailure, errorMessage, isDemoLocked } from '../../../lib/http.ts';
import { api } from '../../api.ts';
import { linkHandler } from '../../router.ts';
import { STATUS } from '../../status.tsx';

export const RANGE_OPTIONS: { value: StatusPageRange; label: string }[] = [
  { value: '24h', label: '24 Std.' },
  { value: '7d', label: '7 Tage' },
  { value: '30d', label: '30 Tage' },
  { value: '90d', label: '90 Tage' },
];

export const RANGE_LABEL: Record<StatusPageRange, string> = { '24h': '24 Stunden', '7d': '7 Tage', '30d': '30 Tage', '90d': '90 Tage' };

const RANGE_HINT: Record<StatusPageRange, string> = {
  '24h': 'Ein Balken pro Stunde.',
  '7d': 'Ein Balken pro sechs Stunden.',
  '30d': 'Ein Balken pro Tag.',
  '90d': 'Ein Balken pro Tag.',
};

export function publicPath(slug: string): string {
  return `/status/${slug}`;
}

/** The link to hand out: this server's address, as the old interface showed it. */
export function publicUrl(slug: string): string {
  return `${window.location.origin}/status/${encodeURIComponent(slug)}`;
}

type Form = Omit<StatusPageInput, 'monitors'> & { monitors: StatusPageMonitorConfig[] };

/** "Kunden & Partner" → "kunden-partner". */
function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
}

/** `base`, then `base-2`, `base-3` …: the first address no other page has yet. */
function freeSlug(base: string, pages: StatusPageConfig[]): string {
  const taken = new Set(pages.map((page) => page.slug.toLowerCase()));
  if (!taken.has(base)) return base;
  let number = 2;
  while (taken.has(`${base.slice(0, 56)}-${number}`)) number++;
  return `${base.slice(0, 56)}-${number}`;
}

function move<T>(list: T[], from: number, to: number): T[] {
  const next = [...list];
  const [item] = next.splice(from, 1);
  if (item !== undefined) next.splice(to, 0, item);
  return next;
}

const TOP_FIELDS = new Set(['title', 'slug', 'description', 'range', 'enabled', 'monitors']);
const ENTRY_FIELD = /^monitors\.(\d+)\.(publicName|group|monitorId)$/;

type Props = {
  /** null: a new page. */
  page: StatusPageConfig | null;
  pages: StatusPageConfig[];
  monitors: MonitorSummary[] | null;
  onClose: () => void;
  onSaved: (page: StatusPageConfig, created: boolean) => void;
  onDelete: (page: StatusPageConfig) => void;
};

export function StatusPageForm({ page, pages, monitors, onClose, onSaved, onDelete }: Props) {
  const confirm = useConfirm();
  const initial = useMemo<Form>(
    () =>
      page
        ? { slug: page.slug, enabled: page.enabled, title: page.title, description: page.description, range: page.range, monitors: page.monitors }
        : { slug: freeSlug('seite', pages), enabled: true, title: '', description: '', range: '90d', monitors: [] },
    // The dialog starts from the page as it was opened; later list updates do not reset it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [form, setForm] = useState<Form>(initial);
  const [baseline, setBaseline] = useState<Form>(initial);
  /** A new page takes its address from the title until the address is typed in. */
  const [slugTouched, setSlugTouched] = useState(page !== null);
  /** Name and group of monitors taken off again, so ticking them again brings the text back. */
  const [kept, setKept] = useState<Record<string, StatusPageMonitorConfig>>({});
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failedSaves, setFailedSaves] = useState(0);
  const bodyRef = useRef<HTMLDivElement>(null);

  const dirty = JSON.stringify(form) !== JSON.stringify(baseline);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // The server drops a deleted monitor from every page and refuses a form that still names it.
  useEffect(() => {
    if (!monitors) return;
    const known = new Set(monitors.map((monitor) => monitor.id));
    const keep = (value: Form): Form => ({ ...value, monitors: value.monitors.filter((entry) => known.has(entry.monitorId)) });
    setForm((current) => (current.monitors.every((entry) => known.has(entry.monitorId)) ? current : keep(current)));
    setBaseline((current) => (current.monitors.every((entry) => known.has(entry.monitorId)) ? current : keep(current)));
  }, [monitors]);

  // The field to fix can be far down in the dialog: go there once the errors are rendered.
  useEffect(() => {
    if (failedSaves === 0) return;
    const body = bodyRef.current;
    const target = body?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? body?.querySelector<HTMLElement>('[role="alert"]');
    if (!target) return;
    target.scrollIntoView({ block: 'center' });
    if (target.matches('input, textarea, select')) target.focus({ preventScroll: true });
  }, [failedSaves]);

  const set = (patch: Partial<Form>) => setForm((current) => ({ ...current, ...patch }));
  const setEntry = (monitorId: string, patch: Partial<StatusPageMonitorConfig>) =>
    setForm((current) => ({ ...current, monitors: current.monitors.map((entry) => (entry.monitorId === monitorId ? { ...entry, ...patch } : entry)) }));

  const byId = new Map((monitors ?? []).map((monitor) => [monitor.id, monitor]));
  const nameOf = (id: string) => byId.get(id)?.name ?? 'Unbekannter Monitor';
  const chosen = new Set(form.monitors.map((entry) => entry.monitorId));
  const others = (monitors ?? []).filter((monitor) => !chosen.has(monitor.id)).sort((a, b) => a.name.localeCompare(b.name, 'de'));
  const groupNames = [...new Set(form.monitors.map((entry) => entry.group.trim()).filter(Boolean))];

  // Ticking and the arrows move the row, and focus must stay on the control that was used.
  const refocus = (element: HTMLElement, fallback?: () => HTMLElement | null | undefined) => {
    requestAnimationFrame(() => {
      if (element.isConnected && !(element as HTMLButtonElement).disabled) element.focus();
      else fallback?.()?.focus();
    });
  };

  const add = (monitor: MonitorSummary, element: HTMLElement) => {
    // The name defaults to the monitor's own, the group to the monitor's group.
    const entry = kept[monitor.id] ?? { monitorId: monitor.id, publicName: monitor.name, group: monitor.group };
    setForm((current) => ({ ...current, monitors: [...current.monitors, entry] }));
    afterToggle(element);
  };

  const drop = (monitorId: string, element: HTMLElement) => {
    const entry = form.monitors.find((item) => item.monitorId === monitorId);
    if (entry) setKept((current) => ({ ...current, [monitorId]: entry }));
    setForm((current) => ({ ...current, monitors: current.monitors.filter((item) => item.monitorId !== monitorId) }));
    afterToggle(element);
  };

  const afterToggle = (element: HTMLElement) => {
    // Field errors are addressed by position, and the positions just changed.
    setFields({});
    refocus(element);
  };

  const shift = (index: number, to: number, button: HTMLButtonElement) => {
    if (to < 0 || to >= form.monitors.length) return;
    set({ monitors: move(form.monitors, index, to) });
    setFields({});
    // At the top or bottom the arrow used is disabled: the other one of the row takes over.
    refocus(button, () => button.parentElement?.querySelector<HTMLElement>('button:not([disabled])'));
  };

  const submit = async () => {
    if (saving) return;
    setSaving(true);
    setFields({});
    setFormError(null);
    const input: StatusPageInput = {
      slug: form.slug.trim(),
      enabled: form.enabled,
      title: form.title.trim(),
      description: form.description.trim(),
      range: form.range,
      monitors: form.monitors.map((entry) => ({ monitorId: entry.monitorId, publicName: entry.publicName.trim(), group: entry.group.trim() })),
    };
    try {
      const saved = page ? await api.statusPages.update(page.id, input) : await api.statusPages.create(input);
      setBaseline(form);
      onSaved(saved, page === null);
    } catch (cause) {
      if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) {
        setFields(cause.fields);
        // Messages without a field of their own here still need to be seen.
        const rest = Object.entries(cause.fields)
          .filter(([key]) => !TOP_FIELDS.has(key) && !ENTRY_FIELD.test(key))
          .map(([, message]) => message);
        if (rest.length > 0) setFormError(rest.join(' '));
      } else if (!isDemoLocked(cause)) {
        setFormError(errorMessage(cause));
      }
      setFailedSaves((count) => count + 1);
    } finally {
      setSaving(false);
    }
  };

  const askDelete = () => {
    if (!page) return;
    confirm({
      title: `Statusseite „${page.title || 'Ohne Titel'}“ löschen?`,
      text: 'Die öffentliche Adresse ist danach nicht mehr erreichbar. Die Monitore und ihr Verlauf bleiben.',
      button: 'Löschen',
      ok: () => onDelete(page),
    });
  };

  const url = publicUrl(form.slug || '…');

  return (
    <Modal
      title={page ? 'Statusseite bearbeiten' : 'Neue Statusseite'}
      onClose={onClose}
      onSubmit={() => void submit()}
      busy={saving}
      dirty={dirty}
      actions={page ? <IconButton icon="trash" tone="rot" title="Statusseite löschen" onClick={askDelete} className="max-sm:h-11 max-sm:w-11" /> : undefined}
    >
      <div ref={bodyRef}>
        <ErrorBanner message={formError} />

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Field label="Titel" required error={fields.title}>
            {({ id, describedBy, invalid }) => (
              <TextInput
                id={id}
                aria-describedby={describedBy}
                invalid={invalid}
                value={form.title}
                autoCapitalize="sentences"
                className="mt-1 w-full"
                onChange={(event) => {
                  const title = event.target.value;
                  set(slugTouched ? { title } : { title, slug: freeSlug(slugify(title) || 'seite', pages) });
                }}
              />
            )}
          </Field>
          <Field label="Adresse" required error={fields.slug} help={`/status/${form.slug || '…'} – Kleinbuchstaben, Ziffern, Bindestriche`}>
            {({ id, describedBy, invalid }) => (
              <TextInput
                id={id}
                aria-describedby={describedBy}
                invalid={invalid}
                value={form.slug}
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                maxLength={60}
                className="mt-1 w-full font-mono"
                onChange={(event) => {
                  setSlugTouched(true);
                  set({ slug: event.target.value.toLowerCase() });
                }}
              />
            )}
          </Field>
          <Field label="Zeitraum der Balken" error={fields.range} help={`${RANGE_HINT[form.range]} Darunter steht die Verfügbarkeit über den ganzen Zeitraum.`}>
            {({ id, describedBy, invalid }) => (
              <Select id={id} aria-describedby={describedBy} invalid={invalid} value={form.range} className="mt-1" onChange={(event) => set({ range: event.target.value as StatusPageRange })}>
                {RANGE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Beschreibung" error={fields.description} className="md:col-span-3">
            {({ id, describedBy, invalid }) => (
              <Textarea
                id={id}
                aria-describedby={describedBy}
                invalid={invalid}
                rows={2}
                value={form.description}
                autoCapitalize="sentences"
                className="mt-1"
                onChange={(event) => set({ description: event.target.value })}
              />
            )}
          </Field>
          <div className="md:col-span-3">
            <Checkbox
              label="Öffentlich erreichbar"
              checked={form.enabled}
              onChange={(event) => set({ enabled: event.target.checked })}
              help={
                form.enabled ? (
                  <>
                    Jeder mit dem Link sieht die Seite: <span className="font-mono wrap-anywhere">{url}</span>
                  </>
                ) : (
                  'Besucher sehen nur einen Hinweis.'
                )
              }
            />
            <FieldError message={fields.enabled} />
          </div>
        </div>

        <FormSection title="Monitore auf der Seite" />
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          Wähle einen Anzeigenamen, der das Ziel nicht verrät: „Website“ statt „web1.example.com“. Adressen und Fehlermeldungen erscheinen nie öffentlich. Die Reihenfolge hier ist die auf der Seite.
        </p>
        <FieldError message={fields.monitors} className="mt-2" />

        {monitors === null && form.monitors.length === 0 ? (
          <div className="skeleton mt-3" aria-hidden="true">
            <span className="skeleton-bar block h-10 w-full" />
          </div>
        ) : monitors !== null && monitors.length === 0 ? (
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-gray-500 dark:text-gray-400">
            Noch keine Monitore vorhanden.
            <LinkButton href="/" color="gray" size="sm" onClick={linkHandler('/')}>
              Monitor anlegen
            </LinkButton>
          </div>
        ) : (
          <ul className="mt-3 divide-y divide-gray-100 rounded-lg border border-gray-200 dark:divide-gray-700 dark:border-gray-700">
            {form.monitors.map((entry, index) => {
              const monitor = byId.get(entry.monitorId);
              const name = nameOf(entry.monitorId);
              return (
                <li key={entry.monitorId} className="px-3 py-2.5" data-entry>
                  <div className="flex items-center justify-between gap-2">
                    <MonitorCheck monitor={monitor} name={name} checked onToggle={(on, element) => !on && drop(entry.monitorId, element)} />
                    <span className="flex shrink-0 gap-1">
                      <IconButton icon="arrow-up" tone="grau" title="Nach oben" disabled={index === 0} onClick={(event) => shift(index, index - 1, event.currentTarget)} />
                      <IconButton
                        icon="arrow-down"
                        tone="grau"
                        title="Nach unten"
                        disabled={index === form.monitors.length - 1}
                        onClick={(event) => shift(index, index + 1, event.currentTarget)}
                      />
                    </span>
                  </div>
                  <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2 sm:pl-6">
                    <Field label="Anzeigename" required error={fields[`monitors.${index}.publicName`]}>
                      {({ id, describedBy, invalid }) => (
                        <TextInput
                          id={id}
                          aria-describedby={describedBy}
                          invalid={invalid}
                          value={entry.publicName}
                          autoCapitalize="sentences"
                          className="mt-1 w-full text-sm"
                          onChange={(event) => setEntry(entry.monitorId, { publicName: event.target.value })}
                        />
                      )}
                    </Field>
                    <Field label="Gruppe (optional)" error={fields[`monitors.${index}.group`]}>
                      {({ id, describedBy, invalid }) => (
                        <TextInput
                          id={id}
                          aria-describedby={describedBy}
                          invalid={invalid}
                          value={entry.group}
                          list="sp-groups"
                          autoCapitalize="sentences"
                          className="mt-1 w-full text-sm"
                          onChange={(event) => setEntry(entry.monitorId, { group: event.target.value })}
                        />
                      )}
                    </Field>
                  </div>
                  <FieldError message={fields[`monitors.${index}.monitorId`]} />
                </li>
              );
            })}
            {others.map((monitor) => (
              <li key={monitor.id} className="px-3 py-2.5">
                <div className="flex min-h-9 items-center">
                  <MonitorCheck monitor={monitor} name={monitor.name} checked={false} onToggle={(on, element) => on && add(monitor, element)} />
                </div>
              </li>
            ))}
          </ul>
        )}
        <datalist id="sp-groups">
          {groupNames.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
      </div>
    </Modal>
  );
}

/** The checkbox of a row: the monitor's name, its status dot and its own group as a hint. */
function MonitorCheck({ monitor, name, checked, onToggle }: { monitor: MonitorSummary | undefined; name: string; checked: boolean; onToggle: (on: boolean, element: HTMLElement) => void }) {
  const status = monitor ? STATUS[monitor.status] : null;
  return (
    <Checkbox
      className="min-w-0"
      checked={checked}
      onChange={(event) => onToggle(event.target.checked, event.currentTarget)}
      label={
        <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2">
          {status && <span className={cx('h-2 w-2 shrink-0 rounded-full', status.dot)} data-tip={status.label} aria-hidden="true" />}
          <span className="font-medium text-gray-900 dark:text-gray-100">{name}</span>
          {monitor?.group && <span className="text-xs text-gray-500 dark:text-gray-400">{monitor.group}</span>}
        </span>
      }
    />
  );
}
