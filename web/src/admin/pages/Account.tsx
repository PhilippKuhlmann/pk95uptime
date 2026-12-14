import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { browserSupportsWebAuthn, startRegistration, type PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import { Icon } from '../../kit/icons.tsx';
import { Button, PageHeader, TextInput } from '../../kit/kit.tsx';
import { useConfirm, useNotice } from '../../kit/overlays.tsx';
import {
  describePasskey,
  explainPasskeyError,
  PASSKEY_PATHS,
  passkeyCancelled,
  PasskeyHttpError,
  passkeyRequest,
  type PasskeyItem,
} from '../../lib/passkeys.ts';
import { isDemoLocked } from '../../lib/http.ts';

const LABEL = 'block font-medium text-sm text-gray-900 dark:text-gray-100';

/**
 * /account: the passkeys of the user (ui-kit/templates/account.html, behaviour of pk95Passkeys).
 * Adding and removing need the password confirmed in the last 15 minutes: on 423 the page asks
 * for it, posts it to /account/confirm and repeats the action.
 */
export function AccountPage() {
  const notice = useNotice();
  const confirm = useConfirm();
  const [geladen, setGeladen] = useState(false);
  const [verfuegbar, setVerfuegbar] = useState(true);
  const [grund, setGrund] = useState(() =>
    !window.isSecureContext ? 'Passkeys brauchen eine Adresse mit HTTPS. Öffne die App über ihre Domain.' : !browserSupportsWebAuthn() ? 'Dieser Browser unterstützt keine Passkeys.' : '',
  );
  const [liste, setListe] = useState<PasskeyItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [fehler, setFehler] = useState('');
  const [name, setName] = useState('');
  const [passwort, setPasswort] = useState('');
  const [passwortNoetig, setPasswortNoetig] = useState(false);
  const offen = useRef<(() => Promise<string>) | null>(null);
  const passwortRef = useRef<HTMLInputElement>(null);

  const laden = useCallback(async () => {
    try {
      setListe(await passkeyRequest<PasskeyItem[]>('GET', PASSKEY_PATHS.list));
    } catch (e) {
      // 404: the app offers no passkeys here (no HTTPS address configured)
      if (e instanceof PasskeyHttpError && e.status === 404) {
        setVerfuegbar(false);
        setGrund(e.message || 'Passkeys sind hier nicht eingerichtet: Die App braucht dafür ihre Adresse mit HTTPS (PK95_UI_URL).');
      } else {
        setFehler(explainPasskeyError(e, ''));
      }
    }
    setGeladen(true);
  }, []);

  useEffect(() => {
    void laden();
  }, [laden]);

  useEffect(() => {
    if (passwortNoetig) passwortRef.current?.focus();
  }, [passwortNoetig]);

  const bereit = verfuegbar && grund === '';

  // 423: the server wants the password first, then the same action runs again.
  const ausfuehren = async (action: () => Promise<string>) => {
    setBusy(true);
    setFehler('');
    try {
      const text = await action();
      await laden();
      notice('success', text);
    } catch (e) {
      if (e instanceof PasskeyHttpError && e.status === 423) {
        offen.current = action;
        setPasswortNoetig(true);
      } else if (!passkeyCancelled(e) && !isDemoLocked(e)) {
        setFehler(explainPasskeyError(e, 'Der Passkey ließ sich nicht anlegen. Bitte versuche es noch einmal.'));
      }
    } finally {
      setBusy(false);
    }
  };

  const hinzufuegen = (event: FormEvent) => {
    event.preventDefault();
    const chosen = name.trim();
    void ausfuehren(async () => {
      const { options } = await passkeyRequest<{ options: PublicKeyCredentialCreationOptionsJSON }>('GET', PASSKEY_PATHS.registerOptions);
      const credential = await startRegistration({ optionsJSON: options });
      await passkeyRequest('POST', PASSKEY_PATHS.list, { name: chosen, credential });
      setName('');
      return 'Passkey hinzugefügt. Du kannst dich ab jetzt damit anmelden.';
    });
  };

  const entfernen = (p: PasskeyItem) => {
    confirm({
      title: 'Passkey entfernen?',
      text: `Mit „${p.name}“ kannst du dich danach nicht mehr anmelden. Den Eintrag auf deinem Gerät löschst du dort selbst.`,
      button: 'Entfernen',
      ok: () =>
        void ausfuehren(async () => {
          await passkeyRequest('DELETE', `${PASSKEY_PATHS.list}/${encodeURIComponent(p.id)}`);
          return 'Passkey entfernt.';
        }),
    });
  };

  const abbrechen = () => {
    setPasswort('');
    setPasswortNoetig(false);
    offen.current = null;
    setFehler('');
  };

  const bestaetigen = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFehler('');
    try {
      await passkeyRequest('POST', PASSKEY_PATHS.confirm, { password: passwort });
    } catch (e) {
      setFehler(explainPasskeyError(e, 'Das Passwort ist falsch.'));
      setBusy(false);
      return;
    }
    const action = offen.current;
    abbrechen();
    if (action) await ausfuehren(action);
    else setBusy(false);
  };

  return (
    <>
      <PageHeader title="Passkeys" sub="Melde dich mit Fingerabdruck, Gesicht oder Geräte-PIN an statt mit dem Passwort. Das Passwort bleibt als Ersatz gültig." />

      <section className="m-3 rounded-xl border border-gray-200 bg-white p-5 shadow-xs sm:p-6 dark:border-gray-700 dark:bg-gray-800" data-passkeys>
        {liste.length > 0 && (
          <ul className="mb-4 divide-y divide-gray-100 rounded-lg border border-gray-200 dark:divide-gray-700 dark:border-gray-700">
            {liste.map((p) => (
              <li key={p.id} className="flex items-center gap-3 px-4 py-3" data-passkey>
                <Icon name="key" className="h-5 w-5 shrink-0 text-gray-400" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">{p.name}</div>
                  <div className="text-xs text-gray-500 dark:text-gray-400">{describePasskey(p)}</div>
                </div>
                <Button color="gray" size="sm" disabled={busy} aria-label={`Passkey ${p.name} entfernen`} onClick={() => entfernen(p)}>
                  <Icon name="trash" className="h-4 w-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}

        {geladen && liste.length === 0 && verfuegbar && <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">Noch kein Passkey angelegt.</p>}

        {grund && (
          <p
            className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-100"
            data-passkey-hint
          >
            {grund}
          </p>
        )}

        {geladen && bereit && !passwortNoetig && (
          <form className="flex flex-wrap items-end gap-3" onSubmit={hinzufuegen}>
            <div className="flex min-w-0 flex-1 flex-col sm:max-w-sm">
              <label className={LABEL} htmlFor="passkey-name">
                Name
              </label>
              <TextInput
                id="passkey-name"
                type="text"
                className="mt-1 w-full"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={60}
                required
                placeholder="z. B. MacBook"
                autoComplete="off"
              />
            </div>
            <Button type="submit" size="feld" disabled={busy}>
              Passkey hinzufügen
            </Button>
          </form>
        )}

        {passwortNoetig && (
          <form className="rounded-lg border border-gray-200 p-4 dark:border-gray-700" onSubmit={(event) => void bestaetigen(event)} data-passkey-confirm>
            <label className={LABEL} htmlFor="passkey-password">
              Zur Sicherheit: aktuelles Passwort
            </label>
            <div className="mt-1 flex flex-wrap items-center gap-3">
              <TextInput
                id="passkey-password"
                type="password"
                ref={passwortRef}
                className="min-w-40 flex-1 sm:max-w-sm"
                value={passwort}
                onChange={(event) => setPasswort(event.target.value)}
                autoComplete="current-password"
              />
              <Button type="submit" size="feld" disabled={busy}>
                Bestätigen
              </Button>
              <Button color="gray" size="feld" onClick={abbrechen}>
                Abbrechen
              </Button>
            </div>
          </form>
        )}

        {fehler && (
          <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400" data-passkey-error>
            {fehler}
          </p>
        )}
      </section>
    </>
  );
}
