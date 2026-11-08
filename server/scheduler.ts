import type { ChannelStore } from './channels.ts';
import { runChecker } from './checks/index.ts';
import type { Checker } from './checks/common.ts';
import type { MonitorConfig, PushConfig } from '../shared/api.ts';
import type { EventBus } from './events.ts';
import { log } from './log.ts';
import { parseConfig, type AppliedResult, type MonitorRow, type MonitorStore } from './monitors.ts';
import { alertMessage } from './notify/messages.ts';
import type { Notifier } from './notify/index.ts';
import type { Alert } from './state.ts';

const MAX_START_JITTER_MS = 30_000;
const MAX_CONCURRENT_CHECKS = 20;
const SHUTDOWN_GRACE_MS = 5_000;

type Entry = {
  id: string;
  /** Bumped on every settings change. A result of an older generation is discarded. */
  generation: number;
  timer: NodeJS.Timeout | null;
  controller: AbortController | null;
  inFlight: Promise<void> | null;
  /** Delay decided by the last result; null falls back to the interval. */
  nextDelayMs: number | null;
  /** When the last missed-signal heartbeat was written for a push monitor. */
  lastMissAt: number | null;
};

export type PushSignal = {
  status: 'up' | 'down';
  message: string;
  latencyMs: number | null;
};

export type SchedulerOptions = {
  monitors: MonitorStore;
  channels: ChannelStore;
  notifier: Notifier;
  bus: EventBus;
  check?: Checker<MonitorConfig>;
  now?: () => number;
  maxConcurrent?: number;
  /** Start offset for a monitor with this interval. Defaults to random. */
  startJitterMs?: (intervalMs: number) => number;
  shutdownGraceMs?: number;
  /**
   * Receives every alert instead of the notification channels. Set in Core mode, where
   * PK95 Core sends the notifications.
   */
  alertSink?: (row: MonitorRow, alert: Alert) => void;
};

/**
 * Moment a push monitor misses its deadline. The clock never starts before the server
 * did: while the server is down no signal can arrive, so without this floor every
 * restart would raise false alarms.
 */
export function pushDeadline(
  row: Pick<MonitorRow, 'status' | 'status_since' | 'last_signal_at' | 'interval_seconds'>,
  graceSeconds: number,
  startedAt: number,
  lastMissAt: number | null,
): number {
  const base = Math.max(
    row.last_signal_at ?? 0,
    // A new or resumed monitor has not had its chance to send a signal yet.
    row.status === 'pending' ? row.status_since : 0,
    startedAt,
    lastMissAt ?? 0,
  );
  return base + (row.interval_seconds + graceSeconds) * 1000;
}

/** FIFO semaphore. A waiter that is aborted leaves the queue instead of taking a slot. */
class Limiter {
  private free: number;
  private readonly waiters = new Set<() => void>();

  constructor(size: number) {
    this.free = size;
  }

  acquire(signal: AbortSignal): Promise<() => void> {
    const release = (): void => {
      const [next] = this.waiters;
      if (next) {
        this.waiters.delete(next);
        next();
      } else {
        this.free += 1;
      }
    };
    if (signal.aborted) return Promise.reject(signal.reason as Error);
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve(release);
    }
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve(release);
      };
      const onAbort = (): void => {
        this.waiters.delete(grant);
        reject(signal.reason as Error);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.add(grant);
    });
  }
}

export class Scheduler {
  private readonly monitors: MonitorStore;
  private readonly channels: ChannelStore;
  private readonly notifier: Notifier;
  private readonly bus: EventBus;
  private readonly check: Checker<MonitorConfig>;
  private readonly now: () => number;
  private readonly limiter: Limiter;
  private readonly startJitterMs: (intervalMs: number) => number;
  private readonly shutdownGraceMs: number;
  private readonly alertSink: ((row: MonitorRow, alert: Alert) => void) | null;
  private readonly entries = new Map<string, Entry>();
  private started = false;
  private startedAt = 0;

