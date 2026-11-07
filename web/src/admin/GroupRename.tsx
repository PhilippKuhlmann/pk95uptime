import { useEffect, useRef, useState, type FormEvent } from 'react';
import { sameGroupName } from '../lib/groups.ts';
import { ApiFailure, errorMessage } from '../lib/http.ts';
import { api } from './api.ts';
import { Sheet } from './Sheet.tsx';
import { useMonitors } from './store.tsx';
import { TextRow, useToast } from './ui.tsx';

export type RenameTarget = { group: string; trigger: HTMLElement };

function toastText(to: string, merged: boolean): string {
  if (to === '') return 'Gruppe aufgelöst';
  return merged ? 'Gruppen zusammengeführt' : 'Gruppe umbenannt';
}

/** The button says what will happen: only one of the three keeps the group as it is. */
function submitLabel(name: string, mergesInto: string | undefined): string {
  if (name === '') return 'Gruppe auflösen';
  return mergesInto ? 'Zusammenführen' : 'Umbenennen';
}

function RenameForm({
  group,
  names,
  onCancel,
  onRenamed,
}: {
  group: string;
  names: string[];
  onCancel: () => void;
  onRenamed: (from: string, to: string, targetExisted: boolean) => void;
}) {
  const { upsert } = useMonitors();
  const toast = useToast();
  const [name, setName] = useState(group);
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  const trimmed = name.trim();
  const mergesInto = names.find((other) => other !== group && sameGroupName(other, trimmed));
  const hint = trimmed === '' ? 'Die Monitore haben dann keine Gruppe mehr.' : mergesInto ? `Die Monitore kommen zur vorhandenen Gruppe „${mergesInto}“.` : undefined;

  // After the commit, when the field is marked. Every new attempt clears the error first.
  useEffect(() => {
    if (fieldError) formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [fieldError]);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    if (trimmed === group) {
      onCancel();
      return;
    }
    setSaving(true);
    setFieldError(undefined);
    setFormError(null);
    try {
      const result = await api.monitors.renameGroup({ from: group, to: name });
      for (const monitor of result.monitors) upsert(monitor);
      const merged = mergesInto !== undefined;
      toast(toastText(result.group, merged));
      onRenamed(group, result.group, merged || result.group === '');
    } catch (cause) {
      const message = cause instanceof ApiFailure ? cause.fields.to : undefined;
      if (message) setFieldError(message);
      else setFormError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form ref={formRef} className="alert" onSubmit={onSubmit} noValidate>
      <h2>Gruppe umbenennen</h2>
      {formError && (
        <p className="form-banner" role="alert">
          {formError}
        </p>
      )}
      <div className="group-body rename-field">
        <TextRow label="Name" value={name} onValue={setName} error={fieldError} hint={fieldError ? undefined : hint} placeholder="Keine" stacked autoCapitalize="sentences" autoComplete="off" data-autofocus onFocus={(event) => event.target.select()} />
      </div>
      <div className="alert-actions">
        <button type="button" className="btn" onClick={onCancel}>
          Abbrechen
        </button>
        <button type="submit" className="btn btn-primary" aria-disabled={saving}>
          {saving ? 'Sichert …' : submitLabel(trimmed, mergesInto)}
        </button>
      </div>
    </form>
  );
}

export function GroupRenameDialog({
  target,
  names,
  onClose,
  onRenamed,
}: {
  target: RenameTarget | null;
  names: string[];
  onClose: () => void;
  onRenamed: (from: string, to: string, targetExisted: boolean) => void;
}) {
  // Stays on screen while the dialog leaves.
  const [shown, setShown] = useState(target);
  if (target && target !== shown) setShown(target);
  if (!shown) return null;
  return (
    <Sheet open={target !== null} onClose={onClose} onExited={() => setShown(null)} variant="alert" label="Gruppe umbenennen" trigger={shown.trigger}>
      <RenameForm key={shown.group} group={shown.group} names={names} onCancel={onClose} onRenamed={onRenamed} />
    </Sheet>
  );
}
