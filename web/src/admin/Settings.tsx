import { useRef, useState, type FormEvent } from 'react';
import { ApiFailure, errorMessage } from '../lib/http.ts';
import { api } from './api.ts';
import { Confirm } from './Sheet.tsx';
import { useStatusPageDraft } from './statusPageDraft.tsx';
import { Group, Page, TextRow, useToast } from './ui.tsx';

export function SettingsPage({ username, onLoggedOut }: { username: string | null; onLoggedOut: () => void }) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const toast = useToast();
  const { dirty: statusPageDirty, discard: discardStatusPage } = useStatusPageDraft();

  // Back to the field to fix, ready to be typed over.
  const focusInvalidField = () => {
    requestAnimationFrame(() => {
      const field = formRef.current?.querySelector<HTMLInputElement>('[aria-invalid="true"]');
      field?.focus();
      field?.select();
    });
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !currentPassword || !newPassword) return;
    setFormError(null);
    if (newPassword !== repeat) {
      setFields({ repeat: 'Die beiden Eingaben stimmen nicht überein' });
      focusInvalidField();
      return;
    }
    setSaving(true);
    setFields({});
    try {
      await api.auth.changePassword({ currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      setRepeat('');
      toast('Passwort geändert, andere Sitzungen sind beendet');
    } catch (cause) {
      if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) {
        setFields(cause.fields);
        focusInvalidField();
      } else {
        setFormError(errorMessage(cause));
      }
    } finally {
      setSaving(false);
    }
  };

  const logout = async () => {
    if (leaving) return;
    setLeaving(true);
    try {
      await api.auth.logout();
      onLoggedOut();
    } catch (cause) {
      toast(errorMessage(cause), 'error');
      setLeaving(false);
    }
  };

  return (
    <Page title="Konto">
      <Group>
        <div className="row account-row">
          <span className="account-label">Angemeldet als</span>
          <strong>{username ?? '–'}</strong>
        </div>
        <div className="row">
          <button type="button" className="row-button row-button-danger" onClick={() => (statusPageDirty ? setConfirmLogout(true) : void logout())} aria-disabled={leaving}>
            {leaving ? 'Wird abgemeldet …' : 'Abmelden'}
          </button>
        </div>
      </Group>

      <form ref={formRef} onSubmit={onSubmit} noValidate className="form-stack">
        {formError && (
          <p className="form-banner" role="alert">
            {formError}
          </p>
        )}
        <Group title="Passwort ändern" footer="Mindestens 10 Zeichen. Alle anderen Sitzungen werden danach beendet.">
          <input type="text" name="username" autoComplete="username" value={username ?? ''} readOnly hidden />
          <TextRow label="Aktuell" type="password" value={currentPassword} onValue={setCurrentPassword} error={fields.currentPassword} autoComplete="current-password" />
          <TextRow label="Neu" type="password" value={newPassword} onValue={setNewPassword} error={fields.newPassword} autoComplete="new-password" />
          <TextRow label="Wiederholen" type="password" value={repeat} onValue={setRepeat} error={fields.repeat} autoComplete="new-password" />
        </Group>
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" aria-disabled={saving || !currentPassword || !newPassword}>
            {saving ? 'Wird geändert …' : 'Passwort ändern'}
          </button>
        </div>
      </form>

      <Confirm
        open={confirmLogout}
        title="Änderungen verwerfen?"
        text="Deine Änderungen an der Statusseite sind noch nicht gesichert und gehen beim Abmelden verloren."
        confirmLabel="Abmelden"
        danger
        onCancel={() => setConfirmLogout(false)}
        onConfirm={() => {
          setConfirmLogout(false);
          discardStatusPage();
          void logout();
        }}
      />
    </Page>
  );
}
