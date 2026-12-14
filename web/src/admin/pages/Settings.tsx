import { useRef, useState, type FormEvent } from 'react';
import { Button, ErrorBanner, Field, FormSection, Kv, PageHeader, Panel, PasswordInput } from '../../kit/kit.tsx';
import { useNotice } from '../../kit/overlays.tsx';
import { ApiFailure, errorMessage, isDemoLocked } from '../../lib/http.ts';
import { api } from '../api.ts';

/** Account and password. Logging out is also in the user menu of the top bar. */
export function SettingsPage({ username, onLoggedOut }: { username: string | null; onLoggedOut: () => void }) {
  const notice = useNotice();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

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
    if (saving) return;
    setFormError(null);
    const missing: Record<string, string> = {};
    if (!currentPassword) missing.currentPassword = 'Bitte das aktuelle Passwort eingeben';
    if (!newPassword) missing.newPassword = 'Bitte ein neues Passwort eingeben';
    else if (newPassword !== repeat) missing.repeat = 'Die beiden Eingaben stimmen nicht überein';
    if (Object.keys(missing).length > 0) {
      setFields(missing);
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
      notice('success', 'Passwort geändert. Andere Sitzungen sind beendet.');
    } catch (cause) {
      if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) {
        setFields(cause.fields);
        focusInvalidField();
      } else if (!isDemoLocked(cause)) {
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
      notice('error', errorMessage(cause));
      setLeaving(false);
    }
  };

  return (
    <div>
      <PageHeader title="Einstellungen" sub="Dein Konto für die Verwaltung von PK95 Uptime." />

      <Panel className="m-3">
        <table className="w-full max-w-md text-sm">
          <tbody>
            <Kv label="Angemeldet als" value={username ?? '–'} />
          </tbody>
        </table>
        <Button color="gray" size="sm" className="mt-3" onClick={() => void logout()} busy={leaving} disabled={leaving}>
          Abmelden
        </Button>
      </Panel>

      <Panel className="m-3">
        <form ref={formRef} onSubmit={onSubmit} noValidate>
          <FormSection title="Passwort ändern" first />
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">Mindestens 10 Zeichen. Alle anderen Sitzungen werden danach beendet.</p>
          <ErrorBanner message={formError} className="mt-3" />
          <input type="text" name="username" autoComplete="username" value={username ?? ''} readOnly hidden />
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
            <Field label="Aktuelles Passwort" error={fields.currentPassword}>
              {(ids) => (
                <PasswordInput
                  id={ids.id}
                  aria-describedby={ids.describedBy}
                  invalid={ids.invalid}
                  className="mt-1"
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  autoComplete="current-password"
                />
              )}
            </Field>
            <Field label="Neues Passwort" error={fields.newPassword}>
              {(ids) => (
                <PasswordInput id={ids.id} aria-describedby={ids.describedBy} invalid={ids.invalid} className="mt-1" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} autoComplete="new-password" />
              )}
            </Field>
            <Field label="Neues Passwort wiederholen" error={fields.repeat}>
              {(ids) => <PasswordInput id={ids.id} aria-describedby={ids.describedBy} invalid={ids.invalid} className="mt-1" value={repeat} onChange={(event) => setRepeat(event.target.value)} autoComplete="new-password" />}
            </Field>
          </div>
          <div className="mt-5 flex justify-end">
            <Button type="submit" busy={saving} disabled={saving}>
              Passwort ändern
            </Button>
          </div>
        </form>
      </Panel>
    </div>
  );
}