  constructor(options: SchedulerOptions) {
    this.monitors = options.monitors;
    this.channels = options.channels;
    this.notifier = options.notifier;
    this.bus = options.bus;
    this.check = options.check ?? runChecker;
    this.now = options.now ?? Date.now;
    this.limiter = new Limiter(options.maxConcurrent ?? MAX_CONCURRENT_CHECKS);
    this.startJitterMs = options.startJitterMs ?? ((intervalMs) => Math.random() * Math.min(intervalMs, MAX_START_JITTER_MS));
    this.shutdownGraceMs = options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
    this.alertSink = options.alertSink ?? null;
  }

  get running(): boolean {
    return this.started;
  }

  start(): void {
    this.started = true;
    this.startedAt = this.now();
    for (const row of this.monitors.list()) {
      if (row.status === 'paused') continue;
      const entry = this.ensureEntry(row.id);
      if (row.type === 'push') this.armPush(entry, row);
      else this.arm(entry, this.startJitterMs(row.interval_seconds * 1000));
    }
  }

  /** Call after a monitor was created, edited or resumed. Takes effect immediately. */
  monitorChanged(id: string): void {
    if (!this.started) return;
    const row = this.monitors.get(id);
    if (!row || row.status === 'paused') {
      this.monitorStopped(id);
      return;
    }
    const entry = this.ensureEntry(id);
    entry.generation += 1;
    entry.nextDelayMs = null;
    entry.lastMissAt = null;
    this.clearTimer(entry);
    if (entry.inFlight) {
      // Never overlap: settle() sees the new generation and starts over straight away.
      entry.controller?.abort();
    } else if (row.type === 'push') {
      this.armPush(entry, row);
    } else {
      this.arm(entry, 0);
    }
  }

  /** Call after a monitor was paused or deleted. Any running check is abandoned. */
  monitorStopped(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.generation += 1;
    this.clearTimer(entry);
    entry.controller?.abort();
    this.entries.delete(id);
  }

  /** Runs a check now, or waits for the one already running. */
  async checkNow(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (entry) await this.runActive(entry);
  }

  /** Records a signal received on a push monitor's URL. */
  recordPush(id: string, signal: PushSignal): void {
    const applied = this.monitors.applyResult(
      id,
      {
        status: signal.status,
        latencyMs: signal.latencyMs,
        message: signal.message,
        certExpiresAt: null,
        at: this.now(),
      },
      // A signal is a statement, not an attempt, so the retry budget does not apply.
      { signal: true, ignoreRetries: true },
    );
    if (!applied) return;
    this.publishResult(id, applied);
    const entry = this.entries.get(id);
    if (entry) {
      entry.lastMissAt = null;
      this.armPush(entry, applied.row);
    }
  }

