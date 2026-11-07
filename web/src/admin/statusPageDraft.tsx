import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { StatusPageConfig } from '../../../shared/api.ts';
import { ApiFailure, errorMessage } from '../lib/http.ts';
import { api } from './api.ts';
import { useMonitors } from './store.tsx';

type StatusPageDraft = {
  config: StatusPageConfig | null;
  dirty: boolean;
  loadError: string | null;
  fields: Record<string, string>;
  formError: string | null;
  saving: boolean;
  setConfig: (config: StatusPageConfig) => void;
  /** Fetches the saved config, unless there are edits that a fetch would overwrite. */
  load: () => Promise<void>;
  /** Resolves to true once the draft is saved. */
  save: () => Promise<boolean>;
  discard: () => void;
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

function withoutMonitors(config: StatusPageConfig, gone: Set<string>): StatusPageConfig {
  return { ...config, monitors: config.monitors.filter((entry) => !gone.has(entry.monitorId)) };
}

/**
 * Lives above the routes, so edits survive a switch to another tab, as they do in a native app.
 * Leaving the page itself is the one step that loses them, and the browser asks before that.
 */
export function StatusPageDraftProvider({ children }: { children: ReactNode }) {
  const { monitors } = useMonitors();
  const [config, setConfig] = useState<StatusPageConfig | null>(null);
  const [saved, setSaved] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const dirty = config !== null && JSON.stringify(config) !== saved;
  // A fetch or save may finish after further edits, so it needs the state of that moment.
  const latest = useRef({ config, saved, dirty, saving });
  latest.current = { config, saved, dirty, saving };
  const monitorsRef = useRef(monitors);
  monitorsRef.current = monitors;

  useEffect(
    () => () => {
      if (latest.current.dirty) keptDraft = latest.current.config;
    },
    [],
  );

  const load = useCallback(async () => {
    if (latest.current.dirty) return;
    setLoadError(null);
    try {
      const next = await api.statusPage.get();
      if (latest.current.dirty) return;
      const kept = keptDraft;
      keptDraft = null;
      const known = monitorsRef.current;
      setConfig(
        kept && known
          ? { ...kept, monitors: kept.monitors.filter((entry) => known.some((monitor) => monitor.id === entry.monitorId)) }
          : (kept ?? next),
      );
      setSaved(JSON.stringify(next));
    } catch (cause) {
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
      const next = await api.statusPage.save(draft);
      setSaved(JSON.stringify(next));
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
    if (baseline) setConfig(JSON.parse(baseline) as StatusPageConfig);
    setFields({});
    setFormError(null);
  }, []);

  // The server drops a deleted monitor from the page and refuses a draft that still names it.
  const knownIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!monitors) return;
    const ids = new Set(monitors.map((monitor) => monitor.id));
    const gone = new Set([...knownIds.current].filter((id) => !ids.has(id)));
    knownIds.current = ids;
    const { config: draft, saved: baseline } = latest.current;
    if (!draft || !draft.monitors.some((entry) => gone.has(entry.monitorId))) return;
    setConfig(withoutMonitors(draft, gone));
    if (baseline) setSaved(JSON.stringify(withoutMonitors(JSON.parse(baseline) as StatusPageConfig, gone)));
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
    () => ({ config, dirty, loadError, fields, formError, saving, setConfig, load, save, discard }),
    [config, dirty, loadError, fields, formError, saving, load, save, discard],
  );

  return <StatusPageDraftContext.Provider value={value}>{children}</StatusPageDraftContext.Provider>;
}
