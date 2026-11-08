import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { CertificateConfig, CheckResult, HttpConfig, MonitorConfig, PushConfig, TcpConfig } from '../shared/api.ts';
import type { Checker } from './checks/common.ts';
import { DAY_MS, dayKey } from './format.ts';
import type { MonitorRow } from './monitors.ts';
import { pruneOldData } from './retention.ts';
import { createRuntime, type RuntimeOverrides } from './runtime.ts';
import { pushDeadline } from './scheduler.ts';
import type { CheckOutcome } from './state.ts';
import { atEnd, monitorInput, sleep, testConfig, waitFor } from './test-helpers.ts';

const TCP: TcpConfig = { type: 'tcp', host: '127.0.0.1', port: 1 };
const UP: CheckResult = { status: 'up', latencyMs: 7, message: 'ok', certExpiresAt: null };
const DOWN: CheckResult = { status: 'down', latencyMs: null, message: 'Statuscode 503', certExpiresAt: null };

function runtimeWith(check: Checker<MonitorConfig>, overrides: RuntimeOverrides = {}, dataDir?: string) {
  const runtime = createRuntime(testConfig(dataDir ? { dataDir } : {}), {
    ...overrides,
    scheduler: { check, startJitterMs: () => 0, shutdownGraceMs: 200, ...overrides.scheduler },
    notifier: { backoffMs: [], ...overrides.notifier },
  });
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await runtime.stop();
  };
  atEnd(stop);
  return { ...runtime, stop };
}

/** A checker that hangs until the test releases it. */
function gatedChecker() {
  const pending: { resolve: (result: CheckResult) => void; signal?: AbortSignal; config: MonitorConfig }[] = [];
  const check: Checker<MonitorConfig> = (config, _timeout, signal) =>
    new Promise((resolve) => {
      const entry = { resolve, signal, config };
      pending.push(entry);
      signal?.addEventListener('abort', () => resolve({ ...DOWN, message: 'abgebrochen' }));
    });
  return { check, pending };
}

