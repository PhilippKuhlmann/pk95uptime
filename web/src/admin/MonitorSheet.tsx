import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { Channel, CheckResult, DnsRecordType, MonitorConfig, MonitorDetail, MonitorInput, MonitorType } from '../../../shared/api.ts';
import { formatInterval, formatLatency } from '../lib/format.ts';
import { groupNames, groupSuggestions, sameGroupName } from '../lib/groups.ts';
import { ApiFailure, errorMessage } from '../lib/http.ts';
import { StatusSymbol, statusTone } from '../ui/StatusSymbol.tsx';
import { api } from './api.ts';
import { IconChevronDown, IconDns, IconGlobe, IconHeartbeat, IconLock, IconServer, IconSignal } from './icons.tsx';
import { navigate, linkHandler, monitorPath } from './router.ts';
import { Confirm, Sheet, SheetBody, SheetHeader } from './Sheet.tsx';
import { useMonitors } from './store.tsx';
import { Group, Segmented, SelectRow, Switch, SwitchRow, TextRow, useToast } from './ui.tsx';

const TYPES: { value: MonitorType; label: string; hint: string; icon: ReactNode }[] = [
  { value: 'http', label: 'Website', hint: 'HTTP(S)', icon: <IconGlobe /> },
  { value: 'tcp', label: 'Port', hint: 'TCP', icon: <IconServer /> },
  { value: 'ping', label: 'Ping', hint: 'ICMP', icon: <IconSignal /> },
  { value: 'dns', label: 'DNS', hint: 'Eintrag', icon: <IconDns /> },
  { value: 'push', label: 'Push', hint: 'Cronjob', icon: <IconHeartbeat /> },
  { value: 'certificate', label: 'Zertifikat', hint: 'TLS', icon: <IconLock /> },
];

const INTERVAL_PRESETS = [20, 30, 60, 120, 300, 600, 900, 1800, 3600, 21_600, 43_200, 86_400];
const DNS_TYPES: DnsRecordType[] = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS'];

/** Every field of every type lives here, so switching type back and forth loses nothing. */
type Draft = {
  type: MonitorType;
  name: string;
  group: string;
  intervalSeconds: number;
  timeoutSeconds: string;
  retries: string;
  retryIntervalSeconds: string;
  url: string;
  method: 'GET' | 'HEAD';
  acceptedStatus: string;
  keyword: string;
  keywordInverted: boolean;
  followRedirects: boolean;
  ignoreTlsErrors: boolean;
  certWarnDays: string;
  host: string;
  port: string;
  certPort: string;
  recordType: DnsRecordType;
  expected: string;
  resolver: string;
  graceSeconds: string;
  warnDays: string;
  channelIds: string[];
};

function emptyDraft(): Draft {
  return {
    type: 'http',
    name: '',
    group: '',
    intervalSeconds: 60,
    timeoutSeconds: '10',
    retries: '1',
    retryIntervalSeconds: '20',
    url: '',
    method: 'GET',
    acceptedStatus: '200-299',
    keyword: '',
    keywordInverted: false,
    followRedirects: true,
    ignoreTlsErrors: false,
    certWarnDays: '14',
    host: '',
    port: '',
    certPort: '443',
    recordType: 'A',
    expected: '',
    resolver: '',
    graceSeconds: '60',
    warnDays: '14',
    channelIds: [],
  };
}

