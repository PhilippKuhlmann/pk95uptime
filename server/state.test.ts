import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DAY_MS } from './format.ts';
import { certThresholds, crossedThreshold, nextState, pauseState, resumeState, type CheckOutcome, type StateInput } from './state.ts';

const T0 = 1_800_000_000_000;

function input(overrides: Partial<StateInput> = {}): StateInput {
  return {
    status: 'up',
    statusSince: T0 - 1000,
    consecutiveFailures: 0,
    certExpiresAt: null,
    lastCertAlertDays: null,
    retries: 0,
    certWarnDays: 0,
    ...overrides,
  };
}

const up = (extra: Partial<CheckOutcome> = {}): CheckOutcome => ({ status: 'up', latencyMs: 5, message: 'ok', certExpiresAt: null, at: T0, ...extra });
const down = (extra: Partial<CheckOutcome> = {}): CheckOutcome => ({ status: 'down', latencyMs: null, message: 'Statuscode 503', certExpiresAt: null, at: T0, ...extra });
/** A result whose certificate has `days` whole days left, plus some hours. */
const warn = (days: number, extra: Partial<CheckOutcome> = {}): CheckOutcome => ({
  status: 'warn',
  latencyMs: 5,
  message: 'läuft ab',
  certExpiresAt: T0 + days * DAY_MS + 1000,
  at: T0,
  ...extra,
});

const alerts = (events: ReturnType<typeof nextState>['events']) => events.flatMap((event) => (event.type === 'alert' ? [event.alert] : []));
const types = (events: ReturnType<typeof nextState>['events']) => events.map((event) => event.type);

describe('failures and the retry budget', () => {
  test('a failure inside the budget keeps the status, counts up and asks for a retry', () => {
    const result = nextState(input({ retries: 2 }), down());
    assert.equal(result.state.status, 'up');
    assert.equal(result.state.statusSince, T0 - 1000);
    assert.equal(result.state.consecutiveFailures, 1);
    assert.equal(result.heartbeat, 'pending');
    assert.equal(result.retry, true);
    assert.deepEqual(result.events, []);
  });

  test('the last failure inside the budget is still no alarm', () => {
    const result = nextState(input({ retries: 2, consecutiveFailures: 1 }), down());
    assert.equal(result.state.status, 'up');
    assert.equal(result.state.consecutiveFailures, 2);
    assert.equal(result.retry, true);
    assert.deepEqual(result.events, []);
  });

  test('failures beyond the budget open an incident and alarm', () => {
    const result = nextState(input({ retries: 2, consecutiveFailures: 2 }), down());
    assert.equal(result.state.status, 'down');
    assert.equal(result.state.statusSince, T0);
    assert.equal(result.heartbeat, 'down');
    assert.equal(result.retry, false);
    assert.deepEqual(result.events, [
      { type: 'incident-open', at: T0, cause: 'Statuscode 503' },
      { type: 'alert', alert: { kind: 'down', message: 'Statuscode 503' } },
    ]);
  });

  test('without retries the first failure goes straight to down', () => {
    const result = nextState(input(), down());
    assert.equal(result.state.status, 'down');
    assert.deepEqual(types(result.events), ['incident-open', 'alert']);
  });

  test('staying down produces a down heartbeat but no second alarm or incident', () => {
    const result = nextState(input({ status: 'down', statusSince: T0 - 5000, consecutiveFailures: 3 }), down());
    assert.equal(result.state.status, 'down');
    assert.equal(result.state.statusSince, T0 - 5000);
    assert.equal(result.heartbeat, 'down');
    assert.equal(result.retry, false);
    assert.deepEqual(result.events, []);
  });

  test('a warn monitor that fails also goes down with an alarm', () => {
    const result = nextState(input({ status: 'warn' }), down());
    assert.equal(result.state.status, 'down');
    assert.deepEqual(types(result.events), ['incident-open', 'alert']);
  });

  test('a success after failures inside the budget clears the counter silently', () => {
    const result = nextState(input({ retries: 2, consecutiveFailures: 2 }), up());
    assert.equal(result.state.status, 'up');
    assert.equal(result.state.consecutiveFailures, 0);
    assert.equal(result.state.statusSince, T0 - 1000);
    assert.deepEqual(result.events, []);
  });
});

