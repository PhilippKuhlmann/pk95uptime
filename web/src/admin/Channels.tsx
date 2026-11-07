import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { Channel, ChannelConfig, ChannelInput, ChannelType, TelegramChat } from '../../../shared/api.ts';
import { ApiFailure, errorMessage } from '../lib/http.ts';
import { RelTime } from '../ui/RelTime.tsx';
import { StatusSymbol } from '../ui/StatusSymbol.tsx';
import { api } from './api.ts';
import { IconBell, IconChat, IconCheck, IconChevronRight, IconHash, IconMail, IconPaperPlane, IconPlus } from './icons.tsx';
import { Confirm, Sheet, SheetBody, SheetHeader } from './Sheet.tsx';
import { ErrorState, FieldRow, Group, Page, Segmented, SkeletonLines, SwitchRow, TextRow, useToast } from './ui.tsx';

const TYPE_META: Record<ChannelType, { label: string; icon: ReactNode; guide: ReactNode }> = {
  telegram: {
    label: 'Telegram',
    icon: <IconPaperPlane size={18} />,
    guide: 'Lege bei @BotFather einen Bot an und kopiere den Token. Schreibe dem Bot dann eine Nachricht oder füge ihn zu einer Gruppe hinzu.',
  },
  discord: {
    label: 'Discord',
    icon: <IconChat size={18} />,
    guide: 'Kanal bearbeiten, Integrationen, Webhooks: neuen Webhook erstellen und die URL kopieren.',
  },
  slack: {
    label: 'Slack',
    icon: <IconHash size={18} />,
    guide: 'Lege unter api.slack.com/apps eine App an, aktiviere „Incoming Webhooks“ und kopiere die URL für den gewünschten Kanal.',
  },
  email: {
    label: 'E-Mail',
    icon: <IconMail size={18} />,
    guide: 'Trage die SMTP-Daten deines Anbieters ein. Port 465 verschlüsselt direkt, Port 587 per STARTTLS.',
  },
};

const TYPE_OPTIONS = (Object.keys(TYPE_META) as ChannelType[]).map((value) => ({ value, label: TYPE_META[value].label }));

function SecretRow({
  label,
  saved,
  value,
  onValue,
  error,
  placeholder,
}: {
  label: string;
  saved: boolean;
  value: string;
  onValue: (value: string) => void;
  error?: string;
  placeholder?: string;
}) {
  const [replacing, setReplacing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (replacing) inputRef.current?.focus();
  }, [replacing]);

  if (saved && !replacing) {
    return (
      <div className="row secret-row">
        <span className="field-label">{label}</span>
        <span className="secret-saved">
          <StatusSymbol status="up" size={16} />
          Gespeichert
        </span>
        <button type="button" className="btn btn-plain btn-compact" onClick={() => setReplacing(true)}>
          Ersetzen
        </button>
      </div>
    );
  }

  return (
    <FieldRow label={label} error={error} hint={saved ? 'Leer lassen behält den gespeicherten Wert.' : undefined}>
      {({ id, describedBy, invalid }) => (
        <input
          ref={inputRef}
          id={id}
          className="field-input"
          type="password"
          value={value}
          onChange={(event) => onValue(event.target.value)}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          placeholder={placeholder}
          autoComplete="new-password"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
      )}
    </FieldRow>
  );
}

const CHAT_KIND: Record<TelegramChat['kind'], string> = { private: 'Privat', group: 'Gruppe', channel: 'Kanal' };