  /** Stops timers, gives running checks a moment to finish, then abandons the rest. */
  async stop(): Promise<void> {
    this.started = false;
    for (const entry of this.entries.values()) this.clearTimer(entry);
    const inFlight = (): Promise<void>[] =>
      [...this.entries.values()].flatMap((entry) => (entry.inFlight ? [entry.inFlight] : []));

    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(inFlight()),
      new Promise((resolve) => {
        timer = setTimeout(resolve, this.shutdownGraceMs);
      }),
    ]);
    clearTimeout(timer);

    for (const entry of this.entries.values()) {
      entry.generation += 1;
      entry.controller?.abort();
    }
    await Promise.allSettled(inFlight());
    this.entries.clear();
  }

  private ensureEntry(id: string): Entry {
    let entry = this.entries.get(id);
    if (!entry) {
      entry = { id, generation: 0, timer: null, controller: null, inFlight: null, nextDelayMs: null, lastMissAt: null };
      this.entries.set(id, entry);
    }
    return entry;
  }

  private clearTimer(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
  }

  private arm(entry: Entry, delayMs: number): void {
    this.clearTimer(entry);
    entry.timer = setTimeout(() => this.onTimer(entry), Math.max(0, delayMs));
    // Timers alone must not keep the process (or a test run) alive.
    entry.timer.unref();
  }

  private armPush(entry: Entry, row: MonitorRow): void {
    const config = parseConfig(row) as PushConfig;
    this.arm(entry, pushDeadline(row, config.graceSeconds, this.startedAt, entry.lastMissAt) - this.now());
  }

  private onTimer(entry: Entry): void {
    entry.timer = null;
    try {
      const row = this.monitors.get(entry.id);
      if (!row || row.status === 'paused') {
        this.entries.delete(entry.id);
        return;
      }
      if (row.type === 'push') {
        this.onPushDeadline(entry, row);
      } else {
        void this.runActive(entry);
      }
    } catch (err) {
      log.error(`Monitor ${entry.id}: Zeitgeber fehlgeschlagen`, err);
      if (this.started && this.entries.get(entry.id) === entry) this.arm(entry, 60_000);
    }
  }

  private onPushDeadline(entry: Entry, row: MonitorRow): void {
    const config = parseConfig(row) as PushConfig;
    const now = this.now();
    if (now < pushDeadline(row, config.graceSeconds, this.startedAt, entry.lastMissAt)) {
      this.armPush(entry, row);
      return;
    }
    const applied = this.monitors.applyResult(
      entry.id,
      {
        status: 'down',
        latencyMs: null,
        message: `Kein Signal innerhalb von ${row.interval_seconds + config.graceSeconds} s`,
        certExpiresAt: null,
        at: now,
      },
      { ignoreRetries: true },
    );
    entry.lastMissAt = now;
    if (applied) {
      this.publishResult(entry.id, applied);
      this.armPush(entry, applied.row);
    }
  }

  private runActive(entry: Entry): Promise<void> {
    if (entry.inFlight) return entry.inFlight;
    this.clearTimer(entry);
    const generation = entry.generation;
    const controller = new AbortController();
    entry.controller = controller;
    entry.inFlight = this.execute(entry, generation, controller.signal)
      .catch((err: unknown) => {
        if (!controller.signal.aborted) log.error(`Monitor ${entry.id}: Prüfung fehlgeschlagen`, err);
      })
      .finally(() => {
        entry.inFlight = null;
        entry.controller = null;
        this.settle(entry, generation);
      });
    return entry.inFlight;
  }

  private async execute(entry: Entry, generation: number, signal: AbortSignal): Promise<void> {
    const release = await this.limiter.acquire(signal);
    try {
      const row = this.monitors.get(entry.id);
      if (!row || row.status === 'paused' || generation !== entry.generation) return;

      const result = await this.check(parseConfig(row), row.timeout_seconds * 1000, signal);
      // Edited, paused or deleted while the check ran: the answer is about the past.
      if (generation !== entry.generation) return;

      const applied = this.monitors.applyResult(entry.id, { ...result, at: this.now() });
      if (!applied) return;
      entry.nextDelayMs = (applied.retry ? applied.row.retry_interval_seconds : applied.row.interval_seconds) * 1000;
      this.publishResult(entry.id, applied);
    } finally {
      release();
    }
  }

  /** Schedules what comes after a finished check. */
  private settle(entry: Entry, generation: number): void {
    if (!this.started || this.entries.get(entry.id) !== entry) return;
    try {
      const row = this.monitors.get(entry.id);
      if (!row || row.status === 'paused') {
        this.entries.delete(entry.id);
      } else if (row.type === 'push') {
        this.armPush(entry, row);
      } else if (generation !== entry.generation) {
        this.arm(entry, 0);
      } else {
        this.arm(entry, entry.nextDelayMs ?? row.interval_seconds * 1000);
      }
    } catch (err) {
      log.error(`Monitor ${entry.id}: Planung fehlgeschlagen`, err);
      this.arm(entry, 60_000);
    }
    entry.nextDelayMs = null;
  }

  /** Live update and alerts. A failure here must not affect the check loop. */
  private publishResult(id: string, applied: AppliedResult): void {
    try {
      this.bus.publish({ event: 'monitor', data: this.monitors.summary(applied.row, this.now()) });
      if (applied.alerts.length > 0 && this.alertSink) {
        for (const alert of applied.alerts) this.alertSink(applied.row, alert);
      } else if (applied.alerts.length > 0) {
        const channels = this.channels.enabledForMonitor(id);
        for (const alert of applied.alerts) {
          this.notifier.dispatch(channels, alertMessage(applied.row, alert));
        }
      }
    } catch (err) {
      log.error(`Monitor ${id}: Ergebnis nicht verteilt`, err);
    }
  }
}