describe('check loop', () => {
  test('runs immediately for a new monitor, then repeats at the interval', async () => {
    let calls = 0;
    const rt = runtimeWith(async () => {
      calls += 1;
      return UP;
    });
    rt.start();
    const row = rt.monitors.create(monitorInput(TCP, { intervalSeconds: 0.05 as number }), Date.now());
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => calls >= 3, 3000, 'three checks');
    assert.equal(rt.monitors.get(row.id)?.status, 'up');
  });

  test('uses the retry interval inside the budget, then opens and closes an incident', async () => {
    const results = [DOWN, DOWN, UP];
    const times: number[] = [];
    const rt = runtimeWith(async () => {
      times.push(Date.now());
      return results.shift() ?? UP;
    });
    rt.start();
    const row = rt.monitors.create(
      monitorInput(TCP, { retries: 1, intervalSeconds: 60, retryIntervalSeconds: 0.05 as number }),
      Date.now(),
    );
    rt.scheduler.monitorChanged(row.id);

    await waitFor(() => rt.monitors.get(row.id)?.status === 'down', 3000, 'status down');
    assert.equal(rt.monitors.incidents(row.id, 10)[0]?.resolvedAt, null);
    assert.equal(rt.monitors.incidents(row.id, 10)[0]?.cause, 'Statuscode 503');
    assert.ok((times[1] as number) - (times[0] as number) < 1000, 'retried quickly');
    assert.equal(times.length, 2, 'after going down the next check waits for the full interval');

    await rt.scheduler.checkNow(row.id);
    const after = rt.monitors.get(row.id);
    assert.equal(after?.status, 'up');
    assert.ok(rt.monitors.incidents(row.id, 10)[0]?.resolvedAt);
  });

  test('pending attempts do not count towards uptime', async () => {
    const results = [DOWN, UP, UP];
    const rt = runtimeWith(async () => results.shift() ?? UP);
    rt.start();
    const row = rt.monitors.create(monitorInput(TCP, { retries: 3, intervalSeconds: 60, retryIntervalSeconds: 60 }), Date.now());
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => rt.monitors.get(row.id)?.consecutive_failures === 1, 3000, 'first failure');
    await rt.scheduler.checkNow(row.id);
    await rt.scheduler.checkNow(row.id);

    const summary = rt.monitors.summary(rt.monitors.get(row.id)!, Date.now());
    assert.equal(summary.uptime24h, 100);
    assert.deepEqual(summary.beats.map((beat) => beat.status), ['pending', 'up', 'up']);
    assert.ok(summary.beats[0]?.message, 'a failed attempt keeps its reason');
    const stats = rt.db.prepare('SELECT up_checks, down_checks, latency_sum, latency_count FROM daily_stats').get();
    assert.deepEqual({ ...stats }, { up_checks: 2, down_checks: 0, latency_sum: 14, latency_count: 2 });
  });

  test('never runs two checks of one monitor at the same time', async () => {
    let active = 0;
    let peak = 0;
    let calls = 0;
    const rt = runtimeWith(async () => {
      active += 1;
      calls += 1;
      peak = Math.max(peak, active);
      await sleep(30);
      active -= 1;
      return UP;
    });
    rt.start();
    const row = rt.monitors.create(monitorInput(TCP, { intervalSeconds: 0.001 as number }), Date.now());
    rt.scheduler.monitorChanged(row.id);
    await Promise.all([rt.scheduler.checkNow(row.id), rt.scheduler.checkNow(row.id), rt.scheduler.checkNow(row.id)]);
    await waitFor(() => calls >= 3, 3000, 'more checks');
    assert.equal(peak, 1);
  });

  test('runs at most 20 checks at once', async () => {
    let active = 0;
    let peak = 0;
    let finished = 0;
    const rt = runtimeWith(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await sleep(40);
      active -= 1;
      finished += 1;
      return UP;
    });
    rt.start();
    for (let index = 0; index < 45; index++) {
      const row = rt.monitors.create(monitorInput(TCP, { name: `m${index}`, intervalSeconds: 60 }), Date.now());
      rt.scheduler.monitorChanged(row.id);
    }
    await waitFor(() => finished >= 45, 5000, 'all checks');
    assert.equal(peak, 20);
  });

  test('an exception in one monitor neither stops that monitor nor the others', async () => {
    let badCalls = 0;
    let goodCalls = 0;
    const rt = runtimeWith(async (config) => {
      if (config.type === 'tcp' && config.port === 666) {
        badCalls += 1;
        throw new Error('kaputt');
      }
      goodCalls += 1;
      return UP;
    });
    rt.start();
    const bad = rt.monitors.create(monitorInput({ ...TCP, port: 666 }, { intervalSeconds: 0.02 as number }), Date.now());
    const good = rt.monitors.create(monitorInput(TCP, { intervalSeconds: 0.02 as number }), Date.now());
    rt.scheduler.monitorChanged(bad.id);
    rt.scheduler.monitorChanged(good.id);
    await waitFor(() => badCalls >= 3 && goodCalls >= 3, 3000, 'both monitors keep running');
    assert.equal(rt.scheduler.running, true);
    assert.equal(rt.monitors.get(bad.id)?.status, 'pending', 'an internal error is not an outage');
  });

  test('start() gives every monitor its own random offset', () => {
    // The default offset is random but never longer than the interval or 30 s.
    const rt = runtimeWith(async () => UP, { scheduler: { startJitterMs: undefined } });
    rt.monitors.create(monitorInput(TCP, { intervalSeconds: 3600 }), Date.now());
    rt.start();
    assert.equal(rt.scheduler.running, true);
  });
});

