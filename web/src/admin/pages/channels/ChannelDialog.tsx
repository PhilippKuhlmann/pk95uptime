// The form dialog of a notification channel (Core: notifications/index.blade.php, x-modal) with the
// Telegram chat finder. Secrets are write-only: the server only says which ones are stored.

import { useEffect, useRef, useState, type ComponentProps } from 'react';
import type { Channel, ChannelConfig, ChannelInput, ChannelType, TelegramChat } from '../../../../../shared/api.ts';
import { Icon } from '../../../kit/icons.tsx';
import { Button, Checkbox, cx, ErrorBanner, Field, FormSection, SecretInput, Select, TextInput } from '../../../kit/kit.tsx';
import { Modal } from '../../../kit/overlays.tsx';
import { ApiFailure, errorMessage, isDemoLocked } from '../../../lib/http.ts';
import { api } from '../../api.ts';

export const TYPE_LABELS: Record<ChannelType, string> = {
  telegram: 'Telegram',
  discord: 'Discord',
  slack: 'Slack',
  email: 'E-Mail',
};

const GUIDES: Record<ChannelType, string> = {
  telegram: 'Lege bei @BotFather einen Bot an und kopiere den Token. Schreibe dem Bot dann eine Nachricht oder füge ihn zu einer Gruppe hinzu.',
  discord: 'Kanal bearbeiten, Integrationen, Webhooks: neuen Webhook erstellen und die URL kopieren.',
  slack: 'Lege unter api.slack.com/apps eine App an, aktiviere „Incoming Webhooks“ und kopiere die URL für den gewünschten Kanal.',
  email: 'Trage die SMTP-Daten deines Anbieters ein. Port 465 verschlüsselt direkt, Port 587 per STARTTLS.',
};

const CHAT_KIND: Record<TelegramChat['kind'], string> = { private: 'Privat', group: 'Gruppe', channel: 'Kanal' };

type Draft = {
  type: ChannelType;
  name: string;
  enabled: boolean;
  defaultForNewMonitors: boolean;
  botToken: string;
  chatId: string;
  webhookUrl: string;
  host: string;
  port: string;
  secure: boolean;
  username: string;
  password: string;
  from: string;
  to: string;
};

/** The fields of the draft that the server reports errors for under `config.<key>`. */
const CONFIG_KEYS = new Set<keyof Draft>(['botToken', 'chatId', 'webhookUrl', 'host', 'port', 'secure', 'username', 'password', 'from', 'to']);
const errorKey = (key: keyof Draft): string => (CONFIG_KEYS.has(key) ? `config.${key}` : key);

/** The error keys the form shows next to a field; others go into the banner. */
const SHOWN_KEYS: Record<ChannelType, string[]> = {
  telegram: ['name', 'config.botToken', 'config.chatId'],
  discord: ['name', 'config.webhookUrl'],
  slack: ['name', 'config.webhookUrl'],
  email: ['name', 'config.host', 'config.port', 'config.username', 'config.password', 'config.from', 'config.to'],
};

function draftFrom(channel: Channel | null): Draft {
  const draft: Draft = {
    type: channel?.config.type ?? 'telegram',
    name: channel?.name ?? '',
    enabled: channel?.enabled ?? true,
    defaultForNewMonitors: channel?.defaultForNewMonitors ?? true,
    botToken: '',
    chatId: '',
    webhookUrl: '',
    host: '',
    port: '587',
    secure: false,
    username: '',
    password: '',
    from: '',
    to: '',
  };
  const config = channel?.config;
  if (config?.type === 'telegram') draft.chatId = config.chatId;
  if (config?.type === 'email') {
    draft.host = config.host;
    draft.port = String(config.port);
    draft.secure = config.secure;
    draft.username = config.username ?? '';
    draft.from = config.from;
    draft.to = config.to;
  }
  return draft;
}

function configFrom(draft: Draft): ChannelConfig {
  switch (draft.type) {
    case 'telegram':
      return { type: 'telegram', botToken: draft.botToken.trim() || undefined, chatId: draft.chatId.trim() };
    case 'discord':
      return { type: 'discord', webhookUrl: draft.webhookUrl.trim() || undefined };
    case 'slack':
      return { type: 'slack', webhookUrl: draft.webhookUrl.trim() || undefined };
    case 'email':
      return {
        type: 'email',
        host: draft.host.trim(),
        port: draft.port.trim() === '' ? Number.NaN : Number(draft.port),
        secure: draft.secure,
        username: draft.username.trim() || undefined,
        password: draft.password || undefined,
        from: draft.from.trim(),
        to: draft.to.trim(),
      };
  }
}

