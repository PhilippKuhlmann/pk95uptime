import { useEffect, useMemo, useRef, useState, type FormEvent, type InputHTMLAttributes } from 'react';
import type { Channel, CheckResult, DnsRecordType, MonitorConfig, MonitorDetail, MonitorInput, MonitorType } from '../../../shared/api.ts';
import { Button, Checkbox, ErrorBanner, Field, FormSection, Select, TextInput, cx } from '../kit/kit.tsx';
import { Icon } from '../kit/icons.tsx';
import { Modal, useNotice } from '../kit/overlays.tsx';
import { formatLatency } from '../lib/format.ts';
import { groupNames } from '../lib/groups.ts';
import { ApiFailure, errorMessage, isDemoLocked } from '../lib/http.ts';
import { draftFrom, emptyDraft, type Draft } from '../lib/monitorDraft.ts';
import { api } from './api.ts';
import { linkHandler } from './router.ts';
import { TYPE_LABELS } from './status.tsx';
import { useMonitors } from './store.tsx';

const TYPES = Object.entries(TYPE_LABELS) as [MonitorType, string][];
const DNS_TYPES: DnsRecordType[] = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS'];

/** An empty number field becomes NaN, which JSON turns into null and the server answers at the field. */
const numeric = (value: string): number => (value.trim() === '' ? Number.NaN : Number(value.replace(',', '.')));

function configFrom(draft: Draft): MonitorConfig {
  switch (draft.type) {
    case 'http':
      return {
        type: 'http',
        url: draft.url.trim(),
        method: draft.method,
        acceptedStatus: draft.acceptedStatus,
        keyword: draft.method === 'GET' && draft.keyword ? draft.keyword : undefined,
        keywordInverted: draft.method === 'GET' && draft.keyword ? draft.keywordInverted : undefined,
        followRedirects: draft.followRedirects,
        ignoreTlsErrors: draft.ignoreTlsErrors,
        certWarnDays: numeric(draft.certWarnDays),
      };
    case 'tcp':
      return { type: 'tcp', host: draft.host.trim(), port: numeric(draft.port) };
    case 'ping':
      return { type: 'ping', host: draft.host.trim() };
    case 'dns':
      return { type: 'dns', host: draft.host.trim(), recordType: draft.recordType, expected: draft.expected.trim() || undefined, resolver: draft.resolver.trim() || undefined };
    case 'push':
      return { type: 'push', graceSeconds: numeric(draft.graceSeconds) };
    case 'certificate':
      return { type: 'certificate', host: draft.host.trim(), port: numeric(draft.certPort), warnDays: numeric(draft.warnDays) };
  }
}

function inputFrom(draft: Draft, interval: string): MonitorInput {
  return {
    name: draft.name.trim(),
    group: draft.group,
    intervalSeconds: numeric(interval),
    timeoutSeconds: numeric(draft.timeoutSeconds),
    retries: numeric(draft.retries),
    retryIntervalSeconds: numeric(draft.retryIntervalSeconds),
    config: configFrom(draft),
    channelIds: draft.channelIds,
  };
}

type Ids = { id: string; describedBy: string | undefined; invalid: boolean };
type TextKey = { [K in keyof Draft]: Draft[K] extends string ? K : never }[keyof Draft];

const NUMBER = { type: 'number', inputMode: 'numeric' } as const;

type Props = {
  /** null: a new monitor. */
  monitor: MonitorDetail | null;
  onClose: () => void;
  onSaved?: (saved: MonitorDetail) => void;
};