describe('settings take effect immediately', () => {
  test('a monitor deleted during its check discards the result and stops', async () => {
    const gate = gatedChecker();
    const rt = runtimeWith(gate.check);
    rt.start();
    const row = rt.monitors.create(monitorInput(TCP), Date.now());
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => gate.pending.length === 1, 3000, 'check start');

    rt.scheduler.monitorStopped(row.id);
    rt.monitors.delete(row.id);
    assert.equal(gate.pending[0]?.signal?.aborted, true, 'the running check was aborted');
    gate.pending[0]?.resolve(DOWN);
    await sleep(30);

    assert.equal(gate.pending.length, 1, 'no further check');
    const heartbeats = rt.db.prepare('SELECT COUNT(*) AS count FROM heartbeats').get() as { count: number };
    assert.equal(heartbeats.count, 0);
  });

  test('a paused monitor discards the running check and raises no alert', async () => {
    const gate = gatedChecker();
    const rt = runtimeWith(gate.check);
    rt.start();
    const row = rt.monitors.create(monitorInput(TCP), Date.now());
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => gate.pending.length === 1, 3000, 'check start');

    rt.scheduler.monitorStopped(row.id);
    rt.monitors.pause(row.id, Date.now());
    gate.pending[0]?.resolve(DOWN);
    await sleep(30);

    assert.equal(rt.monitors.get(row.id)?.status, 'paused');
    assert.equal(rt.monitors.incidents(row.id, 10).length, 0);
    assert.equal(gate.pending.length, 1);
  });

  test('pausing a down monitor closes the incident; resuming checks again from pending', async () => {
    const results = [DOWN, UP];
    const rt = runtimeWith(async () => results.shift() ?? UP);
    rt.start();
    const row = rt.monitors.create(monitorInput(TCP), Date.now());
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => rt.monitors.get(row.id)?.status === 'down', 3000, 'status down');

    rt.scheduler.monitorStopped(row.id);
    rt.monitors.pause(row.id, Date.now());
    assert.ok(rt.monitors.incidents(row.id, 1)[0]?.resolvedAt);

    assert.equal(rt.monitors.resume(row.id, Date.now())?.status, 'pending');
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => rt.monitors.get(row.id)?.status === 'up', 3000, 'status up after resume');
  });

  test('editing during a check abandons it and re-checks with the new config at once', async () => {
    const gate = gatedChecker();
    const rt = runtimeWith(gate.check);
    rt.start();
    const row = rt.monitors.create(monitorInput(TCP), Date.now());
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => gate.pending.length === 1, 3000, 'first check');

    rt.monitors.update(row.id, monitorInput({ ...TCP, port: 2 }), Date.now());
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => gate.pending.length === 2, 3000, 'second check');

    assert.equal(gate.pending[0]?.signal?.aborted, true);
    assert.equal((gate.pending[1]?.config as TcpConfig).port, 2);
    assert.equal(rt.monitors.get(row.id)?.last_check_at, null, 'the abandoned result was not recorded');

    gate.pending[1]?.resolve(UP);
    await waitFor(() => rt.monitors.get(row.id)?.status === 'up', 3000, 'status up');
  });

  test('a queued check that gets deleted never takes a slot', async () => {
    const gate = gatedChecker();
    const rt = runtimeWith(gate.check);
    rt.start();
    const ids: string[] = [];
    for (let index = 0; index < 21; index++) {
      const row = rt.monitors.create(monitorInput(TCP, { name: `m${index}` }), Date.now());
      ids.push(row.id);
      rt.scheduler.monitorChanged(row.id);
    }
    await waitFor(() => gate.pending.length === 20, 3000, 'all slots taken');
    const queued = ids[20] as string;
    rt.scheduler.monitorStopped(queued);
    rt.monitors.delete(queued);
    for (const entry of gate.pending) entry.resolve(UP);
    await sleep(30);
    assert.equal(gate.pending.length, 20);
  });

  test('stop() ends the loop and abandons checks that overrun the grace period', async () => {
    const gate = gatedChecker();
    const rt = runtimeWith(gate.check);
    rt.start();
    const row = rt.monitors.create(monitorInput(TCP), Date.now());
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => gate.pending.length === 1, 3000, 'check start');

    const started = Date.now();
    await rt.scheduler.stop();
    assert.ok(Date.now() - started < 2000);
    assert.equal(rt.scheduler.running, false);
    assert.equal(gate.pending[0]?.signal?.aborted, true);
  });

  test('stop() lets a check that finishes in time record its result', async () => {
    const gate = gatedChecker();
    const rt = runtimeWith(gate.check);
    rt.start();
    const row = rt.monitors.create(monitorInput(TCP), Date.now());
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => gate.pending.length === 1, 3000, 'check start');
    const stopping = rt.scheduler.stop();
    gate.pending[0]?.resolve(UP);
    await stopping;
    assert.equal(rt.monitors.get(row.id)?.status, 'up');
  });
});