function TelegramChatFinder({ botToken, channelId, chatId, onPick }: { botToken: string; channelId?: string; chatId: string; onPick: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [chats, setChats] = useState<TelegramChat[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  // An answer belongs to the token it was asked with.
  useEffect(() => {
    latest.current++;
    setBusy(false);
    setChats(null);
    setError(null);
  }, [botToken]);

  const find = async () => {
    if (busy) return;
    const request = ++latest.current;
    setBusy(true);
    setChats(null);
    setError(null);
    try {
      const found = await api.channels.telegramChats({ botToken: botToken.trim() || undefined, channelId });
      if (request !== latest.current) return;
      setChats(found);
      const only = found.length === 1 ? found[0] : undefined;
      if (only) onPick(only.id);
    } catch (cause) {
      if (request !== latest.current) return;
      if (!isDemoLocked(cause)) setError((cause instanceof ApiFailure ? cause.fields['config.botToken'] : undefined) ?? errorMessage(cause));
    } finally {
      if (request === latest.current) setBusy(false);
    }
  };

  const only = chats?.length === 1 ? chats[0] : undefined;
  return (
    <div className="md:col-span-3">
      <Button color="tint" size="sm" busy={busy} disabled={busy} onClick={() => void find()}>
        <Icon name="search" className="h-3.5 w-3.5" sw={2} />
        Chat-ID ermitteln
      </Button>
      <div role="status" aria-live="polite" className="text-sm">
        {error && (
          <p className="mt-2 flex items-start gap-1.5 text-red-600 dark:text-red-400">
            <Icon name="warn" className="mt-0.5 h-4 w-4 shrink-0" sw={2} />
            <span>{error}</span>
          </p>
        )}
        {chats?.length === 0 && (
          <p className="mt-2 flex items-start gap-1.5 text-amber-800 dark:text-amber-300">
            <Icon name="info" className="mt-0.5 h-4 w-4 shrink-0" sw={2} />
            <span>Noch kein Chat gefunden. Schreibe dem Bot eine Nachricht oder füge ihn zur Gruppe hinzu und versuche es dann noch einmal.</span>
          </p>
        )}
        {only && (
          <p className="mt-2 flex items-start gap-1.5 text-green-700 dark:text-green-400">
            <Icon name="check" className="mt-0.5 h-4 w-4 shrink-0" sw={2} />
            <span>
              Chat-ID von „{only.name}“ eingetragen ({CHAT_KIND[only.kind]}).
            </span>
          </p>
        )}
        {chats && chats.length > 1 && (
          <>
            <p className="mt-3 text-gray-700 dark:text-gray-300">Welcher Chat soll die Alarme bekommen?</p>
            <ul className="mt-2 divide-y divide-gray-100 overflow-hidden rounded-lg border border-gray-200 dark:divide-gray-700 dark:border-gray-700">
              {chats.map((chat) => {
                const picked = chat.id === chatId;
                return (
                  <li key={chat.id}>
                    <button
                      type="button"
                      aria-pressed={picked}
                      onClick={() => onPick(chat.id)}
                      className={cx(
                        'flex w-full items-center gap-3 px-3 py-2 text-left transition-colors focus:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cerulean-500 max-sm:min-h-11',
                        picked ? 'bg-cerulean-50 dark:bg-cerulean-900/30' : 'hover:bg-gray-50 dark:hover:bg-gray-700/50',
                      )}
                    >
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="wrap-anywhere text-gray-900 dark:text-gray-100">{chat.name}</span>
                        <span className="text-xs tabular-nums text-gray-500 dark:text-gray-400">
                          {CHAT_KIND[chat.kind]} · <span className="font-mono">{chat.id}</span>
                        </span>
                      </span>
                      {picked && <Icon name="check" className="h-4 w-4 shrink-0 text-cerulean-600 dark:text-cerulean-400" sw={2.2} />}
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

type ChannelDialogProps = {
  /** null: a new channel. */
  channel: Channel | null;
  onClose: () => void;
  onSaved: (saved: Channel) => void;
};

/** "Neuer Kanal" / "Kanal bearbeiten". */
export function ChannelDialog({ channel, onClose, onSaved }: ChannelDialogProps) {
  const [draft, setDraft] = useState(() => draftFrom(channel));
  const [baseline] = useState(() => JSON.stringify(draft));
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const secrets = channel?.secretsSet ?? [];
  const editing = channel !== null;

  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    const field = errorKey(key);
    setFields((current) => {
      if (!(field in current)) return current;
      const rest = { ...current };
      delete rest[field];
      return rest;
    });
  };

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setFields({});
    setFormError(null);
    const input: ChannelInput = {
      name: draft.name.trim(),
      enabled: draft.enabled,
      defaultForNewMonitors: draft.defaultForNewMonitors,
      config: configFrom(draft),
    };
    try {
      onSaved(channel ? await api.channels.update(channel.id, input) : await api.channels.create(input));
    } catch (cause) {
      if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) {
        setFields(cause.fields);
        // Errors without a field of their own (another type, the whole config) go into the banner.
        const shown = SHOWN_KEYS[draft.type];
        const rest = Object.entries(cause.fields).filter(([key]) => !shown.includes(key));
        if (rest.length > 0) setFormError(rest.map(([, message]) => message).join(' '));
        requestAnimationFrame(() => bodyRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      } else if (!isDemoLocked(cause)) {
        setFormError(errorMessage(cause));
      }
    } finally {
      setSaving(false);
    }
  };

  const text = (key: 'name' | 'chatId' | 'host' | 'port' | 'username' | 'from' | 'to', label: string, extra: ComponentProps<typeof TextInput> & { span?: string; help?: string; required?: boolean } = {}) => {
    const { span, help, required, className, ...input } = extra;
    return (
      <Field label={label} error={fields[errorKey(key)]} help={help} required={required} className={span}>
        {({ id, describedBy, invalid }) => (
          <TextInput
            id={id}
            value={draft[key]}
            onChange={(event) => update(key, event.target.value)}
            invalid={invalid}
            aria-describedby={describedBy}
            autoComplete="off"
            spellCheck={false}
            {...input}
            className={cx('mt-1 w-full', className)}
          />
        )}
      </Field>
    );
  };

  const secret = (key: 'botToken' | 'webhookUrl' | 'password', label: string, placeholder: string, className?: string) => {
    const isSet = secrets.includes(key);
    return (
      <Field label={label} error={fields[errorKey(key)]} help={isSet ? 'Gespeichert. Leer lassen behält den gespeicherten Wert.' : undefined} className={className}>
        {({ id, describedBy, invalid }) => (
          <SecretInput id={id} isSet={isSet} value={draft[key]} onValue={(value) => update(key, value)} invalid={invalid} describedBy={describedBy} placeholder={placeholder} />
        )}
      </Field>
    );
  };

  return (
    <Modal
      title={editing ? 'Kanal bearbeiten' : 'Neuer Kanal'}
      onClose={onClose}
      onSubmit={() => void save()}
      busy={saving}
      dirty={JSON.stringify(draft) !== baseline}
      size="xl"
    >
      <div ref={bodyRef} className="[&>*:first-child]:mt-0">
        <ErrorBanner message={formError} />
        <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
          {text('name', 'Name', { required: true, span: 'md:col-span-2', placeholder: `z. B. ${TYPE_LABELS[draft.type]} Bereitschaft` })}
          <Field label="Art" help={editing ? 'Die Art lässt sich nachträglich nicht ändern.' : undefined}>
            {({ id, describedBy }) => (
              <Select
                id={id}
                className="mt-1"
                value={draft.type}
                disabled={editing}
                aria-describedby={describedBy}
                onChange={(event) => {
                  setFields({});
                  setFormError(null);
                  setDraft((current) => ({ ...current, type: event.target.value as ChannelType }));
                }}
              >
                {(Object.keys(TYPE_LABELS) as ChannelType[]).map((type) => (
                  <option key={type} value={type}>
                    {TYPE_LABELS[type]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>

        <FormSection title="Verbindung" />
        <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">{GUIDES[draft.type]}</p>
        <div className="mt-3 grid grid-cols-1 gap-4 md:grid-cols-3">
          {draft.type === 'telegram' && (
            <>
              {secret('botToken', 'Bot-Token', '123456:ABC…', 'md:col-span-2')}
              {text('chatId', 'Chat-ID', { placeholder: '-1001234567890', className: 'font-mono' })}
              <TelegramChatFinder botToken={draft.botToken} channelId={channel?.id} chatId={draft.chatId.trim()} onPick={(id) => update('chatId', id)} />
            </>
          )}
          {(draft.type === 'discord' || draft.type === 'slack') &&
            secret('webhookUrl', 'Webhook-URL', draft.type === 'discord' ? 'https://discord.com/api/webhooks/…' : 'https://hooks.slack.com/services/…', 'md:col-span-3')}
          {draft.type === 'email' && (
            <>
              {text('host', 'SMTP-Server', { placeholder: 'smtp.example.com', inputMode: 'url', className: 'font-mono' })}
              {text('port', 'Port', { inputMode: 'numeric', placeholder: '587' })}
              <Field label="Verschlüsselung">
                {({ id }) => (
                  <Select id={id} className="mt-1" value={draft.secure ? 'tls' : 'starttls'} onChange={(event) => update('secure', event.target.value === 'tls')}>
                    <option value="starttls">STARTTLS (587)</option>
                    <option value="tls">SSL/TLS (465)</option>
                  </Select>
                )}
              </Field>
              {text('username', 'Benutzer', { placeholder: 'Optional' })}
              {secret('password', 'Passwort', 'Optional')}
              <div className="max-md:hidden" />
              {text('from', 'Absender', { placeholder: 'uptime@example.com', inputMode: 'email' })}
              {text('to', 'Empfänger', { placeholder: 'alerts@example.com', inputMode: 'email' })}
            </>
          )}
        </div>

        <FormSection title="Verwendung" />
        <div className="mt-3 flex flex-col gap-2">
          <Checkbox label="Kanal aktiv" help="Ausgeschaltete Kanäle erhalten keine Meldungen." checked={draft.enabled} onChange={(event) => update('enabled', event.target.checked)} />
          <Checkbox
            label="Für neue Monitore vorauswählen"
            help="Neue Monitore melden dann über diesen Kanal, abwählen lässt er sich am Monitor."
            checked={draft.defaultForNewMonitors}
            onChange={(event) => update('defaultForNewMonitors', event.target.checked)}
          />
        </div>
      </div>
    </Modal>
  );
}