function draftFrom(monitor: MonitorDetail): Draft {
  const draft = emptyDraft();
  draft.type = monitor.type;
  draft.name = monitor.name;
  draft.group = monitor.group;
  draft.intervalSeconds = monitor.intervalSeconds;
  draft.timeoutSeconds = String(monitor.timeoutSeconds);
  draft.retries = String(monitor.retries);
  draft.retryIntervalSeconds = String(monitor.retryIntervalSeconds);
  draft.channelIds = monitor.channelIds;
  const config = monitor.config;
  switch (config.type) {
    case 'http':
      draft.url = config.url;
      draft.method = config.method;
      draft.acceptedStatus = config.acceptedStatus;
      draft.keyword = config.keyword ?? '';
      draft.keywordInverted = config.keywordInverted ?? false;
      draft.followRedirects = config.followRedirects;
      draft.ignoreTlsErrors = config.ignoreTlsErrors;
      draft.certWarnDays = String(config.certWarnDays);
      break;
    case 'tcp':
      draft.host = config.host;
      draft.port = String(config.port);
      break;
    case 'ping':
      draft.host = config.host;
      break;
    case 'dns':
      draft.host = config.host;
      draft.recordType = config.recordType;
      draft.expected = config.expected ?? '';
      draft.resolver = config.resolver ?? '';
      break;
    case 'push':
      draft.graceSeconds = String(config.graceSeconds);
      break;
    case 'certificate':
      draft.host = config.host;
      draft.certPort = String(config.port);
      draft.warnDays = String(config.warnDays);
      break;
  }
  return draft;
}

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
      return {
        type: 'dns',
        host: draft.host.trim(),
        recordType: draft.recordType,
        expected: draft.expected.trim() || undefined,
        resolver: draft.resolver.trim() || undefined,
      };
    case 'push':
      return { type: 'push', graceSeconds: numeric(draft.graceSeconds) };
    case 'certificate':
      return { type: 'certificate', host: draft.host.trim(), port: numeric(draft.certPort), warnDays: numeric(draft.warnDays) };
  }
}

function inputFrom(draft: Draft): MonitorInput {
  return {
    name: draft.name.trim(),
    group: draft.group,
    intervalSeconds: draft.intervalSeconds,
    timeoutSeconds: numeric(draft.timeoutSeconds),
    retries: numeric(draft.retries),
    retryIntervalSeconds: numeric(draft.retryIntervalSeconds),
    config: configFrom(draft),
    channelIds: draft.channelIds,
  };
}

// Errors on these paths live behind "Erweitert", so that section has to open to show them.
const ADVANCED_PATHS = new Set([
  'timeoutSeconds',
  'retries',
  'retryIntervalSeconds',
  'config.acceptedStatus',
  'config.keyword',
  'config.certWarnDays',
  'config.resolver',
  'config.expected',
  'config.graceSeconds',
]);

type FormProps = {
  monitor: MonitorDetail | null;
  onDone: () => void;
  onDirtyChange: (dirty: boolean) => void;
  closeRequest: () => void;
};

