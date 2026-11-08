import { useRef, useState, type FormEvent } from 'react';
import type { AuthState } from '../../../shared/api.ts';
import { ApiFailure, errorMessage } from '../lib/http.ts';
import { api } from './api.ts';
import { IconPulse } from './icons.tsx';
import { TextRow } from './ui.tsx';

type Props = { setupRequired: boolean; onAuthenticated: (state: AuthState) => void };

export function AuthScreen({ setupRequired, onAuthenticated }: Props) {
  const [setupToken, setSetupToken] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFields({});
    setFormError(null);
    try {
      const state = setupRequired
        ? await api.auth.setup({ setupToken: setupToken.trim(), username: username.trim(), password })
        : await api.auth.login({ username: username.trim(), password });
      onAuthenticated(state);
    } catch (cause) {
      if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) setFields(cause.fields);
      else setFormError(errorMessage(cause));
      setBusy(false);
      // Back to the field to fix, with a wrong password ready to be typed over.
      requestAnimationFrame(() => {
        const form = formRef.current;
        const field = form?.querySelector<HTMLInputElement>('[aria-invalid="true"]') ?? form?.querySelector<HTMLInputElement>('input[type="password"]');
        field?.focus();
        field?.select();
      });
    }
  };

  return (
    <main className="auth">
      <form ref={formRef} className="auth-card" onSubmit={onSubmit} noValidate>
        <div className="auth-mark" aria-hidden="true">
          <IconPulse size={30} />
        </div>
        <h1>{setupRequired ? 'Willkommen bei PK95 Uptime' : 'Anmelden'}</h1>
        <p className="auth-lead">
          {setupRequired
            ? 'Lege das Administrationskonto an. Den Einmal-Token hat der Server beim Start in sein Log geschrieben.'
            : 'Melde dich an, um deine Monitore zu sehen.'}
        </p>

        {formError && (
          <p className="form-banner" role="alert">
            {formError}
          </p>
        )}

        <div className="group-body">
          {setupRequired && (
            <TextRow label="Setup-Token" value={setupToken} onValue={setSetupToken} error={fields.setupToken} autoComplete="off" autoFocus />
          )}
          <TextRow label="Benutzer" value={username} onValue={setUsername} error={fields.username} autoComplete="username" autoFocus={!setupRequired} />
          <TextRow
            label="Passwort"
            type="password"
            value={password}
            onValue={setPassword}
            error={fields.password}
            hint={setupRequired ? 'Mindestens 10 Zeichen' : undefined}
            autoComplete={setupRequired ? 'new-password' : 'current-password'}
          />
        </div>

        <button type="submit" className="btn btn-primary btn-wide auth-submit" aria-disabled={busy}>
          {busy ? 'Einen Moment …' : setupRequired ? 'Konto anlegen' : 'Anmelden'}
        </button>
      </form>
    </main>
  );
}
