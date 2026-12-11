// Status pages (Core: modules/uptime/status-pages.blade.php): the list of public pages with open,
// copy link, edit and delete; create and edit in a form dialog. /status-pages/:id opens the dialog
// of that page.

import { useCallback, useEffect, useState } from 'react';
import type { StatusPageConfig } from '../../../../shared/api.ts';
import { Icon } from '../../kit/icons.tsx';
import { Badge, Button, Callout, EmptyState, IconButton, LinkButton, PageHeader, Panel, SkeletonRows } from '../../kit/kit.tsx';
import { useConfirm, useNotice } from '../../kit/overlays.tsx';
import { errorMessage } from '../../lib/http.ts';
import { api } from '../api.ts';
import { navigate, statusPagePath } from '../router.ts';
import { useMonitors } from '../store.tsx';
import { publicPath, publicUrl, RANGE_LABEL, StatusPageForm } from './status-pages/StatusPageForm.tsx';

const LIST_PATH = '/status-pages';

function monitorsText(count: number): string {
  return count === 1 ? '1 Monitor' : `${count} Monitore`;
}

/** Clipboard API where allowed (https, localhost), the old way on a plain http address. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.className = 'fixed -left-[9999px] top-0';
    document.body.appendChild(area);
    area.select();
    let done = false;
    try {
      done = document.execCommand('copy');
    } catch {
      done = false;
    }
    area.remove();
    return done;
  }
}

type Dialog = { kind: 'new' } | { kind: 'edit'; page: StatusPageConfig };

export function StatusPagesPage({ editId }: { editId?: string }) {
  const { monitors } = useMonitors();
  const notice = useNotice();
  const confirm = useConfirm();
  const [pages, setPages] = useState<StatusPageConfig[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setPages(await api.statusPages.list());
    } catch (cause) {
      setLoadError(errorMessage(cause));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // /status-pages/:id opens the dialog of that page: from the list, or fetched when the list
  // does not have it (yet).
  const editingId = dialog?.kind === 'edit' ? dialog.page.id : null;
  useEffect(() => {
    if (!editId) {
      setDialog((current) => (current?.kind === 'edit' ? null : current));
      return;
    }
    if (editingId === editId) return;
    const known = pages?.find((page) => page.id === editId);
    if (known) {
      setDialog({ kind: 'edit', page: known });
      return;
    }
    if (!pages && !loadError) return;
    let cancelled = false;
    api.statusPages.get(editId).then(
      (page) => {
        if (!cancelled) setDialog({ kind: 'edit', page });
      },
      (cause: unknown) => {
        if (cancelled) return;
        notice('error', errorMessage(cause));
        navigate(LIST_PATH, { replace: true, keepFocus: true });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [editId, editingId, pages, loadError, notice]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const close = () => {
    setDialog(null);
    if (editId) navigate(LIST_PATH, { replace: true, keepFocus: true });
  };

  const onSaved = (page: StatusPageConfig, created: boolean) => {
    setPages((current) => {
      const list = current ?? [];
      return created ? [...list, page] : list.map((item) => (item.id === page.id ? page : item));
    });
    notice('success', created ? 'Statusseite angelegt.' : 'Statusseite gespeichert.');
    close();
  };

  const remove = async (page: StatusPageConfig) => {
    try {
      await api.statusPages.remove(page.id);
      setPages((current) => current?.filter((item) => item.id !== page.id) ?? null);
      notice('success', 'Statusseite gelöscht.');
      if (dialog?.kind === 'edit' && dialog.page.id === page.id) close();
    } catch (cause) {
      notice('error', errorMessage(cause));
    }
  };

  const askDelete = (page: StatusPageConfig) => {
    confirm({
      title: `Statusseite „${page.title || 'Ohne Titel'}“ löschen?`,
      text: 'Die öffentliche Adresse ist danach nicht mehr erreichbar. Die Monitore und ihr Verlauf bleiben.',
      button: 'Löschen',
      ok: () => void remove(page),
    });
  };

  const copy = async (page: StatusPageConfig) => {
    if (await copyText(publicUrl(page.slug))) {
      setCopied(page.id);
      notice('success', 'Link kopiert.');
    } else {
      notice('error', 'Der Link ließ sich nicht kopieren.');
    }
  };

  const origin = window.location.origin;

  return (
    <div>
      <PageHeader
        title="Statusseiten"
        sub={
          <>
            Öffentliche Seiten unter <span className="font-mono wrap-anywhere">{origin}/status/&lt;adresse&gt;</span>, ohne Anmeldung erreichbar. Sie zeigen nur die Anzeigenamen, nie die Ziele.
          </>
        }
      >
        <Button onClick={() => setDialog({ kind: 'new' })}>
          <Icon name="plus" className="h-4 w-4" sw={2.2} />
          Statusseite anlegen
        </Button>
      </PageHeader>

      {loadError && (
        <Callout
          tone="gelb"
          title="Statusseiten nicht geladen"
          className="m-3"
          role="alert"
          actions={
            <Button color="gray" size="sm" onClick={() => void load()}>
              Erneut versuchen
            </Button>
          }
        >
          {loadError}
        </Callout>
      )}

      {!pages && !loadError && <SkeletonRows rows={3} />}

      {pages && pages.length === 0 && (
        <EmptyState message="Noch keine Statusseite. Lege für jede Zielgruppe eine eigene Seite an, zum Beispiel eine für Kunden und eine fürs HomeLab.">
          <Button onClick={() => setDialog({ kind: 'new' })}>
            <Icon name="plus" className="h-4 w-4" sw={2.2} />
            Statusseite anlegen
          </Button>
        </EmptyState>
      )}

      {pages && pages.length > 0 && (
        <>
          <Panel polster="keins" className="m-3 divide-y divide-gray-100 dark:divide-gray-700">
            {pages.map((page) => {
              const url = publicUrl(page.slug);
              return (
                <div key={page.id} className="flex flex-wrap items-center gap-3 px-4 py-3" data-status-page={page.id}>
                  {/* min-w-48: on phones the buttons move to their own line instead of squeezing the title */}
                  <div className="min-w-48 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-DINPro-bold text-gray-900 dark:text-gray-100">{page.title || 'Ohne Titel'}</span>
                      {page.enabled ? <Badge tone="green">Öffentlich</Badge> : <Badge tone="gray">Aus</Badge>}
                    </div>
                    <div className="font-mono text-xs text-gray-500 wrap-anywhere dark:text-gray-400">
                      {publicPath(page.slug)} · {monitorsText(page.monitors.length)} · {RANGE_LABEL[page.range]}
                    </div>
                    {!page.enabled && <div className="mt-1 text-xs text-gray-600 dark:text-gray-300">Nicht öffentlich: In der Seite „Öffentlich erreichbar“ einschalten.</div>}
                  </div>
                  {page.enabled && (
                    <span className="flex items-center gap-1">
                      <LinkButton href={url} target="_blank" rel="noopener" color="gray" size="sm" data-tip={url}>
                        <Icon name="external" className="h-4 w-4" />
                        Öffnen
                      </LinkButton>
                      <IconButton title="Link kopieren" icon={copied === page.id ? 'check' : 'copy'} onClick={() => void copy(page)} className={copied === page.id ? 'text-green-600 dark:text-green-400' : undefined} />
                    </span>
                  )}
                  <span className="flex gap-1">
                    <IconButton title="Bearbeiten" icon="pencil" onClick={() => navigate(statusPagePath(page.id), { keepFocus: true })} />
                    <IconButton title="Löschen" icon="trash" tone="rot" onClick={() => askDelete(page)} />
                  </span>
                </div>
              );
            })}
          </Panel>
          <p className="mx-4 text-xs text-gray-500 dark:text-gray-400">
            Jede Seite hat ihre eigene Adresse und zeigt nur die Monitore, die du ihr gibst. Ohne Adresse zeigt <span className="font-mono">/status</span> die erste öffentliche Seite.
          </p>
        </>
      )}

      {dialog && (
        <StatusPageForm
          key={dialog.kind === 'edit' ? dialog.page.id : 'new'}
          page={dialog.kind === 'edit' ? dialog.page : null}
          pages={pages ?? []}
          monitors={monitors}
          onClose={close}
          onSaved={onSaved}
          onDelete={(page) => void remove(page)}
        />
      )}
    </div>
  );
}
