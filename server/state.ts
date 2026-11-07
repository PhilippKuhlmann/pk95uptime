// Pure monitor state machine. No I/O and no clock: every timestamp comes from the
// input, so each rule in docs/SPEC.md ("Zustandslogik") can be tested directly.

import type { CheckResult, MonitorStatus } from '../shared/api.ts';
import { daysUntil } from './format.ts';

export type RuntimeState = {
  status: MonitorStatus;
  statusSince: number;
  consecutiveFailures: number;
  certExpiresAt: number | null;
  lastCertAlertDays: number | null;
};

export type StateInput = RuntimeState & {
  /** Failed attempts allowed before the monitor counts as down. */
  retries: number;
  /** 0 disables certificate warnings. */
  certWarnDays: number;
};

export type CheckOutcome = CheckResult & { at: number };

export type Alert =
  | { kind: 'down'; message: string }
  | { kind: 'recovered'; durationMs: number }
  | { kind: 'cert-expiring'; daysLeft: number | null }
  | { kind: 'cert-renewed' };

export type StateEvent =
  | { type: 'incident-open'; at: number; cause: string }
  | { type: 'incident-close'; at: number }
  | { type: 'alert'; alert: Alert };

export type HeartbeatStatus = 'up' | 'warn' | 'down' | 'pending';

export type Transition = {
  state: RuntimeState;
  heartbeat: HeartbeatStatus;
  /** True when the next attempt should use retryIntervalSeconds. */
  retry: boolean;
  events: StateEvent[];
};

/** Alert thresholds in descending order: warnDays, 14, 7, 3, 1, only those <= warnDays. */
export function certThresholds(warnDays: number): number[] {
  if (warnDays <= 0) return [];
  const all = new Set([warnDays, 14, 7, 3, 1].filter((days) => days <= warnDays));
  return [...all].sort((a, b) => b - a);
}

/** The tightest threshold already reached with `daysLeft` remaining, or null if none. */
export function crossedThreshold(daysLeft: number, warnDays: number): number | null {
  let crossed: number | null = null;
  for (const threshold of certThresholds(warnDays)) {
    if (daysLeft <= threshold) crossed = threshold;
  }
  return crossed;
}

function fail(current: StateInput, result: CheckOutcome, base: RuntimeState): Transition {
  const consecutiveFailures = current.consecutiveFailures + 1;

  if (current.status === 'down') {
    return {
      state: { ...base, consecutiveFailures },
      heartbeat: 'down',
      retry: false,
      events: [],
    };
  }

  if (consecutiveFailures <= current.retries) {
    return {
      state: { ...base, consecutiveFailures },
      heartbeat: 'pending',
      retry: true,
      events: [],
    };
  }

  return {
    state: { ...base, status: 'down', statusSince: result.at, consecutiveFailures },
    heartbeat: 'down',
    retry: false,
    events: [
      { type: 'incident-open', at: result.at, cause: result.message },
      { type: 'alert', alert: { kind: 'down', message: result.message } },
    ],
  };
}

function succeed(current: StateInput, result: CheckOutcome, base: RuntimeState, movedLater: boolean): Transition {
  const status = result.status as 'up' | 'warn';
  const events: StateEvent[] = [];
  const state: RuntimeState = {
    ...base,
    status,
    statusSince: current.status === status ? current.statusSince : result.at,
    consecutiveFailures: 0,
  };

  if (current.status === 'down') {
    events.push({ type: 'incident-close', at: result.at });
    events.push({
      type: 'alert',
      alert: { kind: 'recovered', durationMs: result.at - current.statusSince },
    });
  } else if (current.status === 'warn' && status === 'up' && movedLater) {
    // Without a later expiry date the warning only went away because the settings changed.
    events.push({ type: 'alert', alert: { kind: 'cert-renewed' } });
  }

  if (status === 'warn') {
    const daysLeft = state.certExpiresAt === null ? null : daysUntil(state.certExpiresAt, result.at);
    const crossed = daysLeft === null ? null : crossedThreshold(daysLeft, current.certWarnDays);
    const newThreshold =
      crossed !== null && (state.lastCertAlertDays === null || crossed < state.lastCertAlertDays);
    // The up -> warn change always alerts. It usually crosses a threshold at the same
    // moment, so both rules share one message instead of notifying twice.
    if (current.status === 'up' || newThreshold) {
      events.push({ type: 'alert', alert: { kind: 'cert-expiring', daysLeft } });
    }
    if (newThreshold) state.lastCertAlertDays = crossed;
  }

  return { state, heartbeat: status, retry: false, events };
}

export function nextState(current: StateInput, result: CheckOutcome): Transition {
  const certExpiresAt = result.certExpiresAt ?? current.certExpiresAt;
  const movedLater =
    result.certExpiresAt !== null &&
    current.certExpiresAt !== null &&
    result.certExpiresAt > current.certExpiresAt;

  const base: RuntimeState = {
    status: current.status,
    statusSince: current.statusSince,
    consecutiveFailures: current.consecutiveFailures,
    certExpiresAt,
    lastCertAlertDays: movedLater ? null : current.lastCertAlertDays,
  };

  return result.status === 'down' ? fail(current, result, base) : succeed(current, result, base, movedLater);
}

/** Pausing closes an open incident silently and stops all alerts. */
export function pauseState(current: RuntimeState, at: number): { state: RuntimeState; events: StateEvent[] } {
  return {
    state: { ...current, status: 'paused', statusSince: at, consecutiveFailures: 0 },
    events: current.status === 'down' ? [{ type: 'incident-close', at }] : [],
  };
}

export function resumeState(current: RuntimeState, at: number): RuntimeState {
  return { ...current, status: 'pending', statusSince: at, consecutiveFailures: 0 };
}
