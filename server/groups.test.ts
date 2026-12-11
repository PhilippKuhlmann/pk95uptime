import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { before, describe, test } from 'node:test';
import type { GroupRenameResult, MonitorDetail, MonitorInput, MonitorSummary } from '../shared/api.ts';
import type { Checker } from './checks/common.ts';
import type { MonitorConfig } from '../shared/api.ts';
import { MIGRATIONS, openDatabase } from './db.ts';
import { Client, monitorInput, setupAdmin, startServer, tempDir, waitFor, type TestServer } from './test-helpers.ts';

const stubCheck: Checker<MonitorConfig> = async () => ({ status: 'up', latencyMs: 9, message: 'ok', certExpiresAt: null });
const TCP: MonitorConfig = { type: 'tcp', host: 'localhost', port: 1 };

function freshServer(extra: Parameters<typeof startServer>[0] = {}): Promise<TestServer> {
  return startServer({
    ...extra,
    overrides: { scheduler: { check: stubCheck, startJitterMs: () => 0, shutdownGraceMs: 100 }, app: { check: stubCheck } },
  });
}

async function create(admin: Client, overrides: Partial<MonitorInput>): Promise<MonitorDetail> {
  const { status, body } = await admin.json<MonitorDetail>('POST', '/api/monitors', monitorInput(TCP, overrides));
  assert.equal(status, 201);
  return body;
}

const rename = (admin: Client, from: unknown, to: unknown) => admin.json<GroupRenameResult & { error: string; fields: Record<string, string> }>('POST', '/api/monitors/groups/rename', { from, to });

describe('migration to version 2', () => {
  /** A database as version 1 left it, with one row in every table that points at a monitor. */
  function versionOneDatabase(): string {
    const dir = tempDir();
    const db = new DatabaseSync(join(dir, 'uptime.db'));
    db.exec(MIGRATIONS[0] as string);
    db.exec('PRAGMA user_version = 1');
    db.prepare(
      `INSERT INTO monitors (id, name, type, config, interval_seconds, timeout_seconds, retries, retry_interval_seconds,
         push_token, status, status_since, consecutive_failures, last_check_at, last_latency_ms, last_message, created_at)
       VALUES ('m1', 'Bestand', 'tcp', ?, 60, 5, 2, 20, NULL, 'down', 1000, 3, 2000, 12, 'Verbindung abgelehnt', 500)`,
    ).run(JSON.stringify(TCP));
    db.prepare(`INSERT INTO heartbeats (monitor_id, at, status, latency_ms, message) VALUES ('m1', 2000, 'down', 12, 'Verbindung abgelehnt')`).run();
    db.prepare(`INSERT INTO daily_stats (monitor_id, day, up_checks, down_checks, latency_sum, latency_count) VALUES ('m1', '2026-11-01', 5, 1, 60, 5)`).run();
    db.prepare(`INSERT INTO incidents (id, monitor_id, started_at, resolved_at, cause) VALUES ('i1', 'm1', 1000, NULL, 'Verbindung abgelehnt')`).run();
    db.prepare(`INSERT INTO channels (id, name, type, enabled, default_for_new, config, created_at) VALUES ('c1', 'Mail', 'slack', 1, 0, '{}', 500)`).run();
    db.prepare(`INSERT INTO monitor_channels (monitor_id, channel_id) VALUES ('m1', 'c1')`).run();
    db.prepare(`INSERT INTO settings (key, value) VALUES ('status_page', '{"enabled":true}')`).run();
    db.close();
    return dir;
  }

  test('keeps every row and leaves existing monitors without a group', () => {
    const dir = versionOneDatabase();
    const db = openDatabase(dir);
    try {
      assert.deepEqual({ ...(db.prepare('PRAGMA user_version').get() as object) }, { user_version: MIGRATIONS.length });
      const row = db.prepare("SELECT * FROM monitors WHERE id = 'm1'").get() as Record<string, unknown>;
      assert.equal(row.group_name, '');
      assert.equal(row.name, 'Bestand');
      assert.equal(row.status, 'down');
      assert.equal(row.status_since, 1000);
      assert.equal(row.consecutive_failures, 3);
      assert.equal(row.last_message, 'Verbindung abgelehnt');
      const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      for (const table of ['heartbeats', 'daily_stats', 'incidents', 'channels', 'monitor_channels', 'settings']) {
        assert.equal(count(table), 1, table);
      }
    } finally {
      db.close();
    }
  });

  test('a second start changes nothing', () => {
    const dir = versionOneDatabase();
    openDatabase(dir).close();
    const db = openDatabase(dir);
    try {
      assert.equal((db.prepare("SELECT group_name FROM monitors WHERE id = 'm1'").get() as { group_name: string }).group_name, '');
    } finally {
      db.close();
    }
  });

  test('the API serves a migrated monitor with an empty group, and a new database gets the column too', async () => {
    const dir = versionOneDatabase();
    const server = await freshServer({ config: { dataDir: dir }, startScheduler: false });
    const admin = await setupAdmin(server);
    const list = await admin.json<MonitorSummary[]>('GET', '/api/monitors');
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0]?.group, '');
    assert.equal(list.body[0]?.status, 'down');

    const fresh = await setupAdmin(await freshServer());
    assert.equal((await create(fresh, {})).group, '');
  });
});