describe('push monitors', () => {
  const PUSH = { type: 'push', graceSeconds: 0 } as const;
  const neverCalled: Checker<MonitorConfig> = () => {
    throw new Error('push monitors must not be checked');
  };

  test('pushDeadline counts from the later of signal and server start', () => {
    const row = { status: 'up', status_since: 0, last_signal_at: 1_000_000, interval_seconds: 60 } as const;
    assert.equal(pushDeadline(row, 30, 0, null), 1_000_000 + 90_000);
    assert.equal(pushDeadline(row, 30, 5_000_000, null), 5_000_000 + 90_000);
    assert.equal(pushDeadline({ ...row, last_signal_at: null }, 30, 5_000_000, null), 5_000_000 + 90_000);
    assert.equal(pushDeadline({ ...row, status: 'pending', status_since: 7_000_000 }, 30, 5_000_000, null), 7_000_000 + 90_000);
    assert.equal(pushDeadline(row, 30, 5_000_000, 6_000_000), 6_000_000 + 90_000);
  });

  test('goes down when no signal arrives within interval + grace', async () => {
    const rt = runtimeWith(neverCalled);
    rt.start();
    const row = rt.monitors.create(monitorInput({ ...PUSH, graceSeconds: 0.1 as number }, { intervalSeconds: 0.1 as number }), Date.now());
    rt.scheduler.monitorChanged(row.id);
    assert.equal(rt.monitors.get(row.id)?.status, 'pending');
    await sleep(120);
    assert.equal(rt.monitors.get(row.id)?.status, 'pending', 'still within interval + grace');
    await waitFor(() => rt.monitors.get(row.id)?.status === 'down', 2000, 'status down');
    assert.match(rt.monitors.get(row.id)?.last_message ?? '', /Kein Signal/);
    assert.equal(rt.monitors.incidents(row.id, 5).length, 1);
  });

  test('a signal pushes the deadline back and recovers', async () => {
    const rt = runtimeWith(neverCalled);
    rt.start();
    const row = rt.monitors.create(monitorInput(PUSH, { intervalSeconds: 0.2 as number }), Date.now());
    rt.scheduler.monitorChanged(row.id);
    for (let index = 0; index < 4; index++) {
      await sleep(80);
      rt.scheduler.recordPush(row.id, { status: 'up', message: 'ok', latencyMs: 3 });
      assert.equal(rt.monitors.get(row.id)?.status, 'up');
    }
    await waitFor(() => rt.monitors.get(row.id)?.status === 'down', 2000, 'status down after signals stop');
    rt.scheduler.recordPush(row.id, { status: 'up', message: 'ok', latencyMs: null });
    assert.equal(rt.monitors.get(row.id)?.status, 'up');
    assert.ok(rt.monitors.incidents(row.id, 1)[0]?.resolvedAt);
  });

  test('status=down alarms at once and ignores the retry budget', () => {
    const rt = runtimeWith(neverCalled);
    rt.start();
    const row = rt.monitors.create(monitorInput(PUSH, { retries: 5 }), Date.now());
    rt.scheduler.monitorChanged(row.id);
    rt.scheduler.recordPush(row.id, { status: 'down', message: 'Backup fehlgeschlagen', latencyMs: null });
    assert.equal(rt.monitors.get(row.id)?.status, 'down');
    assert.equal(rt.monitors.incidents(row.id, 1)[0]?.cause, 'Backup fehlgeschlagen');
  });

  test('after a restart the grace period counts from the start time, not the old signal', async () => {
    const first = runtimeWith(neverCalled);
    const row = first.monitors.create(monitorInput(PUSH, { intervalSeconds: 0.3 as number }), Date.now() - DAY_MS);
    first.scheduler.start();
    first.scheduler.monitorChanged(row.id);
    first.scheduler.recordPush(row.id, { status: 'up', message: 'ok', latencyMs: null });
    // The last signal lies a whole day back: long past interval + grace.
    first.db.prepare('UPDATE monitors SET last_signal_at = ?').run(Date.now() - DAY_MS);
    const dataDir = first.config.dataDir;
    await first.stop();

    const second = runtimeWith(neverCalled, {}, dataDir);
    second.start();
    await sleep(100);
    assert.equal(second.monitors.get(row.id)?.status, 'up', 'no false alarm straight after the restart');
    assert.equal(second.monitors.incidents(row.id, 5).length, 0);

    await waitFor(() => second.monitors.get(row.id)?.status === 'down', 2000, 'the grace period does run out eventually');
  });

  test('a monitor already down stays down over a restart without a new incident', async () => {
    const first = runtimeWith(neverCalled);
    const row = first.monitors.create(monitorInput(PUSH, { intervalSeconds: 60 }), Date.now());
    first.scheduler.start();
    first.scheduler.monitorChanged(row.id);
    first.scheduler.recordPush(row.id, { status: 'down', message: 'kaputt', latencyMs: null });
    const dataDir = first.config.dataDir;
    await first.stop();

    const second = runtimeWith(neverCalled, {}, dataDir);
    second.start();
    await sleep(30);
    assert.equal(second.monitors.get(row.id)?.status, 'down');
    assert.equal(second.monitors.incidents(row.id, 5).length, 1);
    assert.equal(second.monitors.incidents(row.id, 5)[0]?.resolvedAt, null);
  });
});

