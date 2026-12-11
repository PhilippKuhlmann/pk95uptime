import { useRef, useState, type FormEvent } from 'react';
import type { AuthState } from '../../../shared/api.ts';
import { Button, ErrorBanner, FieldError, PasswordInput, TextInput } from '../kit/kit.tsx';
import { APP_NAME, LOGO, ThemeToggle } from '../kit/Layout.tsx';
import { ApiFailure, errorMessage } from '../lib/http.ts';
import { api } from './api.ts';

type Props = { setupRequired: boolean; version: string; onAuthenticated: (state: AuthState) => void };

const LABEL = 'block font-mono text-[11px] uppercase tracking-[0.12em] text-gray-500 dark:text-gray-400';
const TAGLINE = 'Überwacht Webseiten, Server und Dienste, meldet Ausfälle und zeigt sie auf Statusseiten.';

/**
 * The login page of the UI kit (ui-kit/templates/login.html). Before the first login it creates the
 * admin account with the one-time setup token from the server log.
 */
export function LoginPage({ setupRequired, version, onAuthenticated }: Props) {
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
    <div className="relative">
      <div className="absolute top-3 right-3 z-20 flex items-center gap-2">
        <ThemeToggle className="bar-btn text-gray-500 dark:text-gray-400 hover:bg-white/70 dark:hover:bg-gray-800" />
      </div>

      <div className="relative grid min-h-screen items-center gap-10 overflow-hidden px-5 py-16 sm:px-10 lg:px-12 xl:gap-12 xl:px-16 bg-linear-to-b from-chathams-blue-50 to-chathams-blue-100 dark:from-gray-900 dark:to-cerulean-950">
        <div className="netzplan-raster pointer-events-none absolute inset-0 opacity-60 text-chathams-blue-100 dark:text-cerulean-950" />

        <main className="relative z-10 mx-auto w-full max-w-md rounded-lg border border-chathams-blue-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-800">
          <div className="flex items-center justify-between gap-4 border-b border-chathams-blue-100 px-6 py-3 font-mono text-[11px] uppercase tracking-[0.15em] text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <span>{setupRequired ? 'Einrichtung' : 'Anmeldung'}</span>
            <span className="normal-case">{version}</span>
          </div>

          <div className="px-6 py-8">
            <h1 className="mb-8 flex items-center gap-3">
              <img src={LOGO} alt="" width={44} height={44} className="h-11 w-11 shrink-0" />
              <span className="font-CoconPro text-lg uppercase tracking-[0.13em] text-chathams-blue-800 sm:text-xl dark:text-gray-100">PK95 {APP_NAME}</span>
            </h1>

            {setupRequired && (
              <p className="mb-6 text-sm leading-relaxed text-gray-600 dark:text-gray-300">
                Lege das Administrationskonto an. Den Einmal-Token hat der Server beim Start in sein Log geschrieben.
              </p>
            )}

            <form ref={formRef} onSubmit={onSubmit} noValidate>
              <ErrorBanner message={formError} />

              {setupRequired && (
                <div className="mb-5">
                  <label className={LABEL} htmlFor="setup-token">
                    Setup-Token
                  </label>
                  <TextInput
                    id="setup-token"
                    className="mt-1.5 block w-full font-mono"
                    value={setupToken}
                    onChange={(event) => setSetupToken(event.target.value)}
                    invalid={Boolean(fields.setupToken)}
                    aria-describedby={fields.setupToken ? 'setup-token-error' : undefined}
                    autoComplete="off"
                    spellCheck={false}
                    required
                    autoFocus
                  />
                  <FieldError message={fields.setupToken} id="setup-token-error" />
                </div>
              )}

              <div>
                <label className={LABEL} htmlFor="username">
                  Benutzername
                </label>
                <TextInput
                  id="username"
                  className="mt-1.5 block w-full"
                  type="text"
                  name="username"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  invalid={Boolean(fields.username)}
                  aria-describedby={fields.username ? 'username-error' : undefined}
                  autoComplete="username"
                  required
                  autoFocus={!setupRequired}
                />
                <FieldError message={fields.username} id="username-error" />
              </div>

              <div className="mt-5">
                <label className={LABEL} htmlFor="password">
                  Passwort
                </label>
                <PasswordInput
                  id="password"
                  className="mt-1.5"
                  name="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  invalid={Boolean(fields.password)}
                  aria-describedby={[setupRequired ? 'password-help' : '', fields.password ? 'password-error' : ''].filter(Boolean).join(' ') || undefined}
                  autoComplete={setupRequired ? 'new-password' : 'current-password'}
                  required
                />
                {setupRequired && (
                  <span id="password-help" className="mt-1 block text-xs text-gray-500 dark:text-gray-400">
                    Mindestens 10 Zeichen
                  </span>
                )}
                <FieldError message={fields.password} id="password-error" />
              </div>

              <Button type="submit" size="blatt" className="mt-7" disabled={busy} busy={busy}>
                {setupRequired ? 'Konto anlegen' : 'Anmelden'}
              </Button>
            </form>
          </div>

          <div className="border-t border-chathams-blue-100 px-6 py-4 text-sm leading-relaxed text-gray-500 dark:border-gray-700 dark:text-gray-400">{TAGLINE}</div>
        </main>
      </div>
    </div>
  );
}
