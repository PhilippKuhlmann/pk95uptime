// The notification channels (Core: livewire/notifications/index.blade.php): list with type badge,
// last delivery, "Testen", on/off, edit and delete; create and edit in a form dialog.

import { useEffect, useRef, useState } from 'react';
import type { Channel } from '../../../../shared/api.ts';
import { Icon } from '../../kit/icons.tsx';
import { Badge, Button, Callout, EmptyState, IconButton, PageHeader, Panel, SkeletonRows } from '../../kit/kit.tsx';
import { useConfirm, useNotice } from '../../kit/overlays.tsx';
import { formatAbsolute, formatRelative } from '../../lib/format.ts';
import { useNow } from '../../lib/hooks.ts';
import { ApiFailure, errorMessage } from '../../lib/http.ts';
import { api } from '../api.ts';
import { ChannelDialog, TYPE_LABELS } from './channels/ChannelDialog.tsx';

function When({ at }: { at: number }) {
  const now = useNow();
  return (
    <time dateTime={new Date(at).toISOString()} data-tip={formatAbsolute(at)}>
      {formatRelative(at, now)}
    </time>
  );
}

/** Where the channel delivers to, without any secret. */
function target(channel: Channel): string {
  const config = channel.config;
  switch (config.type) {
    case 'telegram':
      return config.chatId ? `Chat ${config.chatId}` : 'Keine Chat-ID';
    case 'discord':
    case 'slack':
      return channel.secretsSet.includes('webhookUrl') ? 'Webhook hinterlegt' : 'Kein Webhook hinterlegt';
    case 'email':
      return `${config.host}:${config.port} an ${config.to}`;
  }
}

function DeliveryLine({ channel }: { channel: Channel }) {
  const errorIsLatest = channel.lastError && (channel.lastSuccessAt === null || (channel.lastErrorAt ?? 0) >= channel.lastSuccessAt);
  if (errorIsLatest) {
    return (
      <div className="mt-1 wrap-anywhere text-xs text-rose-600 dark:text-rose-400">
        Fehler{channel.lastErrorAt !== null && <> <When at={channel.lastErrorAt} /></>}: {channel.lastError}
      </div>
    );
  }
  if (channel.lastSuccessAt !== null) {
    return (
      <div className="mt-1 text-xs text-green-700 dark:text-green-400">
        Zuletzt zugestellt <When at={channel.lastSuccessAt} />
      </div>
    );
  }
  return <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">Noch nichts zugestellt</div>;
}

type Editing = { channel: Channel | null; key: number };

