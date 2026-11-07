import { motion } from 'motion/react';
import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import type { StatusPageConfig, StatusPageMonitorConfig } from '../../../shared/api.ts';
import { useIsNarrow, useReducedMotion } from '../lib/hooks.ts';
import { StatusSymbol } from '../ui/StatusSymbol.tsx';
import { api } from './api.ts';
import { IconArrowDown, IconArrowUp, IconExternal, IconMinus, IconPlus } from './icons.tsx';
import { SPRING_DEFAULT } from './motion.ts';
import { linkHandler } from './router.ts';
import { Confirm } from './Sheet.tsx';
import { useStatusPageDraft } from './statusPageDraft.tsx';
import { useMonitors } from './store.tsx';
import { ErrorState, Group, Page, SkeletonLines, SwitchRow, TextAreaRow, TextRow, useToast } from './ui.tsx';

function move<T>(list: T[], from: number, to: number): T[] {
  const next = [...list];
  const [item] = next.splice(from, 1);
  if (item !== undefined) next.splice(to, 0, item);
  return next;
}

export function StatusPageAdmin() {
  const { monitors } = useMonitors();
  const { config, setConfig, dirty, loadError, fields, formError, saving, load, save, discard } = useStatusPageDraft();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const toast = useToast();
  const reduced = useReducedMotion();
  const narrow = useIsNarrow();
  const formRef = useRef<HTMLFormElement>(null);
  const [failedSaves, setFailedSaves] = useState(0);

  // Coming back to edits in progress leaves them alone; a clean page shows what is saved now.
  useEffect(() => {
    void load();
  }, [load]);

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

  if (loadError && !config) {
    return (
      <Page title="Statusseite">
        <ErrorState message={loadError} onRetry={() => void load()} />
      </Page>
    );
  }

  if (!config) {
    return (
      <Page title="Statusseite">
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
      title="Statusseite"
      leading={discardButton}
      actions={saveButton}
      subtitle="Zeige anderen ohne Anmeldung, ob deine Dienste laufen."
    >
      <form ref={formRef} className="form-stack" onSubmit={onSubmit} noValidate>
        {formError && (
          <p className="form-banner" role="alert">
            {formError}
          </p>
        )}

        <Group
          footer={
            <a href="/status" target="_blank" rel="noopener" className="inline-link">
              Öffentliche Seite ansehen <IconExternal size={14} />
            </a>
          }
        >
          <SwitchRow label="Öffentlich sichtbar" hint={config.enabled ? 'Jeder mit dem Link sieht die Seite.' : 'Besucher sehen nur einen Hinweis.'} checked={config.enabled} onChange={(enabled) => set({ enabled })} />
          <TextRow label="Titel" stacked={narrow} value={config.title} onValue={(title) => set({ title })} error={fields.title} placeholder="Zum Beispiel Mein Dienst" autoCapitalize="sentences" />
          <TextAreaRow label="Beschreibung" value={config.description} onValue={(description) => set({ description })} error={fields.description} placeholder="Optional" autoCapitalize="sentences" />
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
      </form>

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