describe('changing the type of a monitor', () => {
  const HOUR_MS = 60 * 60 * 1000;
  const PUSH: PushConfig = { type: 'push', graceSeconds: 60 };

  /** A clock the test can move, plus a record of every alert the scheduler sends. */
  function clockedRuntime(check: Checker<MonitorConfig>) {
    const clock = { now: Date.now() };
    const rt = runtimeWith(check, { now: () => clock.now });
    const sent: string[] = [];
    rt.notifier.dispatch = (_channels, message) => {
      sent.push(message.text);
    };
    return { rt, clock, sent };
  }

  const incidents = (rt: ReturnType<typeof runtimeWith>, id: string) =>
    rt.db.prepare('SELECT started_at, resolved_at FROM incidents WHERE monitor_id = ?').all(id) as { started_at: number; resolved_at: number | null }[];

  test('an active monitor turned into push long after start waits for its first signal', async () => {
    const { rt, clock, sent } = clockedRuntime(async () => UP);
    rt.start();
    const row = rt.monitors.create(monitorInput(TCP), clock.now);
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => rt.monitors.get(row.id)?.status === 'up', 3000, 'status up');

    clock.now += HOUR_MS;
    const edited = rt.monitors.update(row.id, monitorInput(PUSH), clock.now);
    rt.scheduler.monitorChanged(row.id);

    assert.equal(edited?.status, 'pending');
    assert.equal(edited?.status_since, clock.now);
    assert.equal(edited?.last_signal_at, null);
    assert.equal(edited?.last_check_at, null, 'nothing known about the old check still applies');
    assert.ok(edited?.push_token);

    await sleep(50);
    assert.equal(rt.monitors.get(row.id)?.status, 'pending', 'no false alarm');
    assert.deepEqual(sent, []);
    assert.deepEqual(incidents(rt, row.id), []);
    assert.equal(
      pushDeadline(rt.monitors.get(row.id) as MonitorRow, PUSH.graceSeconds, 0, null),
      clock.now + (60 + PUSH.graceSeconds) * 1000,
      'the full interval plus grace, counted from the edit',
    );
  });

  test('a monitor that is down loses its incident silently, without an all-clear', async () => {
    const { rt, clock, sent } = clockedRuntime(async () => DOWN);
    rt.start();
    const row = rt.monitors.create(monitorInput(TCP), clock.now);
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => rt.monitors.get(row.id)?.status === 'down', 3000, 'status down');
    assert.equal(sent.length, 1);

    clock.now += HOUR_MS;
    rt.monitors.update(row.id, monitorInput(PUSH), clock.now);
    rt.scheduler.monitorChanged(row.id);
    await sleep(50);

    assert.equal(rt.monitors.get(row.id)?.status, 'pending');
    assert.equal(sent.length, 1, 'neither a recovery message nor a new alarm');
    assert.deepEqual(incidents(rt, row.id).map((incident) => incident.resolved_at), [clock.now]);
  });

  test('a paused monitor stays paused', () => {
    const { rt, clock } = clockedRuntime(async () => UP);
    const row = rt.monitors.create(monitorInput(TCP), clock.now);
    const pausedAt = clock.now;
    rt.monitors.pause(row.id, pausedAt);
    clock.now += HOUR_MS;
    const edited = rt.monitors.update(row.id, monitorInput(PUSH), clock.now);
    assert.equal(edited?.status, 'paused');
    assert.equal(edited?.status_since, pausedAt);
  });

  test('an edit that keeps the type leaves the status alone', async () => {
    const { rt, clock } = clockedRuntime(async () => UP);
    const row = rt.monitors.create(monitorInput(TCP), clock.now);
    rt.monitors.applyResult(row.id, { ...UP, at: clock.now });
    const since = rt.monitors.get(row.id)?.status_since;
    clock.now += HOUR_MS;
    const edited = rt.monitors.update(row.id, monitorInput({ ...TCP, port: 2 }), clock.now);
    assert.equal(edited?.status, 'up');
    assert.equal(edited?.status_since, since);
    assert.notEqual(edited?.last_check_at, null);
  });

  test('a push monitor still goes down once the new deadline has really passed', async () => {
    const rt = runtimeWith(async () => UP);
    const sent: string[] = [];
    rt.notifier.dispatch = (_channels, message) => {
      sent.push(message.text);
    };
    rt.start();
    const row = rt.monitors.create(monitorInput(TCP), Date.now());
    rt.scheduler.monitorChanged(row.id);
    await waitFor(() => rt.monitors.get(row.id)?.status === 'up', 3000, 'status up');

    rt.monitors.update(row.id, monitorInput({ ...PUSH, graceSeconds: 0 }, { intervalSeconds: 0.1 as number }), Date.now());
    rt.scheduler.monitorChanged(row.id);
    assert.equal(rt.monitors.get(row.id)?.status, 'pending');
    await waitFor(() => rt.monitors.get(row.id)?.status === 'down', 3000, 'status down');
    assert.equal(sent.length, 1);
  });
});

