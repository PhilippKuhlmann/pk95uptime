import { motion } from 'motion/react';
import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import type { StatusPageConfig, StatusPageMonitorConfig, StatusPageRange } from '../../../shared/api.ts';
import { errorMessage } from '../lib/http.ts';
import { useIsNarrow, useReducedMotion } from '../lib/hooks.ts';
import { StatusSymbol } from '../ui/StatusSymbol.tsx';
import { api } from './api.ts';
import { IconArrowDown, IconArrowUp, IconChevronLeft, IconChevronRight, IconExternal, IconGlobe, IconMinus, IconPlus } from './icons.tsx';
import { SPRING_DEFAULT } from './motion.ts';
import { linkHandler, navigate, statusPagePath } from './router.ts';
import { Confirm } from './Sheet.tsx';
import { useStatusPageDraft } from './statusPageDraft.tsx';
import { useMonitors } from './store.tsx';
import { ErrorState, Group, Page, Segmented, SkeletonLines, SwitchRow, TextAreaRow, TextRow, useToast } from './ui.tsx';

function move<T>(list: T[], from: number, to: number): T[] {
  const next = [...list];
  const [item] = next.splice(from, 1);
  if (item !== undefined) next.splice(to, 0, item);
  return next;
}


export const RANGE_OPTIONS: { value: StatusPageRange; label: string }[] = [
  { value: '24h', label: '24 Std.' },
  { value: '7d', label: '7 Tage' },
  { value: '30d', label: '30 Tage' },
  { value: '90d', label: '90 Tage' },
];

const RANGE_LABEL: Record<StatusPageRange, string> = { '24h': '24 Stunden', '7d': '7 Tage', '30d': '30 Tage', '90d': '90 Tage' };

const RANGE_HINT: Record<StatusPageRange, string> = {
  '24h': 'Ein Balken pro Stunde.',
  '7d': 'Ein Balken pro sechs Stunden.',
  '30d': 'Ein Balken pro Tag.',
  '90d': 'Ein Balken pro Tag.',
};

const LIST_PATH = '/status-pages';

function publicPath(slug: string): string {
  return `/status/${slug}`;
}

/** "seite", then "seite-2", "seite-3" …: the first address no page has yet. */
function freeSlug(pages: StatusPageConfig[]): string {
  const taken = new Set(pages.map((page) => page.slug.toLowerCase()));
  if (!taken.has('seite')) return 'seite';
  let number = 2;
  while (taken.has(`seite-${number}`)) number++;
  return `seite-${number}`;
}

function servicesText(count: number): string {
  return count === 1 ? '1 Dienst' : `${count} Dienste`;
}