describe('pending', () => {
  test('pending -> up raises no alarm', () => {
    const result = nextState(input({ status: 'pending' }), up());
    assert.equal(result.state.status, 'up');
    assert.equal(result.state.statusSince, T0);
    assert.deepEqual(result.events, []);
  });

  test('pending -> down alarms', () => {
    const result = nextState(input({ status: 'pending' }), down());
    assert.equal(result.state.status, 'down');
    assert.deepEqual(alerts(result.events), [{ kind: 'down', message: 'Statuscode 503' }]);
  });

  test('pending keeps its status while retrying', () => {
    const result = nextState(input({ status: 'pending', retries: 1 }), down());
    assert.equal(result.state.status, 'pending');
    assert.equal(result.heartbeat, 'pending');
    assert.deepEqual(result.events, []);
  });
});

describe('recovery', () => {
  test('down -> up closes the incident and reports the outage duration', () => {
    const result = nextState(input({ status: 'down', statusSince: T0 - 720_000, consecutiveFailures: 4 }), up());
    assert.equal(result.state.status, 'up');
    assert.equal(result.state.statusSince, T0);
    assert.equal(result.state.consecutiveFailures, 0);
    assert.deepEqual(result.events, [
      { type: 'incident-close', at: T0 },
      { type: 'alert', alert: { kind: 'recovered', durationMs: 720_000 } },
    ]);
  });

  test('down -> warn also closes the incident', () => {
    const result = nextState(input({ status: 'down', statusSince: T0 - 1000, certWarnDays: 14 }), warn(10));
    assert.equal(result.state.status, 'warn');
    assert.deepEqual(types(result.events).slice(0, 2), ['incident-close', 'alert']);
    assert.deepEqual(alerts(result.events)[0], { kind: 'recovered', durationMs: 1000 });
  });
});

describe('up and warn', () => {
  test('up -> warn alarms exactly once, even though a threshold is crossed at the same time', () => {
    const result = nextState(input({ certWarnDays: 14 }), warn(14));
    assert.equal(result.state.status, 'warn');
    assert.equal(result.state.lastCertAlertDays, 14);
    assert.deepEqual(alerts(result.events), [{ kind: 'cert-expiring', daysLeft: 14 }]);
  });

  test('warn -> up alarms that the certificate was renewed', () => {
    const result = nextState(input({ status: 'warn', certWarnDays: 14, lastCertAlertDays: 7, certExpiresAt: T0 + DAY_MS }), up({ certExpiresAt: T0 + 90 * DAY_MS }));
    assert.equal(result.state.status, 'up');
    assert.equal(result.state.lastCertAlertDays, null);
    assert.deepEqual(alerts(result.events), [{ kind: 'cert-renewed' }]);
  });

  test('warn -> up without a later expiry is no renewal, whatever made the warning go away', () => {
    const expires = T0 + 10 * DAY_MS;
    for (const certExpiresAt of [expires, null, expires - DAY_MS]) {
      const result = nextState(input({ status: 'warn', certWarnDays: 0, lastCertAlertDays: 14, certExpiresAt: expires }), up({ certExpiresAt }));
      assert.equal(result.state.status, 'up');
      assert.deepEqual(result.events, [], String(certExpiresAt));
    }
    // Certificate state reset by an edit: nothing to compare with, so nothing was renewed.
    const reset = nextState(input({ status: 'warn', certWarnDays: 14, certExpiresAt: null }), up({ certExpiresAt: T0 + 90 * DAY_MS }));
    assert.equal(reset.state.status, 'up');
    assert.deepEqual(reset.events, []);
  });

  test('warn -> warn without a new threshold stays silent', () => {
    const result = nextState(input({ status: 'warn', certWarnDays: 14, lastCertAlertDays: 14, certExpiresAt: T0 + 12 * DAY_MS + 1000 }), warn(12));
    assert.equal(result.state.statusSince, T0 - 1000);
    assert.deepEqual(result.events, []);
  });

  test('pending -> warn raises only the threshold alarm, and only the first time', () => {
    const first = nextState(input({ status: 'pending', certWarnDays: 14 }), warn(10));
    assert.deepEqual(alerts(first.events), [{ kind: 'cert-expiring', daysLeft: 10 }]);
    const second = nextState(input({ status: 'pending', certWarnDays: 14, lastCertAlertDays: 14, certExpiresAt: T0 + 10 * DAY_MS + 1000 }), warn(10));
    assert.deepEqual(second.events, []);
  });
});