describe('certificate state across edits', () => {
  const HTTP: HttpConfig = {
    type: 'http',
    url: 'https://example.test/',
    method: 'GET',
    acceptedStatus: '200-299',
    followRedirects: true,
    ignoreTlsErrors: false,
    certWarnDays: 14,
  };

  /** A monitor in warn state: its certificate has 9 days left and the alarm has gone out. */
  function warnMonitor(config: HttpConfig | CertificateConfig = HTTP) {
    const rt = runtimeWith(async () => UP);
    const now = Date.now();
    const expires = now + 9 * DAY_MS + 1000;
    const row = rt.monitors.create(monitorInput(config), now);
    const warnResult: CheckOutcome = { status: 'warn', latencyMs: 5, message: 'läuft ab', certExpiresAt: expires, at: now };
    rt.monitors.applyResult(row.id, { ...warnResult, status: 'up' });
    const first = rt.monitors.applyResult(row.id, warnResult);
    assert.equal(first?.alerts.length, 1);
    return { rt, id: row.id, now, expires, warnResult };
  }

  test('editing the keyword or other settings does not send the expiry alarm again', () => {
    const { rt, id, now, expires, warnResult } = warnMonitor();
    const edits: HttpConfig[] = [
      { ...HTTP, keyword: 'hallo' },
      { ...HTTP, keyword: 'welt', acceptedStatus: '200' },
      { ...HTTP, followRedirects: false },
      { ...HTTP, url: 'https://example.test/anderer/pfad?x=1' },
      { ...HTTP, url: 'https://EXAMPLE.test:443/' },
    ];
    for (const config of edits) {
      const edited = rt.monitors.update(id, monitorInput(config), now);
      assert.equal(edited?.cert_expires_at, expires, config.url);
      assert.equal(edited?.last_cert_alert_days, 14, config.url);
      const next = rt.monitors.applyResult(id, warnResult);
      assert.deepEqual(next?.alerts, [], JSON.stringify(config));
    }
  });

  test('another host or port means another certificate, so its state starts over', () => {
    for (const url of ['https://other.test/', 'https://example.test:8443/', 'http://example.test/']) {
      const { rt, id, now } = warnMonitor();
      const edited = rt.monitors.update(id, monitorInput({ ...HTTP, url }), now);
      assert.equal(edited?.cert_expires_at, null, url);
      assert.equal(edited?.last_cert_alert_days, null, url);
    }
    const certificate: CertificateConfig = { type: 'certificate', host: 'example.test', port: 443, warnDays: 14 };
    const { rt, id, now, expires } = warnMonitor(certificate);
    assert.equal(rt.monitors.update(id, monitorInput({ ...certificate, warnDays: 30 }), now)?.cert_expires_at, expires);
    assert.equal(rt.monitors.update(id, monitorInput({ ...certificate, host: 'other.test' }), now)?.cert_expires_at, null);
  });

  test('a warning that ends through an edit is not reported as a renewal', () => {
    const edits: { config: MonitorConfig; result: Partial<CheckOutcome> }[] = [
      { config: { ...HTTP, certWarnDays: 0 }, result: {} },
      { config: { ...HTTP, url: 'http://example.test/' }, result: { certExpiresAt: null } },
      { config: { ...HTTP, url: 'https://other.test/' }, result: { certExpiresAt: Date.now() + 300 * DAY_MS } },
    ];
    for (const { config, result } of edits) {
      const { rt, id, now, expires } = warnMonitor();
      rt.monitors.update(id, monitorInput(config), now);
      const next = rt.monitors.applyResult(id, { status: 'up', latencyMs: 5, message: 'ok', certExpiresAt: expires, at: now, ...result });
      assert.equal(next?.row.status, 'up', JSON.stringify(config));
      assert.deepEqual(next?.alerts, [], JSON.stringify(config));
    }
  });

  test('a certificate that really was renewed is still reported', () => {
    const { rt, id, now, expires } = warnMonitor();
    rt.monitors.update(id, monitorInput({ ...HTTP, keyword: 'hallo' }), now);
    const next = rt.monitors.applyResult(id, { status: 'up', latencyMs: 5, message: 'ok', certExpiresAt: expires + 90 * DAY_MS, at: now });
    assert.deepEqual(next?.alerts, [{ kind: 'cert-renewed' }]);
  });
});

