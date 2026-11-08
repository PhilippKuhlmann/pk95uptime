import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { StatusPageConfig, StatusPageInput } from '../../../shared/api.ts';
import { ApiFailure, errorMessage } from '../lib/http.ts';
import { api } from './api.ts';
import { useMonitors } from './store.tsx';

type StatusPageDraft = {
  /** The page the draft belongs to. */
  pageId: string | null;
  config: StatusPageConfig | null;
  /** As last saved: the public address is the saved one, not the one being typed. */
  saved: StatusPageConfig | null;
  dirty: boolean;
  loadError: string | null;
  fields: Record<string, string>;
  formError: string | null;
  saving: boolean;
  setConfig: (config: StatusPageConfig) => void;
  /** Fetches a page, unless there are edits (to this or another page) that a fetch would overwrite. */
  load: (id: string) => Promise<void>;
  /** Resolves to true once the draft is saved. */
  save: () => Promise<boolean>;
  discard: () => void;
  /** Drops the draft altogether, after its page was deleted. */
  forget: () => void;
};

const StatusPageDraftContext = createContext<StatusPageDraft | null>(null);

/**
 * Edits that were open when the provider unmounted because the session ended. Logging in again
 * brings them back. In memory on purpose: a reload, which the browser asks about, still drops them.
 */
let keptDraft: StatusPageConfig | null = null;

export function useStatusPageDraft(): StatusPageDraft {
  const value = useContext(StatusPageDraftContext);
  if (!value) throw new Error('useStatusPageDraft außerhalb des Providers');
  return value;
}

export function toInput(config: StatusPageConfig): StatusPageInput {
  return {
    slug: config.slug,
    enabled: config.enabled,
    title: config.title,
    description: config.description,
    range: config.range,
    monitors: config.monitors,
  };
}

function withoutMonitors(config: StatusPageConfig, gone: Set<string>): StatusPageConfig {
  return { ...config, monitors: config.monitors.filter((entry) => !gone.has(entry.monitorId)) };
}

/**
 * Lives above the routes, so edits survive a switch to another tab, as they do in a native app.
 * Leaving the app itself is the one step that loses them, and the browser asks before that.
 */
export function StatusPageDraftProvider({ children }: { children: ReactNode }) {
  const { monitors } = useMonitors();
  const [pageId, setPageId] = useState<string | null>(null);
  const [config, setConfig] = useState<StatusPageConfig | null>(null);
  const [saved, setSaved] = useState<StatusPageConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const dirty = config !== null && saved !== null && JSON.stringify(config) !== JSON.stringify(saved);
  // A fetch or save may finish after further edits, so it needs the state of that moment.
  const latest = useRef({ pageId, config, saved, dirty, saving });
  latest.current = { pageId, config, saved, dirty, saving };
  const monitorsRef = useRef(monitors);
  monitorsRef.current = monitors;
  const requested = useRef<string | null>(null);

  useEffect(
    () => () => {
      if (latest.current.dirty) keptDraft = latest.current.config;
    },
    [],
  );

  const load = useCallback(async (id: string) => {
    if (latest.current.dirty) return;
    requested.current = id;
    if (latest.current.pageId !== id) {
      setPageId(id);
      setConfig(null);
      setSaved(null);
      setFields({});
      setFormError(null);
    }
    setLoadError(null);
    try {
      const next = await api.statusPages.get(id);
      if (latest.current.dirty || requested.current !== id) return;
      const kept = keptDraft?.id === id ? keptDraft : null;
      keptDraft = null;
      const known = monitorsRef.current;
      setConfig(
        kept && known ? { ...kept, monitors: kept.monitors.filter((entry) => known.some((monitor) => monitor.id === entry.monitorId)) } : (kept ?? next),
      );
      setSaved(next);
    } catch (cause) {
      if (requested.current !== id) return;
      if (cause instanceof ApiFailure && cause.status === 401) return;
      setLoadError(errorMessage(cause));
    }
  }, []);

  const save = useCallback(async () => {
    const { config: draft, dirty: changed, saving: inFlight } = latest.current;
    if (!draft || !changed || inFlight) return false;
    setSaving(true);
    setFields({});
    setFormError(null);
    try {
      const next = await api.statusPages.update(draft.id, toInput(draft));
      setSaved(next);
      // Edits made while the request was on its way stay in the draft.
      if (JSON.stringify(latest.current.config) === JSON.stringify(draft)) setConfig(next);
      return true;
    } catch (cause) {
      if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) setFields(cause.fields);
      else setFormError(errorMessage(cause));
      return false;
    } finally {
      setSaving(false);
    }
  }, []);

  const discard = useCallback(() => {
    const { saved: baseline } = latest.current;
    // Discarding right before a logout must not leave the edits to be kept on unmount.
    latest.current = { ...latest.current, dirty: false };
    if (baseline) setConfig(baseline);
    setFields({});
    setFormError(null);
  }, []);

  const forget = useCallback(() => {
    latest.current = { ...latest.current, dirty: false };
    requested.current = null;
    setPageId(null);
    setConfig(null);
    setSaved(null);
    setFields({});
    setFormError(null);
    setLoadError(null);
  }, []);

  // The server drops a deleted monitor from every page and refuses a draft that still names it.
  const knownIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!monitors) return;
    const ids = new Set(monitors.map((monitor) => monitor.id));
    const gone = new Set([...knownIds.current].filter((id) => !ids.has(id)));
    knownIds.current = ids;
    const { config: draft, saved: baseline } = latest.current;
    if (!draft || !draft.monitors.some((entry) => gone.has(entry.monitorId))) return;
    setConfig(withoutMonitors(draft, gone));
    if (baseline) setSaved(withoutMonitors(baseline, gone));
    // Field errors are addressed by position, and the positions just changed.
    setFields({});
  }, [monitors]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const value = useMemo(
    () => ({ pageId, config, saved, dirty, loadError, fields, formError, saving, setConfig, load, save, discard, forget }),
    [pageId, config, saved, dirty, loadError, fields, formError, saving, load, save, discard, forget],
  );

  return <StatusPageDraftContext.Provider value={value}>{children}</StatusPageDraftContext.Provider>;
}