describe('migration to version 3', () => {
  function versionTwoDatabase(statusPage: string | null): string {
    const dir = tempDir();
    const db = new DatabaseSync(join(dir, 'uptime.db'));
    db.exec(MIGRATIONS[0] as string);
    db.exec(MIGRATIONS[1] as string);
    db.exec('PRAGMA user_version = 2');
    if (statusPage !== null) db.prepare(`INSERT INTO settings (key, value) VALUES ('status_page', ?)`).run(statusPage);
    db.close();
    return dir;
  }

  test('the single page of before becomes the page "status" with 90 days', () => {
    const monitors = [{ monitorId: 'm1', publicName: 'Website', group: 'Dienste' }];
    const db = openDatabase(versionTwoDatabase(JSON.stringify({ enabled: true, title: 'Mein Status', description: 'Hallo', monitors })));
    try {
      const rows = db.prepare('SELECT * FROM status_pages').all() as Record<string, unknown>[];
      assert.equal(rows.length, 1);
      const row = rows[0] as Record<string, unknown>;
      assert.equal(row.slug, 'status');
      assert.equal(row.enabled, 1);
      assert.equal(row.title, 'Mein Status');
      assert.equal(row.description, 'Hallo');
      assert.equal(row.period, '90d');
      assert.deepEqual(JSON.parse(row.monitors as string), monitors);
      assert.ok((row.created_at as number) > 1_700_000_000_000);
      // An older version started on this database still finds its page.
      assert.ok(db.prepare("SELECT value FROM settings WHERE key = 'status_page'").get());
    } finally {
      db.close();
    }
  });

  test('a disabled page stays disabled, and without one there is none', () => {
    const disabled = openDatabase(versionTwoDatabase('{"enabled":false,"title":"","description":"","monitors":[]}'));
    try {
      const row = disabled.prepare('SELECT enabled, title FROM status_pages').get() as { enabled: number; title: string };
      assert.deepEqual({ ...row }, { enabled: 0, title: 'Status' });
    } finally {
      disabled.close();
    }
    const none = openDatabase(versionTwoDatabase(null));
    try {
      assert.equal((none.prepare('SELECT COUNT(*) AS n FROM status_pages').get() as { n: number }).n, 0);
    } finally {
      none.close();
    }
  });
});
describe('monitor group', () => {
  let server: TestServer;
  let admin: Client;

  before(async () => {
    server = await freshServer();
    admin = await setupAdmin(server);
  });

  test('comes back trimmed in detail and list, and is empty when left out', async () => {
    const grouped = await create(admin, { name: 'A', group: '  Webseiten  ' });
    assert.equal(grouped.group, 'Webseiten');
    const plain = await create(admin, { name: 'B' });
    assert.equal(plain.group, '');
    const list = await admin.json<MonitorSummary[]>('GET', '/api/monitors');
    assert.equal(list.body.find((monitor) => monitor.id === grouped.id)?.group, 'Webseiten');
    assert.equal((await admin.json<MonitorDetail>('GET', `/api/monitors/${grouped.id}`)).body.group, 'Webseiten');
  });

  test('refuses what cannot be a name, with a German message at the field', async () => {
    const cases: [unknown, RegExp][] = [
      ['x'.repeat(61), /Höchstens 60 Zeichen/],
      ['Home\nLab', /Steuerzeichen/],
      ['Home\tLab', /Steuerzeichen/],
      ['Home\u0000Lab', /Steuerzeichen/],
      ['Home\u007FLab', /Steuerzeichen/],
      ['Home\u0085Lab', /Steuerzeichen/],
      // Format characters: nothing to see, or text that reads as something else.
      ['\u200B', /Steuerzeichen/],
      ['Home\u200BLab', /Steuerzeichen/],
      ['\u202EetaZ', /Steuerzeichen/],
      ['\u2066Zeta\u2069', /Steuerzeichen/],
      ['Home\u00ADLab', /Steuerzeichen/],
      // Joiners only count inside an emoji, and fillers draw nothing wherever they are.
      ['\u200D', /Steuerzeichen/],
      ['Home\u200DLab', /Steuerzeichen/],
      ['Zeta\uFE0F', /Steuerzeichen/],
      ['\u3164', /Steuerzeichen/],
      // Names made of nothing visible, past what trimming removes.
      ['\u2800', /Steuerzeichen/],
      ['\u2800 \u2800', /Steuerzeichen/],
      ['\u0301', /Steuerzeichen/],
      ['Home Lab', /Steuerzeichen/],
      [5, /Text/],
      [null, /Text/],
    ];
    for (const [group, message] of cases) {
      const { status, body }: { status: number; body: { fields: Record<string, string> } } = await admin.json('POST', '/api/monitors', { ...monitorInput(TCP), group });
      assert.equal(status, 400, JSON.stringify(group));
      assert.match(body.fields.group as string, message);
    }
  });

  test('emoji stay allowed, with the joiners and selectors they are made of', async () => {
    for (const group of ['🏠', '🏠 HomeLab', '👩\u200D💻 Dev', '❤\uFE0F Webseiten', '1\uFE0F\u20E3 Erste', 'Müller & Söhne · 2. OG']) {
      assert.equal((await create(admin, { group })).group, group);
    }
  });

  test('accepts exactly 60 characters, and whitespace at the edges does not count', async () => {
    const name = 'y'.repeat(60);
    assert.equal((await create(admin, { group: `\t ${name} \n` })).group, name);
    await rename(admin, name, '');
  });

  test('takes the spelling of an existing group that differs only in case', async () => {
    assert.equal((await create(admin, { group: 'HomeLab' })).group, 'HomeLab');
    assert.equal((await create(admin, { group: 'homelab' })).group, 'HomeLab');
    assert.equal((await create(admin, { group: 'HOMELAB' })).group, 'HomeLab');
    assert.equal((await create(admin, { group: 'Büro' })).group, 'Büro');
    assert.equal((await create(admin, { group: 'BÜRO' })).group, 'Büro', 'case of an umlaut');
    assert.equal((await create(admin, { group: 'Büro' })).group, 'Büro', 'decomposed umlaut');
    assert.equal((await create(admin, { group: 'Buro' })).group, 'Buro', 'without the umlaut it is another name');
    assert.equal((await create(admin, { group: 'Home Lab' })).group, 'Home Lab', 'only case joins');
  });

  test('on edit: joins an existing group, can leave it, stays when left out, and a sole member can fix the case', async () => {
    const other = await create(admin, { group: 'Kamera' });
    const monitor = await create(admin, { name: 'Bearbeitet', group: 'Solo' });
    const put = async (group: string | undefined) => {
      const { status, body } = await admin.json<MonitorDetail>('PUT', `/api/monitors/${monitor.id}`, monitorInput(TCP, { name: 'Bearbeitet', ...(group === undefined ? {} : { group }) }));
      assert.equal(status, 200);
      return body.group;
    };
    assert.equal(await put(undefined), 'Solo', 'an older client does not wipe it');
    assert.equal(await put('SOLO'), 'SOLO', 'no other monitor holds the old spelling');
    assert.equal(await put('kamera'), 'Kamera');
    assert.equal(await put(''), '');
    assert.equal((await admin.json<MonitorDetail>('GET', `/api/monitors/${other.id}`)).body.group, 'Kamera');
  });

  test('editing only the group leaves the status alone', async () => {
    const monitor = await create(admin, { name: 'Status', group: 'Eins' });
    await waitFor(() => server.runtime.monitors.get(monitor.id)?.status === 'up', 3000, 'first check');
    const { body } = await admin.json<MonitorDetail>('PUT', `/api/monitors/${monitor.id}`, monitorInput(TCP, { name: 'Status', group: 'Zwei' }));
    assert.equal(body.status, 'up');
    assert.equal(body.group, 'Zwei');
  });
});

