import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { MonitorDetail, MonitorStatus, MonitorSummary } from '../shared/api.ts';
import {
  buildSections,
  collapsedAfterRename,
  groupNames,
  groupSuggestions,
  hasGroups,
  headerKey,
  matchesSearch,
  navKeys,
  outlineStep,
  parseCollapsed,
  rovingStop,
  rowKey,
  sameGroupName,
  sectionAlerts,
  sortMonitors,
} from '../web/src/lib/groups.ts';
import { draftFrom, liveMonitor } from '../web/src/lib/monitorDraft.ts';

function monitor(name: string, group = '', status: MonitorStatus = 'up'): MonitorSummary {
  return {
    id: name,
    name,
    type: 'http',
    target: `https://${name.toLowerCase()}.example.org/`,
    group,
    status,
    statusSince: 0,
    retrying: 0,
    lastCheckAt: null,
    lastLatencyMs: null,
    lastMessage: null,
    certExpiresAt: null,
    uptime24h: null,
    sparkline: [],
  };
}

const names = (list: MonitorSummary[]) => list.map((item) => item.name);

describe('sections', () => {
  test('without any group there is nothing to section', () => {
    assert.equal(hasGroups([monitor('A'), monitor('B')]), false);
    assert.equal(hasGroups([monitor('A'), monitor('B', 'X')]), true);
  });

  test('are alphabetical in German collation, with the ungrouped last', () => {
    const sections = buildSections([monitor('1'), monitor('2', 'Zebra'), monitor('3', 'Ärzte'), monitor('4', 'apfel'), monitor('5', 'Bahn')]);
    assert.deepEqual(sections.map((section) => section.group), ['apfel', 'Ärzte', 'Bahn', 'Zebra', '']);
  });

  test('keep their order when a status changes, and the severity sort inside', () => {
    const calm = sortMonitors([monitor('A1', 'A'), monitor('A2', 'A'), monitor('B1', 'B'), monitor('B2', 'B')]);
    assert.deepEqual(buildSections(calm).map((section) => section.group), ['A', 'B']);

    const sorted = sortMonitors([monitor('A1', 'A'), monitor('A2', 'A', 'paused'), monitor('B1', 'B'), monitor('B2', 'B', 'down'), monitor('A3', 'A', 'warn')]);
    assert.equal(sorted[0]?.name, 'B2', 'the most severe of all groups comes first in the flat order');
    const sections = buildSections(sorted);
    assert.deepEqual(sections.map((section) => section.group), ['A', 'B'], 'an outage in B does not move B up');
    assert.deepEqual(names(sections[0]?.monitors ?? []), ['A3', 'A1', 'A2']);
    assert.deepEqual(names(sections[1]?.monitors ?? []), ['B2', 'B1']);
  });

  test('a group named like the ungrouped section stays its own section, and odd names work', () => {
    const sections = buildSections([monitor('1'), monitor('2', 'Ohne Gruppe'), monitor('3', '__proto__'), monitor('4', 'constructor')]);
    assert.equal(sections.length, 4);
    assert.equal(sections.at(-1)?.group, '');
    assert.deepEqual(sections.flatMap((section) => names(section.monitors)).sort(), ['1', '2', '3', '4']);
  });

  test('group names are unique, sorted and leave out the empty one', () => {
    assert.deepEqual(groupNames([monitor('1', 'b'), monitor('2', 'a'), monitor('3', 'b'), monitor('4')]), ['a', 'b']);
  });
});

describe('section alerts', () => {
  test('count outages and warnings with the right plural, and nothing else', () => {
    assert.deepEqual(sectionAlerts([monitor('A'), monitor('B', '', 'paused'), monitor('C', '', 'pending')]), []);
    assert.deepEqual(sectionAlerts([monitor('A', '', 'down')]), [{ status: 'down', text: '1 Ausfall' }]);
    assert.deepEqual(sectionAlerts([monitor('A', '', 'down'), monitor('B', '', 'down'), monitor('C', '', 'warn')]), [
      { status: 'down', text: '2 Ausfälle' },
      { status: 'warn', text: '1 Warnung' },
    ]);
    assert.deepEqual(sectionAlerts([monitor('A', '', 'warn'), monitor('B', '', 'warn')]), [{ status: 'warn', text: '2 Warnungen' }]);
  });
});