/** "Neuer Monitor" / "Monitor bearbeiten" as in Core (monitors.blade.php), plus channels and "Testen". */
export function MonitorFormDialog({ monitor, onClose, onSaved }: Props) {
  const { monitors, upsert } = useMonitors();
  const notice = useNotice();
  const editing = monitor !== null;
  const initial = useMemo(() => (monitor ? draftFrom(monitor) : emptyDraft()), [monitor]);
  const [draft, setDraft] = useState(initial);
  // Core takes the interval as a number field; the draft keeps a number, so the text lives here.
  const [interval, setIntervalText] = useState(String(initial.intervalSeconds));
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<CheckResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [baseline, setBaseline] = useState(() => JSON.stringify(initial));

  useEffect(() => {
    let cancelled = false;
    api.channels
      .list()
      .then((list) => {
        if (cancelled) return;
        setChannels(list);
        if (!editing) {
          // Pre-select defaults and move the baseline with it: this choice is not a user edit.
          const defaults = list.filter((channel) => channel.defaultForNewMonitors).map((channel) => channel.id);
          setDraft((current) => ({ ...current, channelIds: defaults }));
          setBaseline((current) => JSON.stringify({ ...JSON.parse(current), channelIds: defaults }));
        }
      })
      .catch(() => {
        if (!cancelled) setChannels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [editing]);

  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setTestResult(null);
    setTestError(null);
  };

  // After the commit, when the marked field is there.
  useEffect(() => {
    if (Object.keys(fields).length > 0) bodyRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [fields]);

  const showErrors = (cause: unknown) => {
    if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) setFields(cause.fields);
    else if (!isDemoLocked(cause)) setFormError(errorMessage(cause));
  };

  const onTest = async () => {
    if (testing) return;
    setTesting(true);
    setFields({});
    setFormError(null);
    setTestError(null);
    setTestResult(null);
    try {
      setTestResult(await api.monitors.test({ timeoutSeconds: numeric(draft.timeoutSeconds), config: configFrom(draft) }));
    } catch (cause) {
      if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) showErrors(cause);
      else setTestError(errorMessage(cause));
    } finally {
      setTesting(false);
    }
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setFields({});
    setFormError(null);
    try {
      const input = inputFrom(draft, interval);
      const saved = monitor ? await api.monitors.update(monitor.id, input) : await api.monitors.create(input);
      upsert(saved);
      notice('success', monitor ? 'Monitor gespeichert.' : 'Monitor angelegt.');
      onSaved?.(saved);
      onClose();
    } catch (cause) {
      showErrors(cause);
      setSaving(false);
    }
  };

  const groups = groupNames(monitors ?? []);
  const isPush = draft.type === 'push';
  const error = (path: string) => fields[path] ?? null;
  const text =
    (key: TextKey, { className, ...extra }: InputHTMLAttributes<HTMLInputElement> = {}) =>
    (ids: Ids) => (
      <TextInput
        id={ids.id}
        aria-describedby={ids.describedBy}
        invalid={ids.invalid}
        value={draft[key]}
        onChange={(event) => update(key, event.target.value)}
        className={cx('mt-1 w-full', className)}
        autoComplete="off"
        {...extra}
      />
    );

  const outcome = testResult ?? (testError ? { status: 'down' as const, latencyMs: null, message: testError } : null);
  const outcomeTitle = testError ? 'Test nicht möglich' : outcome?.status === 'down' ? 'Fehlgeschlagen' : outcome?.status === 'warn' ? 'Erreichbar, mit Warnung' : 'Erfolgreich';
  const testActions = !isPush && (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
      <Button color="gray" onClick={() => void onTest()} busy={testing} disabled={testing}>
        Testen
      </Button>
      <span aria-live="polite" className="min-w-0 flex-1 text-sm">
        {outcome && (
          <span
            className={cx(
              'flex items-start gap-1.5',
              outcome.status === 'down' ? 'text-rose-700 dark:text-rose-300' : outcome.status === 'warn' ? 'text-amber-700 dark:text-amber-300' : 'text-green-700 dark:text-green-300',
            )}
          >
            <Icon name={outcome.status === 'down' ? 'x' : outcome.status === 'warn' ? 'warn' : 'check'} className="mt-0.5 h-4 w-4 shrink-0" sw={2} />
            <span className="min-w-0 break-words">
              <span className="font-semibold">{outcomeTitle}</span>
              {outcome.latencyMs !== null && ` · ${formatLatency(outcome.latencyMs)}`}
              {outcome.message && <span className="block text-gray-600 dark:text-gray-300">{outcome.message}</span>}
            </span>
          </span>
        )}
      </span>
    </div>
  );

  return (
    <Modal
      title={editing ? 'Monitor bearbeiten' : 'Neuer Monitor'}
      onClose={onClose}
      onSubmit={onSubmit}
      busy={saving}
      size="2xl"
      dirty={JSON.stringify(draft) !== baseline || interval !== String(initial.intervalSeconds)}
      actions={testActions}
    >
      <div ref={bodyRef}>
        <ErrorBanner message={formError} />

        <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
          <Field label="Name" required error={error('name')}>
            {text('name')}
          </Field>
          <Field label="Gruppe" help="Leer = ohne Gruppe" error={error('group')}>
            {(ids) => (
              <>
                {text('group', { list: 'monitor-groups' })(ids)}
                <datalist id="monitor-groups">
                  {groups.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              </>
            )}
          </Field>
          <Field label="Typ" error={error('config.type')}>
            {(ids) => (
              <Select id={ids.id} value={draft.type} onChange={(event) => update('type', event.target.value as MonitorType)} className="mt-1" disabled={editing}>
                {TYPES.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>

        <FormSection title="Ziel" />
        <div className="mt-3 grid grid-cols-1 gap-4 md:grid-cols-3">
          {draft.type === 'http' && (
            <>
              <Field label="URL" required error={error('config.url')} className="md:col-span-2">
                {text('url', { className: 'font-mono', inputMode: 'url', placeholder: 'https://example.com' })}
              </Field>
              <Field label="Methode" error={error('config.method')}>
                {(ids) => (
                  <Select id={ids.id} value={draft.method} onChange={(event) => update('method', event.target.value as Draft['method'])} className="mt-1">
                    <option>GET</option>
                    <option>HEAD</option>
                  </Select>
                )}
              </Field>
              <Field label="Erwartete Statuscodes" help="z. B. 200-299,301" error={error('config.acceptedStatus')}>
                {text('acceptedStatus', { className: 'font-mono' })}
              </Field>
              <Field label="Suchwort" help={draft.method === 'HEAD' ? 'Nur mit GET' : 'Optional: muss in der Antwort vorkommen'} error={error('config.keyword')}>
                {text('keyword', { disabled: draft.method === 'HEAD' })}
              </Field>
              <Field label="Zertifikatswarnung (Tage)" help="0 = aus" error={error('config.certWarnDays')}>
                {text('certWarnDays', NUMBER)}
              </Field>
              <div className="flex flex-col gap-1 md:col-span-3">
                <Checkbox label="Weiterleitungen folgen" checked={draft.followRedirects} onChange={(event) => update('followRedirects', event.target.checked)} />
                <Checkbox
                  label="Suchwort darf NICHT vorkommen"
                  checked={draft.keywordInverted}
                  onChange={(event) => update('keywordInverted', event.target.checked)}
                  disabled={draft.method === 'HEAD' || !draft.keyword}
                />
                <Checkbox label="Ungültige Zertifikate akzeptieren" checked={draft.ignoreTlsErrors} onChange={(event) => update('ignoreTlsErrors', event.target.checked)} />
              </div>
            </>
          )}

          {isPush && (
            <>
              <Field label="Kulanzzeit (Sekunden)" help="Zusätzlich zum Intervall, bevor der Monitor als ausgefallen gilt" error={error('config.graceSeconds')}>
                {text('graceSeconds', NUMBER)}
              </Field>
              {!editing && (
                <p className="text-sm text-gray-600 md:col-span-2 dark:text-gray-300">
                  Nach dem Speichern bekommst du eine geheime Adresse, die dein Cronjob in diesem Takt aufruft. Bleibt das Signal aus, gilt der Monitor als ausgefallen.
                </p>
              )}
            </>
          )}

          {!isPush && draft.type !== 'http' && (
            <>
              <Field label="Host" required error={error('config.host')}>
                {text('host', { className: 'font-mono', inputMode: 'url', placeholder: 'example.com' })}
              </Field>
              {draft.type === 'tcp' && (
                <Field label="Port" error={error('config.port')}>
                  {text('port', NUMBER)}
                </Field>
              )}
              {draft.type === 'certificate' && (
                <>
                  <Field label="Port" error={error('config.port')}>
                    {text('certPort', NUMBER)}
                  </Field>
                  <Field label="Warnen ab (Tage)" error={error('config.warnDays')}>
                    {text('warnDays', NUMBER)}
                  </Field>
                </>
              )}
              {draft.type === 'dns' && (
                <>
                  <Field label="Eintragstyp" error={error('config.recordType')}>
                    {(ids) => (
                      <Select id={ids.id} value={draft.recordType} onChange={(event) => update('recordType', event.target.value as DnsRecordType)} className="mt-1">
                        {DNS_TYPES.map((value) => (
                          <option key={value}>{value}</option>
                        ))}
                      </Select>
                    )}
                  </Field>
                  <Field label="Erwarteter Wert" help="Optional" error={error('config.expected')}>
                    {text('expected', { className: 'font-mono' })}
                  </Field>
                  <Field label="Resolver" help="Optional, IP-Adresse" error={error('config.resolver')}>
                    {text('resolver', { className: 'font-mono', placeholder: '192.0.2.53' })}
                  </Field>
                </>
              )}
            </>
          )}
        </div>

        <FormSection title="Prüfung" />
        <div className="mt-3 grid grid-cols-2 gap-4 md:grid-cols-4">
          <Field label="Intervall (s)" error={error('intervalSeconds')}>
            {(ids) => (
              <TextInput id={ids.id} aria-describedby={ids.describedBy} invalid={ids.invalid} {...NUMBER} value={interval} onChange={(event) => setIntervalText(event.target.value)} className="mt-1 w-full" />
            )}
          </Field>
          <Field label="Zeitlimit (s)" error={error('timeoutSeconds')}>
            {text('timeoutSeconds', NUMBER)}
          </Field>
          <Field label="Wiederholungen" error={error('retries')}>
            {text('retries', NUMBER)}
          </Field>
          <Field label="Wiederholen nach (s)" error={error('retryIntervalSeconds')}>
            {text('retryIntervalSeconds', NUMBER)}
          </Field>
        </div>

        <FormSection title="Benachrichtigungen" />
        <div className="mt-3">
          {channels === null ? (
            <div className="skeleton-bar h-4 w-40" />
          ) : channels.length === 0 ? (
            <p className="text-sm text-gray-500 dark:text-gray-400">
              Noch keine Kanäle.{' '}
              <a href="/channels" onClick={linkHandler('/channels', onClose)} className="text-cerulean-600 underline hover:text-cerulean-700 dark:text-cerulean-400">
                Kanal anlegen
              </a>
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-1 md:grid-cols-2">
              {channels.map((channel) => (
                <Checkbox
                  key={channel.id}
                  label={
                    <>
                      {channel.name}
                      {!channel.enabled && <span className="ml-2 text-xs text-gray-500 dark:text-gray-400">(aus)</span>}
                    </>
                  }
                  checked={draft.channelIds.includes(channel.id)}
                  onChange={(event) => update('channelIds', event.target.checked ? [...draft.channelIds, channel.id] : draft.channelIds.filter((id) => id !== channel.id))}
                />
              ))}
            </div>
          )}
          <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">Bei einem Ausfall und wenn der Monitor wieder läuft, gehen Nachrichten an alle gewählten Kanäle.</p>
          {fields.channelIds && <p className="mt-1 text-sm text-rose-600 dark:text-rose-400">{fields.channelIds}</p>}
        </div>
      </div>
    </Modal>
  );
}
