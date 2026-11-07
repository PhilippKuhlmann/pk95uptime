// Pure rules of the grouped monitor list: no DOM and no React, so server/web-groups.test.ts can
// run them directly.

import type { MonitorStatus, MonitorSummary } from '../../../shared/api.ts';

export const NO_GROUP_LABEL = 'Ohne Gruppe';

const STATUS_ORDER: Record<MonitorStatus, number> = { down: 0, warn: 1, pending: 2, up: 3, paused: 4 };

/** Outages first, then warnings; alphabetical inside each group, so rows do not shuffle. */
export function sortMonitors(list: MonitorSummary[]): MonitorSummary[] {
  return [...list].sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name, 'de'),
  );
}

export function outageCountText(down: number): string {
  return down === 1 ? '1 Ausfall' : `${down} Ausfälle`;
}

export function warnCountText(warn: number): string {
  return warn === 1 ? '1 Warnung' : `${warn} Warnungen`;
}

/** Same rule as the server: case and the encoding of an umlaut do not make a different group. */
export function sameGroupName(a: string, b: string): boolean {
  const key = (name: string) => name.trim().normalize('NFC').toLocaleLowerCase('de');
  return key(a) === key(b);
}

export function hasGroups(list: MonitorSummary[]): boolean {
  return list.some((monitor) => monitor.group !== '');
}

/** Every group in use, alphabetical. */
export function groupNames(list: MonitorSummary[]): string[] {
  return [...new Set(list.map((monitor) => monitor.group).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'de'));
}

/** All of them, unless the typed text narrows them down. A name already chosen leaves the others in reach. */
export function groupSuggestions(names: string[], typed: string): string[] {
  const needle = typed.trim().normalize('NFC').toLocaleLowerCase('de');
  if (!needle || names.some((name) => sameGroupName(name, typed))) return names;
  return names.filter((name) => name.normalize('NFC').toLocaleLowerCase('de').includes(needle));
}

/** `needle` is the trimmed query in lower case; empty matches everything. */
export function matchesSearch(monitor: MonitorSummary, needle: string): boolean {
  return (
    !needle ||
    monitor.name.toLocaleLowerCase('de').includes(needle) ||
    monitor.target.toLocaleLowerCase('de').includes(needle) ||
    monitor.group.toLocaleLowerCase('de').includes(needle)
  );
}

export type Section = {
  /** '' is the section of monitors without a group. */
  group: string;
  monitors: MonitorSummary[];
};

/**
 * One section per group, alphabetical, with the ungrouped last. Their order never depends on a
 * status, so a group stays where people expect it. A section keeps the order of `list`.
 */
export function buildSections(list: MonitorSummary[]): Section[] {
  const byGroup = new Map<string, MonitorSummary[]>();
  for (const monitor of list) {
    const members = byGroup.get(monitor.group);
    if (members) members.push(monitor);
    else byGroup.set(monitor.group, [monitor]);
  }
  return [...byGroup.keys()]
    .sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b, 'de')))
    .map((group) => ({ group, monitors: byGroup.get(group) ?? [] }));
}

export type SectionAlert = { status: 'down' | 'warn'; text: string };

/** What a section header has to report, also while collapsed. Empty when nothing is wrong. */
export function sectionAlerts(monitors: MonitorSummary[]): SectionAlert[] {
  const down = monitors.filter((monitor) => monitor.status === 'down').length;
  const warn = monitors.filter((monitor) => monitor.status === 'warn').length;
  const alerts: SectionAlert[] = [];
  if (down > 0) alerts.push({ status: 'down', text: outageCountText(down) });
  if (warn > 0) alerts.push({ status: 'warn', text: warnCountText(warn) });
  return alerts;
}

// ── Keyboard ──────────────────────────────────────────────────────────────

export const rowKey = (id: string): string => `row:${id}`;
export const headerKey = (group: string): string => `head:${group}`;

/** What the arrow keys walk through, top to bottom. While searching, every section is open and only rows count. */
export function navKeys(sections: Section[], collapsed: ReadonlySet<string>, searching: boolean): string[] {
  const keys: string[] = [];
  for (const section of sections) {
    if (!searching) keys.push(headerKey(section.group));
    if (searching || !collapsed.has(section.group)) keys.push(...section.monitors.map((monitor) => rowKey(monitor.id)));
  }
  return keys;
}

/**
 * The one entry of the list that Tab reaches. A header with focus keeps it, so its rename button
 * comes next. Otherwise the selection, or the header hiding the selection.
 */
export function rovingStop(
  keys: string[],
  state: { focusedHeader: string | null; selectedId: string | null; selectedGroup: string | null; focusedRowId: string | null },
): string | undefined {
  const candidates = [
    state.focusedHeader === null ? null : headerKey(state.focusedHeader),
    state.selectedId === null ? null : rowKey(state.selectedId),
    state.selectedGroup === null ? null : headerKey(state.selectedGroup),
    state.focusedRowId === null ? null : rowKey(state.focusedRowId),
  ];
  return candidates.find((key) => key !== null && keys.includes(key)) ?? keys[0];
}

export type OutlineStep = { kind: 'collapse' | 'expand'; group: string } | { kind: 'focus'; key: string };

/**
 * Left and right as in a native sidebar. On a header, right opens and left closes, and left on a
 * closed header goes to the header above. On a row, left goes to its header. While searching there
 * are no headers to reach and nothing to close.
 */
export function outlineStep(direction: 'ArrowLeft' | 'ArrowRight', current: string, sections: Section[], collapsed: ReadonlySet<string>, searching: boolean): OutlineStep | null {
  if (searching) return null;
  const index = sections.findIndex((section) => headerKey(section.group) === current);
  const section = sections[index];
  if (section) {
    const closed = collapsed.has(section.group);
    if (direction === 'ArrowRight') return closed ? { kind: 'expand', group: section.group } : null;
    if (!closed) return { kind: 'collapse', group: section.group };
    const above = sections[index - 1];
    return above ? { kind: 'focus', key: headerKey(above.group) } : null;
  }
  if (direction === 'ArrowRight') return null;
  const owner = sections.find((candidate) => candidate.monitors.some((monitor) => rowKey(monitor.id) === current));
  return owner ? { kind: 'focus', key: headerKey(owner.group) } : null;
}

// ── Remembered collapse state ─────────────────────────────────────────────

/** Whatever is in storage, a broken value must not break the list. */
export function parseCollapsed(raw: string | null): Set<string> {
  if (!raw) return new Set();
  try {
    const value: unknown = JSON.parse(raw);
    return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  } catch {
    return new Set();
  }
}

/** A renamed group stays collapsed. A merged one takes on the state of the group it joined. */
export function collapsedAfterRename(collapsed: ReadonlySet<string>, from: string, to: string, targetExisted: boolean): Set<string> {
  const next = new Set(collapsed);
  if (!next.delete(from)) return next;
  if (!targetExisted) next.add(to);
  return next;
}