describe('search', () => {
  test('matches name, target and group, ignoring case', () => {
    const item = monitor('Router', 'HomeLab');
    assert.equal(matchesSearch(item, ''), true);
    assert.equal(matchesSearch(item, 'rout'), true);
    assert.equal(matchesSearch(item, 'example.org'), true);
    assert.equal(matchesSearch(item, 'homelab'), true);
    assert.equal(matchesSearch(item, 'webseiten'), false);
    assert.equal(matchesSearch(monitor('Router'), 'ohne'), false);
  });
});

describe('keyboard order', () => {
  const sections = buildSections([monitor('A1', 'A'), monitor('A2', 'A'), monitor('B1', 'B'), monitor('C1')]);

  test('walks headers and rows top to bottom', () => {
    assert.deepEqual(navKeys(sections, new Set(), false), [headerKey('A'), rowKey('A1'), rowKey('A2'), headerKey('B'), rowKey('B1'), headerKey(''), rowKey('C1')]);
  });

  test('skips the rows of a collapsed section, but not its header', () => {
    assert.deepEqual(navKeys(sections, new Set(['A', '']), false), [headerKey('A'), headerKey('B'), rowKey('B1'), headerKey('')]);
  });

  test('while searching, every row counts and no header', () => {
    assert.deepEqual(navKeys(sections, new Set(['A', 'B', '']), true), [rowKey('A1'), rowKey('A2'), rowKey('B1'), rowKey('C1')]);
  });
});

describe('tab stop', () => {
  const state = { focusedHeader: null, selectedId: null, selectedGroup: null, focusedRowId: null };
  const keys = [headerKey('A'), rowKey('A1'), headerKey('B'), rowKey('B1')];

  test('is the first entry by default', () => {
    assert.equal(rovingStop(keys, state), headerKey('A'));
    assert.equal(rovingStop([], state), undefined);
  });

  test('is the selection, even when another row was focused', () => {
    assert.equal(rovingStop(keys, { ...state, selectedId: 'B1', selectedGroup: 'B', focusedRowId: 'A1' }), rowKey('B1'));
  });

  test('is the header hiding the selection', () => {
    assert.equal(rovingStop([headerKey('A'), rowKey('A1'), headerKey('B')], { ...state, selectedId: 'B1', selectedGroup: 'B', focusedRowId: 'A1' }), headerKey('B'));
  });

  test('stays on a focused header, so its rename button can be reached', () => {
    assert.equal(rovingStop(keys, { ...state, focusedHeader: 'B', selectedId: 'A1', selectedGroup: 'A' }), headerKey('B'));
  });

  test('falls back when the focused row is out of reach', () => {
    assert.equal(rovingStop([headerKey('A'), headerKey('B'), rowKey('B1')], { ...state, focusedRowId: 'A1' }), headerKey('A'));
  });
});

describe('group suggestions', () => {
  const groups = ['HomeLab', 'Kunden', 'Webseiten'];

  test('all of them while empty or when one is chosen', () => {
    assert.deepEqual(groupSuggestions(groups, ''), groups);
    assert.deepEqual(groupSuggestions(groups, '   '), groups);
    assert.deepEqual(groupSuggestions(groups, 'homelab'), groups);
  });

  test('narrowed by what is typed, and none for a new name', () => {
    assert.deepEqual(groupSuggestions(groups, 'se'), ['Webseiten']);
    assert.deepEqual(groupSuggestions(groups, 'Lab'), ['HomeLab']);
    assert.deepEqual(groupSuggestions(groups, 'Neu'), []);
  });

  test('the same name in another case or encoding is the same group', () => {
    assert.equal(sameGroupName('HomeLab', ' homelab '), true);
    assert.equal(sameGroupName('Büro', 'BÜRO'), true);
    assert.equal(sameGroupName('Buro', 'Büro'), false);
  });
});