describe('POST /api/monitors/groups/rename', () => {
  /** Reads SSE frames until `stop` says enough. */
  async function readMonitorEvents(response: Response, stop: (events: MonitorSummary[]) => boolean): Promise<MonitorSummary[]> {
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    const events: MonitorSummary[] = [];
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return events;
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (/^event: monitor$/m.test(frame)) events.push(JSON.parse(/^data: (.*)$/m.exec(frame)?.[1] as string) as MonitorSummary);
      }
      if (stop(events)) {
        await reader.cancel();
        return events;
      }
    }
  }

  async function groupOf(admin: Client, id: string): Promise<string> {
    return (await admin.json<MonitorDetail>('GET', `/api/monitors/${id}`)).body.group;
  }

  test('renames every member, reports them, and publishes an event for each', async () => {
    const server = await freshServer({ startScheduler: false });
    const admin = await setupAdmin(server);
    const a = await create(admin, { name: 'A', group: 'Alt' });
    const b = await create(admin, { name: 'B', group: 'Alt' });
    const other = await create(admin, { name: 'C', group: 'Andere' });
    const none = await create(admin, { name: 'D' });

    const reading = readMonitorEvents(await admin.request('GET', '/api/events'), (events) => events.length >= 2);
    const { status, body } = await rename(admin, 'Alt', ' Neu ');
    assert.equal(status, 200);
    assert.equal(body.group, 'Neu');
    assert.deepEqual(body.monitors.map((monitor) => monitor.id).sort(), [a.id, b.id].sort());
    assert.ok(body.monitors.every((monitor) => monitor.group === 'Neu'));

    const events = await reading;
    assert.deepEqual(events.map((event) => event.id).sort(), [a.id, b.id].sort(), 'only the changed ones');
    assert.ok(events.every((event) => event.group === 'Neu'));

    assert.equal(await groupOf(admin, a.id), 'Neu');
    assert.equal(await groupOf(admin, other.id), 'Andere');
    assert.equal(await groupOf(admin, none.id), '');
  });

  test('renaming onto an existing group merges them, in its spelling', async () => {
    const server = await freshServer({ startScheduler: false });
    const admin = await setupAdmin(server);
    const a = await create(admin, { group: 'Links' });
    const b = await create(admin, { group: 'Rechts' });
    const reading = readMonitorEvents(await admin.request('GET', '/api/events'), (events) => events.length >= 1);
    const { body } = await rename(admin, 'Links', 'rechts');
    assert.equal(body.group, 'Rechts');
    assert.deepEqual(body.monitors.map((monitor) => monitor.id), [a.id], 'the group it joined did not change');
    assert.deepEqual((await reading).map((event) => [event.id, event.group]), [[a.id, 'Rechts']]);
    assert.equal(await groupOf(admin, b.id), 'Rechts');
  });

  test('can fix the case of a group, which joining would otherwise refuse', async () => {
    const server = await freshServer({ startScheduler: false });
    const admin = await setupAdmin(server);
    const a = await create(admin, { group: 'homelab' });
    const b = await create(admin, { group: 'homelab' });
    const { body } = await rename(admin, 'homelab', 'HomeLab');
    assert.equal(body.group, 'HomeLab');
    assert.equal(body.monitors.length, 2);
    assert.equal(await groupOf(admin, a.id), 'HomeLab');
    assert.equal(await groupOf(admin, b.id), 'HomeLab');
  });

  test('to "" moves them to no group, and the same name changes nothing', async () => {
    const server = await freshServer({ startScheduler: false });
    const admin = await setupAdmin(server);
    const a = await create(admin, { group: 'Weg' });
    const same = await rename(admin, 'Weg', 'Weg');
    assert.equal(same.status, 200);
    assert.deepEqual(same.body.monitors, []);

    const { status, body } = await rename(admin, 'Weg', '  ');
    assert.equal(status, 200);
    assert.equal(body.group, '');
    assert.equal(await groupOf(admin, a.id), '');
    assert.equal((await rename(admin, 'Weg', 'Wieder')).status, 404, 'the group ended with its last monitor');
  });

  test('refuses "" as the source, an unknown group, and a bad new name', async () => {
    const server = await freshServer({ startScheduler: false });
    const admin = await setupAdmin(server);
    const ungrouped = await create(admin, {});
    await create(admin, { group: 'Da' });

    for (const from of ['', '   ']) {
      const refused = await rename(admin, from, 'Neu');
      assert.equal(refused.status, 400);
      assert.ok(refused.body.fields.from);
    }
    assert.equal(await groupOf(admin, ungrouped.id), '', 'monitors without a group stay');

    const unknown = await rename(admin, 'Gibt es nicht', 'Neu');
    assert.equal(unknown.status, 404);
    assert.match(unknown.body.error, /Gruppe/);
    assert.equal((await rename(admin, 'da', 'Neu')).status, 404, 'the source compares exactly');

    const long = await rename(admin, 'Da', 'x'.repeat(61));
    assert.equal(long.status, 400);
    assert.match(long.body.fields.to as string, /60/);
    const invisible = await rename(admin, 'Da', '\u200B');
    assert.equal(invisible.status, 400);
    assert.match(invisible.body.fields.to as string, /Steuerzeichen/);
    assert.equal((await rename(admin, 'Da', '\u202EetaZ')).status, 400);
    const control = await rename(admin, 'Da', 'a\nb');
    assert.equal(control.status, 400);
    assert.ok(control.body.fields.to);
    assert.equal((await admin.json('POST', '/api/monitors/groups/rename', { from: 'Da' })).status, 400);
  });

  test('a name that means something to JavaScript or SQL is just a name', async () => {
    const server = await freshServer({ startScheduler: false });
    const admin = await setupAdmin(server);
    const a = await create(admin, { group: '__proto__' });
    assert.equal(a.group, '__proto__');
    assert.equal((await rename(admin, '__proto__', `x' OR 1=1 --`)).body.group, `x' OR 1=1 --`);
    assert.equal(await groupOf(admin, a.id), `x' OR 1=1 --`);
  });

  test('changes nothing but the group: no restart, no state change', async () => {
    const server = await freshServer({ startScheduler: false });
    const admin = await setupAdmin(server);
    const a = await create(admin, { group: 'Alt', retries: 3 });
    const { monitors } = server.runtime;
    const at = Date.now();
    monitors.applyResult(a.id, { status: 'down', latencyMs: null, message: 'kaputt', certExpiresAt: null, at });
    const before = monitors.get(a.id);
    assert.equal(before?.consecutive_failures, 1);

    await rename(admin, 'Alt', 'Neu');
    assert.deepEqual({ ...monitors.get(a.id) }, { ...before, group_name: 'Neu' });
  });

  test('needs a session', async () => {
    const server = await freshServer({ startScheduler: false });
    const admin = await setupAdmin(server);
    const a = await create(admin, { group: 'Alt' });
    const { status } = await new Client(server.url).json('POST', '/api/monitors/groups/rename', { from: 'Alt', to: 'Neu' });
    assert.equal(status, 401);
    assert.equal(await groupOf(admin, a.id), 'Alt');
  });

  test('follows the CSRF rules', async () => {
    const server = await freshServer({ config: { publicUrl: 'https://status.example.org' }, startScheduler: false });
    const admin = await setupAdmin(server);
    const a = await create(admin, { group: 'Alt' });
    const send = (headers: Record<string, string>) =>
      fetch(`${server.url}/api/monitors/groups/rename`, {
        method: 'POST',
        headers: { Cookie: admin.cookieHeader() as string, 'X-CSRF-Token': admin.csrf as string, ...headers },
        body: JSON.stringify({ from: 'Alt', to: 'Neu' }),
      });

    assert.equal((await send({ 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await send({ 'Content-Type': 'application/json', Origin: 'https://boese.example' })).status, 403);
    assert.equal(await groupOf(admin, a.id), 'Alt');
    assert.equal((await send({ 'Content-Type': 'application/json', Origin: 'https://status.example.org' })).status, 200);
    assert.equal(await groupOf(admin, a.id), 'Neu');
  });

  test('is not taken for a monitor id', async () => {
    const server = await freshServer({ startScheduler: false });
    const admin = await setupAdmin(server);
    assert.equal((await admin.json('GET', '/api/monitors/groups')).status, 404);
    assert.equal((await admin.json('POST', '/api/monitors/groups/pause')).status, 404);
  });
});