function MonitorForm({ monitor, onDone, onDirtyChange, closeRequest }: FormProps) {
  const { monitors, upsert } = useMonitors();
  const toast = useToast();
  const initial = useMemo(() => (monitor ? draftFrom(monitor) : emptyDraft()), [monitor]);
  const [draft, setDraft] = useState(initial);
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<CheckResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const editing = monitor !== null;
  const baseline = useRef(JSON.stringify(initial));

  useEffect(() => {
    onDirtyChange(JSON.stringify(draft) !== baseline.current);
  }, [draft, onDirtyChange]);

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
          setDraft((current) => {
            const next = { ...current, channelIds: defaults };
            baseline.current = JSON.stringify({ ...JSON.parse(baseline.current), channelIds: defaults });
            return next;
          });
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

  const showFieldErrors = (cause: unknown) => {
    if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) {
      setFields(cause.fields);
      if (Object.keys(cause.fields).some((path) => ADVANCED_PATHS.has(path))) setAdvanced(true);
      requestAnimationFrame(() => {
        formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      });
      return;
    }
    setFormError(errorMessage(cause));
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
      if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) showFieldErrors(cause);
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
      const input = inputFrom(draft);
      const saved = monitor ? await api.monitors.update(monitor.id, input) : await api.monitors.create(input);
      upsert(saved);
      toast(monitor ? 'Änderungen gesichert' : 'Monitor angelegt');
      onDone();
      if (!monitor) navigate(monitorPath(saved.id));
    } catch (cause) {
      showFieldErrors(cause);
    } finally {
      setSaving(false);
    }
  };

  const intervalOptions = useMemo(() => {
    const values = INTERVAL_PRESETS.includes(draft.intervalSeconds)
      ? INTERVAL_PRESETS
      : [...INTERVAL_PRESETS, draft.intervalSeconds].sort((a, b) => a - b);
    return values.map((value) => ({ value: String(value), label: formatInterval(value) }));
  }, [draft.intervalSeconds]);

  const isPush = draft.type === 'push';
  const suggestions = groupSuggestions(groupNames(monitors ?? []), draft.group);

  return (
    <form ref={formRef} className="sheet-form" onSubmit={onSubmit} noValidate>
      <SheetHeader
        title={editing ? 'Bearbeiten' : 'Neuer Monitor'}
        onCancel={closeRequest}
        action={
          <button type="submit" className="btn btn-primary btn-compact" aria-disabled={saving}>
            {saving ? 'Sichert …' : 'Sichern'}
          </button>
        }
      />
      <SheetBody>
        {formError && (
          <p className="form-banner" role="alert">
            {formError}
          </p>
        )}

        {!editing && (
          <div className="type-grid" role="radiogroup" aria-label="Art des Monitors">
            {TYPES.map((type) => (
              <label key={type.value} className={`type-tile pressable${draft.type === type.value ? ' is-selected' : ''}`}>
                <input
                  type="radio"
                  name="monitor-type"
                  className="sr-only"
                  checked={draft.type === type.value}
                  onChange={() => update('type', type.value)}
                />
                {type.icon}
                <span className="type-label">{type.label}</span>
                <span className="type-hint">{type.hint}</span>
              </label>
            ))}
          </div>
        )}

        <Group>
          <TextRow label="Name" value={draft.name} onValue={(value) => update('name', value)} error={fields.name} placeholder="Zum Beispiel Website" autoCapitalize="sentences" autoComplete="off" />
          {draft.type === 'http' && (
            <TextRow label="URL" value={draft.url} onValue={(value) => update('url', value)} error={fields['config.url']} placeholder="https://example.com" inputMode="url" autoComplete="off" />
          )}
          {(draft.type === 'tcp' || draft.type === 'ping' || draft.type === 'dns' || draft.type === 'certificate') && (
            <TextRow label="Host" value={draft.host} onValue={(value) => update('host', value)} error={fields['config.host']} placeholder="example.com" inputMode="url" autoComplete="off" />
          )}
          {draft.type === 'tcp' && (
            <TextRow label="Port" value={draft.port} onValue={(value) => update('port', value)} error={fields['config.port']} placeholder="5432" inputMode="numeric" autoComplete="off" />
          )}
          {draft.type === 'certificate' && (
            <>
              <TextRow label="Port" value={draft.certPort} onValue={(value) => update('certPort', value)} error={fields['config.port']} inputMode="numeric" autoComplete="off" />
              <TextRow label="Warnen ab" value={draft.warnDays} onValue={(value) => update('warnDays', value)} error={fields['config.warnDays']} inputMode="numeric" suffix="Tagen" autoComplete="off" />
            </>
          )}
          {draft.type === 'dns' && (
            <SelectRow
              label="Eintrag"
              value={draft.recordType}
              onValue={(value) => update('recordType', value)}
              options={DNS_TYPES.map((value) => ({ value, label: value }))}
              error={fields['config.recordType']}
            />
          )}
          <SelectRow
            label={isPush ? 'Signal alle' : 'Prüfen alle'}
            value={String(draft.intervalSeconds)}
            onValue={(value) => update('intervalSeconds', Number(value))}
            options={intervalOptions}
            error={fields.intervalSeconds}
          />
          <TextRow label="Gruppe" value={draft.group} onValue={(value) => update('group', value)} error={fields.group} placeholder="Keine" autoCapitalize="sentences" autoComplete="off" />
          {suggestions.length > 0 && (
            <div className="row group-chips" role="group" aria-label="Vorhandene Gruppen">
              {suggestions.map((name) => {
                const chosen = sameGroupName(name, draft.group);
                return (
                  <button key={name} type="button" className={`group-chip pressable${chosen ? ' is-selected' : ''}`} aria-pressed={chosen} title={name} onClick={() => update('group', chosen ? '' : name)}>
                    {name}
                  </button>
                );
              })}
            </div>
          )}
        </Group>

        {isPush && !editing && (
          <p className="form-note">Nach dem Sichern erhältst du eine geheime Adresse, die dein Cronjob in diesem Takt aufruft. Bleibt das Signal aus, gilt der Monitor als ausgefallen.</p>
        )}

        {draft.type === 'http' && (
          <div className="form-inline">
            <span className="form-inline-label" id="http-method-label">
              Methode
            </span>
            <Segmented
              label="HTTP-Methode"
              value={draft.method}
              onChange={(value) => update('method', value)}
              options={[
                { value: 'GET', label: 'GET' },
                { value: 'HEAD', label: 'HEAD' },
              ]}
            />
          </div>
        )}

        {!isPush && (
          <div className="test-block">
            <button type="button" className="btn btn-tinted" onClick={onTest} aria-disabled={testing}>
              {testing ? 'Prüft …' : 'Testen'}
            </button>
            <div className="test-output" aria-live="polite">
              {testResult && (
                <div className={`test-result ${statusTone(testResult.status)}`}>
                  <StatusSymbol status={testResult.status} size={18} />
                  <div>
                    <strong>
                      {testResult.status === 'down' ? 'Fehlgeschlagen' : testResult.status === 'warn' ? 'Erreichbar, mit Warnung' : 'Erfolgreich'}
                      {testResult.latencyMs !== null && <span className="tabular"> · {formatLatency(testResult.latencyMs)}</span>}
                    </strong>
                    <p>{testResult.message}</p>
                  </div>
                </div>
              )}
              {testError && (
                <div className="test-result is-down">
                  <StatusSymbol status="down" size={18} />
                  <div>
                    <strong>Test nicht möglich</strong>
                    <p>{testError}</p>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        <button
          type="button"
          className="disclosure"
          aria-expanded={advanced}
          onClick={() => setAdvanced((current) => !current)}
        >
          <span>Erweitert</span>
          <IconChevronDown size={16} className={advanced ? 'disclosure-icon is-open' : 'disclosure-icon'} />
        </button>

        {advanced && (
          <div className="fade-in form-stack">
            {draft.type === 'http' && (
              <Group>
                <TextRow label="Statuscodes" value={draft.acceptedStatus} onValue={(value) => update('acceptedStatus', value)} error={fields['config.acceptedStatus']} placeholder="200-299,301" hint="Kommagetrennte Codes oder Bereiche" autoComplete="off" />
                {draft.method === 'GET' && (
                  <>
                    <TextRow label="Stichwort" value={draft.keyword} onValue={(value) => update('keyword', value)} error={fields['config.keyword']} placeholder="Optional" autoComplete="off" />
                    <SwitchRow label="Stichwort darf nicht vorkommen" checked={draft.keywordInverted} onChange={(value) => update('keywordInverted', value)} disabled={!draft.keyword} />
                  </>
                )}
                <SwitchRow label="Weiterleitungen folgen" checked={draft.followRedirects} onChange={(value) => update('followRedirects', value)} />
                <SwitchRow label="Zertifikatsfehler ignorieren" checked={draft.ignoreTlsErrors} onChange={(value) => update('ignoreTlsErrors', value)} />
                <TextRow label="Warnen ab" value={draft.certWarnDays} onValue={(value) => update('certWarnDays', value)} error={fields['config.certWarnDays']} inputMode="numeric" suffix="Tagen" hint="Vor Ablauf des Zertifikats. 0 schaltet die Warnung ab." autoComplete="off" />
              </Group>
            )}
            {draft.type === 'dns' && (
              <Group>
                <TextRow label="Erwartet" value={draft.expected} onValue={(value) => update('expected', value)} error={fields['config.expected']} placeholder="Optional" hint="Einer der Einträge muss genau diesem Wert entsprechen." autoComplete="off" />
                <TextRow label="Resolver" value={draft.resolver} onValue={(value) => update('resolver', value)} error={fields['config.resolver']} placeholder="System" hint="IP-Adresse eines eigenen DNS-Servers." autoComplete="off" />
              </Group>
            )}
            {isPush ? (
              <Group>
                <TextRow label="Kulanz" value={draft.graceSeconds} onValue={(value) => update('graceSeconds', value)} error={fields['config.graceSeconds']} inputMode="numeric" suffix="Sek." hint="So lange darf ein Signal zusätzlich zum Takt auf sich warten lassen." autoComplete="off" />
              </Group>
            ) : (
              <Group>
                <TextRow label="Zeitlimit" value={draft.timeoutSeconds} onValue={(value) => update('timeoutSeconds', value)} error={fields.timeoutSeconds} inputMode="numeric" suffix="Sek." autoComplete="off" />
                <TextRow label="Wiederholen" value={draft.retries} onValue={(value) => update('retries', value)} error={fields.retries} inputMode="numeric" suffix="mal" hint="Zusätzliche Versuche, bevor ein Ausfall gemeldet wird." autoComplete="off" />
                <TextRow label="Im Abstand" value={draft.retryIntervalSeconds} onValue={(value) => update('retryIntervalSeconds', value)} error={fields.retryIntervalSeconds} inputMode="numeric" suffix="Sek." autoComplete="off" />
              </Group>
            )}
          </div>
        )}

        <Group title="Mitteilungen" footer={channels && channels.length > 0 ? 'Bei einem Ausfall gehen Nachrichten an alle gewählten Kanäle.' : undefined}>
          {channels === null ? (
            <div className="row">
              <span className="skeleton" style={{ width: '40%', height: '1rem' }} />
            </div>
          ) : channels.length === 0 ? (
            <div className="row row-muted">
              <span>
                Noch keine Kanäle.{' '}
                <a
                  href="/channels"
                  onClick={linkHandler('/channels', onDone)}
                >
                  Kanal einrichten
                </a>
              </span>
            </div>
          ) : (
            channels.map((channel) => (
              <label className="row switch-row" key={channel.id}>
                <span className="switch-text">
                  <span>{channel.name}</span>
                  {!channel.enabled && <span className="field-hint">Deaktiviert</span>}
                </span>
                <Switch
                  label={channel.name}
                  checked={draft.channelIds.includes(channel.id)}
                  onChange={(checked) =>
                    update(
                      'channelIds',
                      checked ? [...draft.channelIds, channel.id] : draft.channelIds.filter((id) => id !== channel.id),
                    )
                  }
                />
              </label>
            ))
          )}
          {fields.channelIds && <p className="field-error group-error">{fields.channelIds}</p>}
        </Group>
      </SheetBody>
    </form>
  );
}

type SheetState = { monitor: MonitorDetail | null; trigger: HTMLElement | null; key: number };

export function MonitorSheet({ state, onClose, onReopen }: { state: SheetState | null; onClose: () => void; onReopen: (state: SheetState) => void }) {
  const [shown, setShown] = useState<SheetState | null>(state);
  if (state && state !== shown) setShown(state);
  const [dirty, setDirty] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const requestClose = (): boolean => {
    if (dirty) {
      setConfirmDiscard(true);
      return false;
    }
    onClose();
    return true;
  };

  if (!shown) return null;
  return (
    <Sheet
      open={state !== null}
      onClose={requestClose}
      onReopen={() => onReopen(shown)}
      onExited={() => {
        setShown(null);
        setDirty(false);
      }}
      trigger={shown.trigger}
      label={shown.monitor ? 'Monitor bearbeiten' : 'Neuer Monitor'}
    >
      <MonitorForm
        key={shown.key}
        monitor={shown.monitor}
        onDone={() => {
          setDirty(false);
          onClose();
        }}
        onDirtyChange={setDirty}
        closeRequest={requestClose}
      />
      <Confirm
        open={confirmDiscard}
        title="Änderungen verwerfen?"
        text="Deine Eingaben in diesem Formular gehen verloren."
        confirmLabel="Verwerfen"
        danger
        onCancel={() => setConfirmDiscard(false)}
        onConfirm={() => {
          setConfirmDiscard(false);
          setDirty(false);
          onClose();
        }}
      />
    </Sheet>
  );
}

export type { SheetState };