describe('retention', () => {
  test('deletes resolved incidents after 400 days, and never one that is still open', () => {
    const rt = runtimeWith(async () => UP);
    const now = Date.now();
    const row = rt.monitors.create(monitorInput(TCP), now);
    const insert = rt.db.prepare('INSERT INTO incidents (id, monitor_id, started_at, resolved_at, cause) VALUES (?, ?, ?, ?, ?)');
    insert.run('old', row.id, now - 500 * DAY_MS, now - 401 * DAY_MS, 'x');
    insert.run('recent', row.id, now - 500 * DAY_MS, now - 399 * DAY_MS, 'x');
    insert.run('open', row.id, now - 500 * DAY_MS, null, 'x');

    pruneOldData(rt.db, 30, now);

    const left = rt.db.prepare('SELECT id FROM incidents ORDER BY id').all() as { id: string }[];
    assert.deepEqual(left.map((item) => item.id), ['open', 'recent']);
  });

  test('deletes old heartbeats, old daily stats and expired sessions, keeps recent data', () => {
    const rt = runtimeWith(async () => UP);
    const now = Date.now();
    const row = rt.monitors.create(monitorInput(TCP), now);
    const insertBeat = rt.db.prepare("INSERT INTO heartbeats (monitor_id, at, status) VALUES (?, ?, 'up')");
    insertBeat.run(row.id, now - 31 * DAY_MS);
    insertBeat.run(row.id, now - 29 * DAY_MS);
    const insertDay = rt.db.prepare('INSERT INTO daily_stats (monitor_id, day, up_checks) VALUES (?, ?, 1)');
    insertDay.run(row.id, dayKey(now, -401));
    insertDay.run(row.id, dayKey(now, -399));
    rt.db.prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES ('u', 'a', 'x', 0)").run();
    const insertSession = rt.db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, 'u', 0, ?)");
    insertSession.run('old', now - 1);
    insertSession.run('live', now + 1000);

    pruneOldData(rt.db, 30, now);

    const count = (table: string): number => (rt.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
    assert.equal(count('heartbeats'), 1);
    assert.equal(count('daily_stats'), 1);
    assert.equal(count('sessions'), 1);
  });
});