export function ChannelsPage() {
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [toggling, setToggling] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const nextKey = useRef(1);
  const addRef = useRef<HTMLButtonElement>(null);
  // The row that takes over focus from a deleted one, or null for "Kanal anlegen".
  const focusAfterDelete = useRef<{ id: string | null } | null>(null);
  const notice = useNotice();
  const confirm = useConfirm();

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

  useEffect(() => {
    const pending = focusAfterDelete.current;
    if (!pending) return;
    focusAfterDelete.current = null;
    const row = pending.id && document.querySelector<HTMLElement>(`[data-channel-edit="${CSS.escape(pending.id)}"]`);
    (row || addRef.current)?.focus();
  }, [channels]);

  const replace = (saved: Channel) =>
    setChannels((current) => {
      const list = current ?? [];
      return list.some((channel) => channel.id === saved.id) ? list.map((channel) => (channel.id === saved.id ? saved : channel)) : [...list, saved];
    });

  const open = (channel: Channel | null) => setEditing({ channel, key: nextKey.current++ });

  const test = async (channel: Channel) => {
    if (testing === channel.id) return;
    setTesting(channel.id);
    try {
      replace(await api.channels.test(channel.id));
      notice('success', 'Testnachricht gesendet.');
    } catch (cause) {
      notice('error', errorMessage(cause));
      // The server stored the error on the channel. Fetch it so that it stays visible.
      void load();
    } finally {
      setTesting(null);
    }
  };

  const toggle = async (channel: Channel) => {
    if (toggling === channel.id) return;
    setToggling(channel.id);
    try {
      // The config of a fetched channel carries no secrets; absent secrets keep the stored ones.
      const saved = await api.channels.update(channel.id, {
        name: channel.name,
        enabled: !channel.enabled,
        defaultForNewMonitors: channel.defaultForNewMonitors,
        config: channel.config,
      });
      replace(saved);
      notice('success', saved.enabled ? 'Kanal eingeschaltet.' : 'Kanal ausgeschaltet.');
    } catch (cause) {
      notice('error', errorMessage(cause));
    } finally {
      setToggling(null);
    }
  };

  const remove = (channel: Channel) =>
    confirm({
      title: `Kanal „${channel.name}“ löschen?`,
      text: 'Monitore melden dann nicht mehr über diesen Kanal.',
      button: 'Löschen',
      ok: async () => {
        try {
          await api.channels.remove(channel.id);
          const list = channels ?? [];
          const index = list.findIndex((entry) => entry.id === channel.id);
          focusAfterDelete.current = { id: (list[index + 1] ?? list[index - 1])?.id ?? null };
          setChannels((current) => current?.filter((entry) => entry.id !== channel.id) ?? null);
          notice('success', 'Kanal gelöscht.');
        } catch (cause) {
          notice('error', errorMessage(cause));
        }
      },
    });

  return (
    <div>
      <PageHeader title="Benachrichtigungen" sub="Kanäle, über die PK95 Uptime Ausfälle und Erholungen meldet. Welche Kanäle ein Monitor nutzt, legst du am Monitor fest.">
        <Button ref={addRef} onClick={() => open(null)}>
          <Icon name="plus" className="h-4 w-4" sw={2.2} />
          Kanal anlegen
        </Button>
      </PageHeader>

      {error && (
        <Callout
          tone="gelb"
          role="alert"
          className="m-3"
          title="Die Kanäle konnten nicht geladen werden."
          actions={
            <Button color="gray" size="sm" onClick={() => void load()}>
              Erneut versuchen
            </Button>
          }
        >
          {error}
        </Callout>
      )}

      {!error && !channels && <SkeletonRows rows={3} />}

      {channels && channels.length === 0 && (
        <EmptyState message="Noch kein Kanal. Lege einen an, damit du bei einem Ausfall sofort Bescheid bekommst.">
          <Button color="tint" onClick={() => open(null)}>
            <Icon name="plus" className="h-4 w-4" sw={2.2} />
            Kanal anlegen
          </Button>
        </EmptyState>
      )}

      {channels && channels.length > 0 && (
        <Panel polster="keins" className="m-3 divide-y divide-gray-100 dark:divide-gray-700">
          {channels.map((channel) => (
            <div key={channel.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1 basis-56">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="wrap-anywhere font-DINPro-bold text-gray-900 dark:text-gray-100">{channel.name}</span>
                  <Badge tone="gray">{TYPE_LABELS[channel.config.type]}</Badge>
                  {!channel.enabled && <Badge tone="muted">Aus</Badge>}
                </div>
                <div className="wrap-anywhere text-xs text-gray-500 dark:text-gray-400">
                  {target(channel)}
                  {channel.defaultForNewMonitors && ' · für neue Monitore vorausgewählt'}
                </div>
                <DeliveryLine channel={channel} />
              </div>
              <span className="flex gap-1">
                <Button color="gray" size="sm" className="max-sm:min-h-9" busy={testing === channel.id} disabled={testing === channel.id} onClick={() => void test(channel)}>
                  Testen
                </Button>
                <IconButton
                  title={channel.enabled ? 'Ausschalten' : 'Einschalten'}
                  icon={channel.enabled ? 'stop' : 'play'}
                  disabled={toggling === channel.id}
                  onClick={() => void toggle(channel)}
                />
                <IconButton title="Bearbeiten" icon="pencil" data-channel-edit={channel.id} onClick={() => open(channel)} />
                <IconButton title="Löschen" icon="trash" tone="rot" onClick={() => remove(channel)} />
              </span>
            </div>
          ))}
        </Panel>
      )}

      {editing && (
        <ChannelDialog
          key={editing.key}
          channel={editing.channel}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            replace(saved);
            setEditing(null);
            notice('success', editing.channel ? 'Kanal gespeichert.' : 'Kanal angelegt.');
          }}
        />
      )}
    </div>
  );
}