export function StatusPagesList() {
  const draft = useStatusPageDraft();
  const [pages, setPages] = useState<StatusPageConfig[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const toast = useToast();

  const load = async () => {
    setError(null);
    try {
      setPages(await api.statusPages.list());
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const create = async () => {
    if (creating || !pages) return;
    setCreating(true);
    try {
      const page = await api.statusPages.create({ slug: freeSlug(pages), enabled: false, title: 'Neue Statusseite', description: '', range: '90d', monitors: [] });
      navigate(statusPagePath(page.id));
    } catch (cause) {
      toast(errorMessage(cause), 'error');
      setCreating(false);
    }
  };

  const addButton = (
    <button type="button" className="btn btn-icon btn-tinted pressable" aria-label="Neue Statusseite" title="Neue Statusseite" aria-disabled={creating || !pages} onClick={() => void create()}>
      <IconPlus size={20} />
    </button>
  );

  return (
    <Page title="Statusseiten" actions={addButton} subtitle="Zeige anderen ohne Anmeldung, ob deine Dienste laufen.">
      {error && !pages && <ErrorState message={error} onRetry={() => void load()} />}
      {!error && !pages && (
        <div className="group-body">
          <div className="row">
            <SkeletonLines count={2} />
          </div>
        </div>
      )}
      {pages && pages.length === 0 && (
        <div className="placeholder">
          <IconGlobe size={32} className="placeholder-icon" />
          <h2>Noch keine Statusseite</h2>
          <p>Lege für jede Zielgruppe eine eigene Seite an, zum Beispiel eine für Kunden und eine fürs HomeLab.</p>
          <button type="button" className="btn btn-primary" aria-disabled={creating} onClick={() => void create()}>
            Statusseite anlegen
          </button>
        </div>
      )}
      {pages && pages.length > 0 && (
        <Group footer="Jede Seite hat ihre eigene Adresse und zeigt nur die Dienste, die du ihr gibst. Ohne Adresse zeigt /status die erste öffentliche Seite.">
          <ul>
            {pages.map((page) => {
              const shown = draft.pageId === page.id && draft.config ? draft.config : page;
              const unsaved = draft.dirty && draft.pageId === page.id;
              return (
                <li key={page.id}>
                  <a href={statusPagePath(page.id)} className="row sp-page-row pressable" onClick={linkHandler(statusPagePath(page.id))}>
                    <span className="sp-page-text">
                      <span className="sp-page-title">{shown.title || 'Ohne Titel'}</span>
                      <span className="sp-page-meta">
                        {publicPath(page.slug)} · {RANGE_LABEL[shown.range]} · {servicesText(shown.monitors.length)}
                        {unsaved && <span className="sp-page-unsaved"> · Nicht gesichert</span>}
                      </span>
                    </span>
                    <span className={`sp-page-state${page.enabled ? ' is-public' : ''}`}>{page.enabled ? 'Öffentlich' : 'Aus'}</span>
                    <IconChevronRight size={16} className="row-chevron" />
                  </a>
                </li>
              );
            })}
          </ul>
        </Group>
      )}
    </Page>
  );
}

function BackToList() {
  return (
    <a href={LIST_PATH} className="back-link pressable" onClick={linkHandler(LIST_PATH)}>
      <IconChevronLeft size={20} />
      <span>Statusseiten</span>
    </a>
  );
}

export function StatusPageEditor({ id }: { id: string }) {
  const { monitors } = useMonitors();
  const draft = useStatusPageDraft();
  const { config, saved, setConfig, dirty, loadError, fields, formError, saving, load, save, discard, forget } = draft;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const toast = useToast();
  const reduced = useReducedMotion();
  const narrow = useIsNarrow();
  const formRef = useRef<HTMLFormElement>(null);
  const [failedSaves, setFailedSaves] = useState(0);

  // Coming back to edits in progress leaves them alone; a clean page shows what is saved now.
  useEffect(() => {
    void load(id);
  }, [load, id]);

  const onSubmit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (await save()) toast('Statusseite gesichert');
    else setFailedSaves((count) => count + 1);
  };

  // The field to fix can be far below the button that was pressed, so go there once it is rendered.
  useEffect(() => {
    if (failedSaves === 0) return;
    const form = formRef.current;
    const target = form?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? form?.querySelector<HTMLElement>('.form-banner');
    if (!target) return;
    target.scrollIntoView({ block: 'center' });
    if (target.matches('input, textarea')) target.focus({ preventScroll: true });
  }, [failedSaves]);

  const saveButton = (
    <button type="button" className="btn btn-primary btn-compact" aria-disabled={!dirty || saving} onClick={() => void onSubmit()}>
      {saving ? 'Sichert …' : 'Sichern'}
    </button>
  );

  const discardButton = dirty ? (
    <button type="button" className="btn btn-plain btn-compact" onClick={() => setConfirmDiscard(true)}>
      Verwerfen
    </button>
  ) : null;

  const deletePage = async () => {
    setDeleting(true);
    try {
      await api.statusPages.remove(id);
      setConfirmDelete(false);
      forget();
      toast('Statusseite gelöscht');
      navigate(LIST_PATH);
    } catch (cause) {
      toast(errorMessage(cause), 'error');
    } finally {
      setDeleting(false);
    }
  };

  // Edits to another page are still open: one draft at a time, so they get settled first.
  if (dirty && draft.pageId !== id && config) {
    return (
      <Page title="Ungesicherte Änderungen" leading={<BackToList />}>
        <div className="placeholder">
          <p>Die Änderungen an „{config.title || 'Ohne Titel'}“ sind noch nicht gesichert.</p>
          <div className="sp-conflict-actions">
            <a href={statusPagePath(config.id)} className="btn btn-primary" onClick={linkHandler(statusPagePath(config.id))}>
              Weiter bearbeiten
            </a>
            <button
              type="button"
              className="btn btn-plain"
              onClick={() => {
                discard();
                void load(id);
              }}
            >
              Verwerfen
            </button>
          </div>
        </div>
      </Page>
    );
  }

  if (loadError && (!config || draft.pageId !== id)) {
    return (
      <Page title="Statusseite" leading={<BackToList />}>
        <ErrorState message={loadError} onRetry={() => void load(id)} />
      </Page>
    );
  }

  if (!config || draft.pageId !== id) {
    return (
      <Page title="Statusseite" leading={<BackToList />}>
        <div className="group-body">
          <div className="row">
            <SkeletonLines count={3} />
          </div>
        </div>
      </Page>
    );
  }

  const set = (patch: Partial<StatusPageConfig>) => setConfig({ ...config, ...patch });
  const setEntry = (index: number, patch: Partial<StatusPageMonitorConfig>) =>
    set({ monitors: config.monitors.map((entry, position) => (position === index ? { ...entry, ...patch } : entry)) });

  const included = new Set(config.monitors.map((entry) => entry.monitorId));
  const available = (monitors ?? []).filter((monitor) => !included.has(monitor.id));
  const nameOf = (id: string) => monitors?.find((monitor) => monitor.id === id)?.name ?? 'Unbekannter Monitor';
  const groupNames = [...new Set(config.monitors.map((entry) => entry.group).filter(Boolean))];

  // These controls leave or move with the row they belong to, and focus must not go with them.
  const focusAfterUpdate = (find: (form: HTMLFormElement) => HTMLElement | null | undefined) => {
    requestAnimationFrame(() => {
      if (formRef.current) find(formRef.current)?.focus();
    });
  };
  const moveEntry = (event: MouseEvent<HTMLButtonElement>, from: number, to: number) => {
    if (to < 0 || to >= config.monitors.length) return;
    const button = event.currentTarget;
    set({ monitors: move(config.monitors, from, to) });
    focusAfterUpdate(() => button);
  };
  const removeEntry = (index: number) => {
    set({ monitors: config.monitors.filter((_, position) => position !== index) });
    focusAfterUpdate((form) => {
      const removers = form.querySelectorAll<HTMLElement>('.sp-entry .btn-danger');
      return removers[Math.min(index, removers.length - 1)] ?? form.querySelector<HTMLElement>('.sp-available .btn');
    });
  };
  const addEntry = (monitorId: string, publicName: string, group: string, position: number) => {
    set({ monitors: [...config.monitors, { monitorId, publicName, group }] });
    focusAfterUpdate((form) => {
      const adders = form.querySelectorAll<HTMLElement>('.sp-available .btn');
      const removers = form.querySelectorAll<HTMLElement>('.sp-entry .btn-danger');
      return adders[Math.min(position, adders.length - 1)] ?? removers[removers.length - 1];
    });
  };

  return (
    <Page
      title={saved?.title || 'Statusseite'}
      leading={<BackToList />}
      actions={
        <>
          {discardButton}
          {saveButton}
        </>
      }
    >
      <form ref={formRef} className="form-stack" onSubmit={onSubmit} noValidate>
        {formError && (
          <p className="form-banner" role="alert">
            {formError}
          </p>
        )}

        <Group
          footer={
            <a href={publicPath(saved?.slug ?? config.slug)} target="_blank" rel="noopener" className="inline-link">
              Öffentliche Seite ansehen <IconExternal size={14} />
            </a>
          }
        >
          <SwitchRow label="Öffentlich sichtbar" hint={config.enabled ? 'Jeder mit dem Link sieht die Seite.' : 'Besucher sehen nur einen Hinweis.'} checked={config.enabled} onChange={(enabled) => set({ enabled })} />
          <TextRow label="Titel" stacked={narrow} value={config.title} onValue={(title) => set({ title })} error={fields.title} placeholder="Zum Beispiel Mein Dienst" autoCapitalize="sentences" />
          <TextRow
            label="Adresse"
            stacked={narrow}
            value={config.slug}
            onValue={(slug) => set({ slug: slug.toLowerCase() })}
            error={fields.slug}
            hint={`${window.location.origin}${publicPath(config.slug || '…')}`}
            placeholder="zum-beispiel-homelab"
            inputMode="url"
          />
          <TextAreaRow label="Beschreibung" value={config.description} onValue={(description) => set({ description })} error={fields.description} placeholder="Optional" autoCapitalize="sentences" />
        </Group>

        <Group title="Zeitraum" footer={`${RANGE_HINT[config.range]} Darunter steht die Verfügbarkeit über den ganzen Zeitraum.`}>
          <div className="row sp-range">
            <Segmented label="Zeitraum der Balken" value={config.range} onChange={(range) => set({ range })} options={RANGE_OPTIONS} />
          </div>
        </Group>

        <Group
          title="Dienste auf der Seite"
          footer="Wähle einen Anzeigenamen, der das Ziel nicht verrät: „Website“ statt „db-prod-3.intern“. Adressen und Fehlermeldungen erscheinen nie öffentlich. Die Gruppe ist mit der des Monitors vorbelegt und wird erst mit dem Sichern öffentlich."
        >
          {config.monitors.length === 0 ? (
            <div className="row row-muted">Noch keine Dienste ausgewählt.</div>
          ) : (
            <ul>
              {config.monitors.map((entry, index) => (
                <motion.li
                  key={entry.monitorId}
                  layout={reduced ? false : 'position'}
                  transition={SPRING_DEFAULT}
                  className="sp-entry"
                >
                  <div className="sp-entry-head">
                    <span className="sp-entry-source">{nameOf(entry.monitorId)}</span>
                    <div className="sp-entry-actions">
                      <button type="button" className="btn btn-icon btn-compact-icon pressable" aria-label={`${entry.publicName || nameOf(entry.monitorId)} nach oben`} aria-disabled={index === 0} onClick={(event) => moveEntry(event, index, index - 1)}>
                        <IconArrowUp size={16} />
                      </button>
                      <button type="button" className="btn btn-icon btn-compact-icon pressable" aria-label={`${entry.publicName || nameOf(entry.monitorId)} nach unten`} aria-disabled={index === config.monitors.length - 1} onClick={(event) => moveEntry(event, index, index + 1)}>
                        <IconArrowDown size={16} />
                      </button>
                      <button type="button" className="btn btn-icon btn-compact-icon btn-danger pressable" aria-label={`${entry.publicName || nameOf(entry.monitorId)} entfernen`} onClick={() => removeEntry(index)}>
                        <IconMinus size={16} />
                      </button>
                    </div>
                  </div>
                  <div className="sp-entry-fields">
                  <TextRow label="Anzeigename" stacked={narrow} value={entry.publicName} onValue={(publicName) => setEntry(index, { publicName })} error={fields[`monitors.${index}.publicName`]} autoCapitalize="sentences" />
                  <TextRow label="Gruppe" stacked={narrow} value={entry.group} onValue={(group) => setEntry(index, { group })} error={fields[`monitors.${index}.group`]} placeholder="Optional" list="sp-groups" autoCapitalize="sentences" />
                  </div>
                </motion.li>
              ))}
            </ul>
          )}
          <datalist id="sp-groups">
            {groupNames.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </Group>

        {monitors && monitors.length === 0 && (
          <div className="placeholder">
            <p>Du hast noch keine Monitore, die du zeigen könntest.</p>
            <a href="/" className="btn btn-tinted" onClick={linkHandler('/')}>
              Monitor anlegen
            </a>
          </div>
        )}

        {available.length > 0 && (
          <Group title="Weitere Monitore">
            <ul>
              {available.map((monitor, position) => (
                <li className="row sp-available" key={monitor.id}>
                  <StatusSymbol status={monitor.status} size={18} />
                  <span className="sp-available-name">{monitor.name}</span>
                  <button
                    type="button"
                    className="btn btn-tinted btn-compact pressable"
                    aria-label={`${monitor.name} hinzufügen`}
                    onClick={() => addEntry(monitor.id, monitor.name, monitor.group, position)}
                  >
                    <IconPlus size={16} />
                    Hinzufügen
                  </button>
                </li>
              ))}
            </ul>
          </Group>
        )}

        <Group>
          <div className="row">
            <button
              type="button"
              className="row-button row-button-danger"
              onClick={(event) => {
                deleteTrigger.current = event.currentTarget;
                setConfirmDelete(true);
              }}
            >
              Statusseite löschen
            </button>
          </div>
        </Group>
      </form>

      <Confirm
        open={confirmDelete}
        title={`„${saved?.title || config.title || 'Statusseite'}“ löschen?`}
        text={`Die Adresse ${publicPath(saved?.slug ?? config.slug)} zeigt danach nichts mehr. Die Monitore und ihr Verlauf bleiben.`}
        confirmLabel="Löschen"
        danger
        busy={deleting}
        trigger={deleteTrigger.current}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => void deletePage()}
      />

      <Confirm
        open={confirmDiscard}
        title="Änderungen verwerfen?"
        text="Die Statusseite bleibt dann so, wie sie zuletzt gesichert wurde."
        confirmLabel="Verwerfen"
        danger
        onCancel={() => setConfirmDiscard(false)}
        onConfirm={() => {
          setConfirmDiscard(false);
          discard();
          // The button that opened this dialog leaves with the edits.
          requestAnimationFrame(() => document.querySelector<HTMLElement>('.page h1')?.focus());
        }}
      />
    </Page>
  );
}