describe('remembered collapse state', () => {
  test('survives anything in storage', () => {
    assert.deepEqual([...parseCollapsed(null)], []);
    assert.deepEqual([...parseCollapsed('')], []);
    assert.deepEqual([...parseCollapsed('kein json')], []);
    assert.deepEqual([...parseCollapsed('{"a":1}')], []);
    assert.deepEqual([...parseCollapsed('["A","",3,null]')], ['A', '']);
  });

  test('moves with a rename, and a merge takes the state of the group it joined', () => {
    assert.deepEqual([...collapsedAfterRename(new Set(['Alt', 'X']), 'Alt', 'Neu', false)].sort(), ['Neu', 'X']);
    assert.deepEqual([...collapsedAfterRename(new Set(['Alt']), 'Alt', 'Ziel', true)], []);
    assert.deepEqual([...collapsedAfterRename(new Set(['Alt', 'Ziel']), 'Alt', 'Ziel', true)], ['Ziel']);
    assert.deepEqual([...collapsedAfterRename(new Set(['X']), 'Alt', 'Neu', false)], ['X'], 'an open group stays open');
  });
});

describe('left and right in the outline', () => {
  const sections = buildSections([monitor('A', 'Eins'), monitor('B', 'Zwei'), monitor('C', 'Drei')]);
  const groups = sections.map((section) => section.group);
  const none = new Set<string>();

  test('a header opens to the right and closes to the left', () => {
    assert.deepEqual(outlineStep('ArrowLeft', headerKey('Zwei'), sections, none, false), { kind: 'collapse', group: 'Zwei' });
    assert.deepEqual(outlineStep('ArrowRight', headerKey('Zwei'), sections, new Set(['Zwei']), false), { kind: 'expand', group: 'Zwei' });
    assert.equal(outlineStep('ArrowRight', headerKey('Zwei'), sections, none, false), null, 'already open');
  });

  test('left on a closed header goes to the header above, and the first has none', () => {
    const closed = new Set(groups);
    assert.deepEqual(groups, ['Drei', 'Eins', 'Zwei']);
    assert.deepEqual(outlineStep('ArrowLeft', headerKey('Zwei'), sections, closed, false), { kind: 'focus', key: headerKey('Eins') });
    assert.equal(outlineStep('ArrowLeft', headerKey('Drei'), sections, closed, false), null);
  });

  test('left on a row goes to its header, right on a row does nothing', () => {
    assert.deepEqual(outlineStep('ArrowLeft', rowKey('B'), sections, none, false), { kind: 'focus', key: headerKey('Zwei') });
    assert.equal(outlineStep('ArrowRight', rowKey('B'), sections, none, false), null);
  });

  test('a search has no headers to reach and leaves the collapse state alone', () => {
    assert.equal(outlineStep('ArrowLeft', rowKey('B'), sections, none, true), null);
    assert.equal(outlineStep('ArrowLeft', headerKey('Zwei'), sections, none, true), null);
  });

  test('anything outside the list is no step', () => {
    assert.equal(outlineStep('ArrowLeft', '', sections, none, false), null);
    assert.equal(outlineStep('ArrowLeft', rowKey('weg'), sections, none, false), null);
  });
});

describe('the edit form starts from the live monitor', () => {
  // Fetched before the rename. It stays this old until the next check, which can be a day away.
  const stale: MonitorDetail = {
    ...monitor('Foo', 'Zeta'),
    intervalSeconds: 300,
    timeoutSeconds: 10,
    retries: 1,
    retryIntervalSeconds: 20,
    config: { type: 'tcp', host: 'foo.example.org', port: 22 },
    channelIds: ['c1'],
    pushUrl: null,
  } as MonitorDetail;

  test('a group changed since the fetch is in the draft, so saving does not bring back the old one', () => {
    const draft = draftFrom(liveMonitor(stale, { ...monitor('Foo', 'Neu') }));
    assert.equal(draft.group, 'Neu');
  });

  test('the name follows too, and what only the detail knows stays', () => {
    const draft = draftFrom(liveMonitor(stale, { ...monitor('Foo neu', '') }));
    assert.equal(draft.name, 'Foo neu');
    assert.equal(draft.group, '');
    assert.equal(draft.host, 'foo.example.org');
    assert.equal(draft.port, '22');
    assert.equal(draft.intervalSeconds, 300);
    assert.deepEqual(draft.channelIds, ['c1']);
  });

  test('without a summary the detail stands', () => {
    assert.equal(draftFrom(liveMonitor(stale, null)).group, 'Zeta');
  });
});