describe('certificate thresholds', () => {
  test('only thresholds at or below warnDays apply', () => {
    assert.deepEqual(certThresholds(30), [30, 14, 7, 3, 1]);
    assert.deepEqual(certThresholds(14), [14, 7, 3, 1]);
    assert.deepEqual(certThresholds(10), [10, 7, 3, 1]);
    assert.deepEqual(certThresholds(2), [2, 1]);
    assert.deepEqual(certThresholds(1), [1]);
    assert.deepEqual(certThresholds(0), []);
  });

  test('crossedThreshold finds the tightest threshold reached', () => {
    assert.equal(crossedThreshold(31, 30), null);
    assert.equal(crossedThreshold(30, 30), 30);
    assert.equal(crossedThreshold(15, 30), 30);
    assert.equal(crossedThreshold(14, 30), 14);
    assert.equal(crossedThreshold(8, 30), 14);
    assert.equal(crossedThreshold(7, 30), 7);
    assert.equal(crossedThreshold(3, 30), 3);
    assert.equal(crossedThreshold(1, 30), 1);
    assert.equal(crossedThreshold(0, 30), 1);
    assert.equal(crossedThreshold(-2, 30), 1);
    assert.equal(crossedThreshold(5, 0), null);
  });

  test('a certificate counting down alarms once per threshold', () => {
    const expiresAt = T0 + 30 * DAY_MS + 1000;
    let state = input({ certWarnDays: 30 });
    const fired: (number | null)[] = [];

    for (let daysLeft = 31; daysLeft >= 0; daysLeft--) {
      const at = expiresAt - 1000 - daysLeft * DAY_MS;
      const status = daysLeft <= 30 ? 'warn' : 'up';
      const result = nextState(state, { status, latencyMs: 5, message: '', certExpiresAt: expiresAt, at });
      for (const alert of alerts(result.events)) {
        if (alert.kind === 'cert-expiring') fired.push(alert.daysLeft);
      }
      state = { ...state, ...result.state };
    }

    assert.deepEqual(fired, [30, 14, 7, 3, 1]);
    assert.equal(state.lastCertAlertDays, 1);
  });

  test('jumping over several thresholds alarms once, for the tightest', () => {
    const result = nextState(input({ status: 'warn', certWarnDays: 30, lastCertAlertDays: 30, certExpiresAt: T0 + 2 * DAY_MS + 1000 }), warn(2));
    assert.deepEqual(alerts(result.events), [{ kind: 'cert-expiring', daysLeft: 2 }]);
    assert.equal(result.state.lastCertAlertDays, 3);
  });

  test('thresholds above warnDays never fire', () => {
    const result = nextState(input({ status: 'warn', certWarnDays: 7, lastCertAlertDays: 7, certExpiresAt: T0 + 6 * DAY_MS + 1000 }), warn(6));
    assert.deepEqual(result.events, []);
  });

  test('a later expiry date resets the thresholds', () => {
    const result = nextState(input({ status: 'warn', certWarnDays: 14, lastCertAlertDays: 3, certExpiresAt: T0 + 2 * DAY_MS }), warn(13));
    assert.equal(result.state.lastCertAlertDays, 14);
    assert.deepEqual(alerts(result.events), [{ kind: 'cert-expiring', daysLeft: 13 }]);
  });

  test('an unchanged expiry date does not reset the thresholds', () => {
    const expiry = T0 + 2 * DAY_MS + 1000;
    const result = nextState(input({ status: 'warn', certWarnDays: 14, lastCertAlertDays: 3, certExpiresAt: expiry }), warn(2));
    assert.equal(result.state.lastCertAlertDays, 3);
    assert.deepEqual(result.events, []);
  });

  test('a failed check keeps the last known expiry date', () => {
    const result = nextState(input({ retries: 3, certExpiresAt: T0 + DAY_MS }), down());
    assert.equal(result.state.certExpiresAt, T0 + DAY_MS);
  });
});

describe('pause and resume', () => {
  test('pausing a down monitor closes the incident without any alert', () => {
    const { state, events } = pauseState(input({ status: 'down', consecutiveFailures: 3 }), T0);
    assert.equal(state.status, 'paused');
    assert.equal(state.statusSince, T0);
    assert.equal(state.consecutiveFailures, 0);
    assert.deepEqual(events, [{ type: 'incident-close', at: T0 }]);
  });

  test('pausing a healthy monitor produces no events', () => {
    assert.deepEqual(pauseState(input(), T0).events, []);
  });

  test('resuming leads to pending', () => {
    const state = resumeState(input({ status: 'paused' }), T0);
    assert.equal(state.status, 'pending');
    assert.equal(state.statusSince, T0);
    assert.equal(state.consecutiveFailures, 0);
  });
});