function TelegramChatFinder({ botToken, channelId, chatId, onPick }: {
  botToken: string;
  channelId?: string;
  chatId: string;
  onPick: (id: string) => void;
}) {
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
      setError((cause instanceof ApiFailure ? cause.fields['config.botToken'] : undefined) ?? errorMessage(cause));
    } finally {
      if (request === latest.current) setBusy(false);
    }
  };

  const only = chats?.length === 1 ? chats[0] : undefined;
  return (
    <div className="row telegram-finder">
      <button type="button" className="btn btn-tinted btn-compact" aria-disabled={busy} onClick={() => void find()}>
        {busy ? 'Sucht …' : 'Chat-ID ermitteln'}
      </button>
      <div role="status" className="telegram-finder-result">
        {error && (
          <div className="test-result is-down">
            <StatusSymbol status="down" size={18} />
            <p>{error}</p>
          </div>
        )}
        {chats?.length === 0 && (
          <div className="test-result is-warn">
            <StatusSymbol status="warn" size={18} />
            <p>Noch kein Chat gefunden. Schreibe dem Bot eine Nachricht oder füge ihn zur Gruppe hinzu und versuche es dann noch einmal.</p>
          </div>
        )}
        {only && (
          <div className="test-result is-up">
            <StatusSymbol status="up" size={18} />
            <p>
              Chat-ID von „{only.name}“ eingetragen ({CHAT_KIND[only.kind]}).
            </p>
          </div>
        )}
        {chats && chats.length > 1 && (
          <>
            <p className="telegram-chats-title">Welcher Chat soll die Alarme bekommen?</p>
            <ul className="telegram-chats">
              {chats.map((chat) => (
                <li key={chat.id}>
                  <button type="button" className="telegram-chat" aria-pressed={chat.id === chatId} onClick={() => onPick(chat.id)}>
                    <span className="telegram-chat-text">
                      <span className="telegram-chat-name">{chat.name}</span>
                      <span className="telegram-chat-meta tabular">
                        {CHAT_KIND[chat.kind]} · {chat.id}
                      </span>
                    </span>
                    {chat.id === chatId && <IconCheck size={18} className="telegram-chat-check" />}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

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
      return { type: 'telegram', botToken: draft.botToken || undefined, chatId: draft.chatId.trim() };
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

function ChannelForm({ channel, onSaved, onDeleted, onCancel, setDirty }: {
  channel: Channel | null;
  onSaved: (saved: Channel) => void;
  onDeleted: (id: string) => void;
  onCancel: () => void;
  setDirty: (dirty: boolean) => void;
}) {
  const [draft, setDraft] = useState(() => draftFrom(channel));
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const baseline = useRef(JSON.stringify(draft));
  const editing = channel !== null;
  const secrets = channel?.secretsSet ?? [];
  const toast = useToast();

  useEffect(() => {
    setDirty(JSON.stringify(draft) !== baseline.current);
  }, [draft, setDirty]);

  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((current) => ({ ...current, [key]: value }));

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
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
      const saved = channel ? await api.channels.update(channel.id, input) : await api.channels.create(input);
      onSaved(saved);
    } catch (cause) {
      if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) {
        setFields(cause.fields);
        requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      } else {
        setFormError(errorMessage(cause));
      }
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!channel) return;
    setDeleting(true);
    try {
      await api.channels.remove(channel.id);
      setConfirmDelete(false);
      onDeleted(channel.id);
    } catch (cause) {
      toast(errorMessage(cause), 'error');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <form ref={formRef} className="sheet-form" onSubmit={onSubmit} noValidate>
      <SheetHeader
        title={editing ? 'Bearbeiten' : 'Neuer Kanal'}
        onCancel={onCancel}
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
        {!editing && <Segmented label="Art des Kanals" value={draft.type} onChange={(value) => update('type', value)} options={TYPE_OPTIONS} />}

        <Group footer={TYPE_META[draft.type].guide}>
          <TextRow label="Name" value={draft.name} onValue={(value) => update('name', value)} error={fields.name} placeholder={`Zum Beispiel ${TYPE_META[draft.type].label}`} autoCapitalize="sentences" autoComplete="off" />
          {draft.type === 'telegram' && (
            <>
              <SecretRow label="Bot-Token" saved={secrets.includes('botToken')} value={draft.botToken} onValue={(value) => update('botToken', value)} error={fields['config.botToken']} placeholder="123456:ABC…" />
              <TextRow label="Chat-ID" value={draft.chatId} onValue={(value) => update('chatId', value)} error={fields['config.chatId']} placeholder="-1001234567890" autoComplete="off" />
              <TelegramChatFinder botToken={draft.botToken} channelId={channel?.id} chatId={draft.chatId.trim()} onPick={(id) => update('chatId', id)} />
            </>
          )}
          {(draft.type === 'discord' || draft.type === 'slack') && (
            <SecretRow
              label="Webhook-URL"
              saved={secrets.includes('webhookUrl')}
              value={draft.webhookUrl}
              onValue={(value) => update('webhookUrl', value)}
              error={fields['config.webhookUrl']}
              placeholder={draft.type === 'discord' ? 'https://discord.com/api/webhooks/…' : 'https://hooks.slack.com/…'}
            />
          )}
          {draft.type === 'email' && (
            <>
              <TextRow label="SMTP-Server" value={draft.host} onValue={(value) => update('host', value)} error={fields['config.host']} placeholder="smtp.example.com" inputMode="url" autoComplete="off" />
              <TextRow label="Port" value={draft.port} onValue={(value) => update('port', value)} error={fields['config.port']} inputMode="numeric" autoComplete="off" />
              <SwitchRow
                label="Direkt verschlüsseln (TLS)"
                hint={draft.secure ? 'Üblich für Port 465' : 'STARTTLS ist Pflicht, üblich für Port 587'}
                checked={draft.secure}
                onChange={(value) => update('secure', value)}
              />
              <TextRow label="Benutzer" value={draft.username} onValue={(value) => update('username', value)} error={fields['config.username']} placeholder="Optional" autoComplete="off" />
              <SecretRow label="Passwort" saved={secrets.includes('password')} value={draft.password} onValue={(value) => update('password', value)} error={fields['config.password']} placeholder="Optional" />
              <TextRow label="Absender" value={draft.from} onValue={(value) => update('from', value)} error={fields['config.from']} placeholder="uptime@example.com" inputMode="email" autoComplete="off" />
              <TextRow label="Empfänger" value={draft.to} onValue={(value) => update('to', value)} error={fields['config.to']} placeholder="du@example.com" inputMode="email" autoComplete="off" />
            </>
          )}
        </Group>

        <Group>
          <SwitchRow label="Aktiv" hint="Inaktive Kanäle erhalten keine Mitteilungen." checked={draft.enabled} onChange={(value) => update('enabled', value)} />
          <SwitchRow label="Für neue Monitore vorwählen" checked={draft.defaultForNewMonitors} onChange={(value) => update('defaultForNewMonitors', value)} />
        </Group>

        {editing && (
          <button type="button" className="btn btn-danger btn-wide" onClick={() => setConfirmDelete(true)}>
            Kanal löschen
          </button>
        )}
      </SheetBody>
      <Confirm
        open={confirmDelete}
        title={`„${channel?.name ?? ''}“ löschen?`}
        text="Monitore senden dann nicht mehr über diesen Kanal."
        confirmLabel="Löschen"
        danger
        busy={deleting}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => void remove()}
      />
    </form>
  );
}

function ChannelStateLine({ channel }: { channel: Channel }) {
  if (!channel.enabled) return <span className="channel-state">Deaktiviert</span>;
  const errorIsLatest =
    channel.lastError && (channel.lastSuccessAt === null || (channel.lastErrorAt ?? 0) >= channel.lastSuccessAt);
  if (errorIsLatest) {
    return (
      <span className="channel-state channel-state-error">
        <StatusSymbol status="down" size={14} />
        <span>
          {channel.lastError}
          {channel.lastErrorAt !== null && (
            <>
              {' · '}
              <RelTime at={channel.lastErrorAt} />
            </>
          )}
        </span>
      </span>
    );
  }
  if (channel.lastSuccessAt !== null) {
    return (
      <span className="channel-state">
        Zuletzt zugestellt <RelTime at={channel.lastSuccessAt} />
      </span>
    );
  }
  return <span className="channel-state">Noch nichts zugestellt</span>;
}

type SheetState = { channel: Channel | null; trigger: HTMLElement | null; key: number };

export function ChannelsPage() {
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [shown, setShown] = useState<SheetState | null>(null);
  if (sheet && sheet !== shown) setShown(sheet);
  const [dirty, setDirty] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const nextKey = useRef(1);
  const toast = useToast();
  const addRef = useRef<HTMLButtonElement>(null);
  // The row that takes over focus from a deleted one, or null for "Neuer Kanal".
  const focusAfterDelete = useRef<{ id: string | null } | null>(null);

  useEffect(() => {
    const pending = focusAfterDelete.current;
    if (!pending) return;
    focusAfterDelete.current = null;
    const row = pending.id && document.querySelector<HTMLElement>(`[data-channel-row="${CSS.escape(pending.id)}"]`);
    (row || addRef.current)?.focus();
  }, [channels]);

  const load = async () => {
    setError(null);
    try {
      setChannels(await api.channels.list());
    } catch (cause) {
      if (cause instanceof ApiFailure && cause.status === 401) return;
      setError(errorMessage(cause));
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const replace = (saved: Channel) =>
    setChannels((current) => {
      const list = current ?? [];
      return list.some((channel) => channel.id === saved.id)
        ? list.map((channel) => (channel.id === saved.id ? saved : channel))
        : [...list, saved];
    });

  const test = async (channel: Channel) => {
    if (testing === channel.id) return;
    setTesting(channel.id);
    try {
      replace(await api.channels.test(channel.id));
      toast('Testnachricht zugestellt');
    } catch (cause) {
      toast(errorMessage(cause), 'error');
      // The server stored the error on the channel. Fetch it so that it stays visible.
      void load();
    } finally {
      setTesting(null);
    }
  };

  const open = (channel: Channel | null, trigger: HTMLElement) => setSheet({ channel, trigger, key: nextKey.current++ });

  const requestClose = (): boolean => {
    if (dirty) {
      setConfirmDiscard(true);
      return false;
    }
    setSheet(null);
    return true;
  };

  const addButton = (
    <button ref={addRef} type="button" className="btn btn-icon btn-tinted pressable" aria-label="Neuer Kanal" title="Neuer Kanal" onClick={(event) => open(null, event.currentTarget)}>
      <IconPlus size={20} />
    </button>
  );

  return (
    <Page title="Mitteilungen" actions={addButton}>
      {error && !channels && <ErrorState message={error} onRetry={() => void load()} />}
      {!error && !channels && (
        <div className="group-body">
          <div className="row">
            <SkeletonLines count={2} />
          </div>
          <div className="row">
            <SkeletonLines count={2} />
          </div>
        </div>
      )}
      {channels && channels.length === 0 && (
        <div className="placeholder">
          <IconBell size={32} className="placeholder-icon" />
          <h2>Noch kein Kanal</h2>
          <p>Richte einen Kanal ein, damit du bei einem Ausfall sofort Bescheid bekommst.</p>
          <button type="button" className="btn btn-primary" onClick={(event) => open(null, event.currentTarget)}>
            Kanal hinzufügen
          </button>
        </div>
      )}
      {channels && channels.length > 0 && (
        <Group footer="Alle aktiven Kanäle eines Monitors erhalten dessen Alarme. Welche das sind, legst du beim Monitor fest.">
          {channels.map((channel) => (
            <div className="row channel-row" key={channel.id}>
              <span className="channel-icon" aria-hidden="true">
                {TYPE_META[channel.config.type].icon}
              </span>
              <button type="button" className="channel-main" data-channel-row={channel.id} onClick={(event) => open(channel, event.currentTarget)} title={`${channel.name} bearbeiten`}>
                <span className="channel-name">
                  <span className="channel-name-text">{channel.name}</span>
                  <span className="channel-type">{TYPE_META[channel.config.type].label}</span>
                </span>
              </button>
              <button type="button" className="btn btn-tinted btn-compact" onClick={() => void test(channel)} aria-disabled={testing === channel.id}>
                {testing === channel.id ? 'Sendet …' : 'Testen'}
              </button>
              <IconChevronRight size={16} className="row-chevron" />
              <ChannelStateLine channel={channel} />
            </div>
          ))}
        </Group>
      )}

      {shown && (
        <Sheet
          open={sheet !== null}
          onClose={requestClose}
          onReopen={() => setSheet(shown)}
          onExited={() => {
            setShown(null);
            setDirty(false);
          }}
          trigger={shown.trigger}
          label={shown.channel ? 'Kanal bearbeiten' : 'Neuer Kanal'}
        >
          <ChannelForm
            key={shown.key}
            channel={shown.channel}
            setDirty={setDirty}
            onCancel={requestClose}
            onSaved={(saved) => {
              replace(saved);
              setDirty(false);
              setSheet(null);
              toast(shown.channel ? 'Änderungen gesichert' : 'Kanal angelegt');
            }}
            onDeleted={(id) => {
              const list = channels ?? [];
              const index = list.findIndex((channel) => channel.id === id);
              focusAfterDelete.current = { id: (list[index + 1] ?? list[index - 1])?.id ?? null };
              setChannels((current) => current?.filter((channel) => channel.id !== id) ?? null);
              setDirty(false);
              setSheet(null);
              toast('Kanal gelöscht');
            }}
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
              setSheet(null);
            }}
          />
        </Sheet>
      )}
    </Page>
  );
}
