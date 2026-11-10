// PK95 Core mode: this instance is run and managed by PK95 Core (app protocol v1, see
// docs/app-protocol.md in the PK95 Core repository). Core talks to the API with a bearer
// token, reads the manifest, and receives alerts as events instead of the channels here.

import { readFileSync } from 'node:fs';
import { constantTimeEquals } from './auth.ts';
import type { CoreConfig } from './config.ts';
import { log } from './log.ts';
import type { MonitorRow } from './monitors.ts';
import { alertMessage } from './notify/messages.ts';
import type { Alert } from './state.ts';

export const PROTOCOL = 1;

/**
 * The version Core shows and compares: APP_VERSION from the image (set from the release tag at
 * build time), otherwise the version in package.json, for example in local development.
 */
export function appVersion(env: NodeJS.ProcessEnv = process.env): string {
  const fromImage = env.APP_VERSION?.trim().replace(/^v/, '');
  if (fromImage) return fromImage;
  return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
}

export const APP_VERSION: string = appVersion();

export type Manifest = {
  id: string;
  name: string;
  version: string;
  protocol: number;
  icon: string;
  menu: { key: string; label: string; icon: string }[];
  capabilities: string[];
  events: string[];
};

export function manifest(): Manifest {
  return {
    id: 'uptime',
    name: 'PK95 Uptime',
    version: APP_VERSION,
    protocol: PROTOCOL,
    icon: 'signal',
    menu: [
      { key: 'monitors', label: 'Monitore', icon: 'signal' },
      { key: 'status-pages', label: 'Statusseiten', icon: 'globe' },
    ],
    capabilities: ['events', 'backup'],
    events: ['monitor.down', 'monitor.up', 'certificate.expiring', 'certificate.renewed'],
  };
}

/** Compares "Bearer <token>" in constant time. */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const given = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return given !== '' && constantTimeEquals(given, token);
}

export type CoreEvent = {
  type: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  body: string;
  data: Record<string, unknown>;
  occurred_at: string;
};

export function alertEvent(row: MonitorRow, alert: Alert, at: number): CoreEvent {
  // The channel text starts with a status emoji; Core shows the severity itself.
  const title = alertMessage(row, alert).text.replace(/^\p{Extended_Pictographic}\s*/u, '');
  const data = { monitorId: row.id, monitorName: row.name };
  const occurred_at = new Date(at).toISOString();
  switch (alert.kind) {
    case 'down':
      return { type: 'monitor.down', severity: 'critical', title, body: alert.message, data, occurred_at };
    case 'recovered':
      return { type: 'monitor.up', severity: 'info', title, body: '', data: { ...data, durationMs: alert.durationMs }, occurred_at };
    case 'cert-expiring':
      return { type: 'certificate.expiring', severity: 'warning', title, body: '', data: { ...data, daysLeft: alert.daysLeft }, occurred_at };
    case 'cert-renewed':
      return { type: 'certificate.renewed', severity: 'info', title, body: '', data, occurred_at };
  }
}

export type CoreEventsOptions = {
  now?: () => number;
  /** Waits between delivery attempts; the last value repeats. */
  backoffMs?: number[];
  /** An event Core has not taken within this time is dropped. */
  maxAgeMs?: number;
  maxQueued?: number;
};

const DEFAULT_BACKOFF_MS = [5_000, 30_000, 120_000, 600_000];
const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000;

type Queued = { event: CoreEvent; queuedAt: number; attempts: number };

/**
 * Sends events to PK95 Core in order, one at a time. Fire and forget for the caller; while
 * Core is unreachable the events wait (at most an hour), a clear rejection drops them.
 */
export class CoreEvents {
  private readonly core: CoreConfig;
  private readonly now: () => number;
  private readonly backoffMs: number[];
  private readonly maxAgeMs: number;
  private readonly maxQueued: number;
  private readonly queue: Queued[] = [];
  private running: Promise<void> | null = null;
  private wakeUp: (() => void) | null = null;
  private closed = false;

  constructor(core: CoreConfig, options: CoreEventsOptions = {}) {
    this.core = core;
    this.now = options.now ?? Date.now;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.maxQueued = options.maxQueued ?? 500;
  }

  send(event: CoreEvent): void {
    if (this.closed) return;
    if (this.queue.length >= this.maxQueued) {
      const dropped = this.queue.shift();
      log.warn(`PK95 Core: Warteschlange voll, Ereignis ${dropped?.event.type} verworfen`);
    }
    this.queue.push({ event, queuedAt: this.now(), attempts: 0 });
    this.running ??= this.loop().finally(() => {
      this.running = null;
    });
  }

  /** Stops retrying and waits up to `ms` for a delivery in progress. */
  async drain(ms: number): Promise<void> {
    this.closed = true;
    this.wakeUp?.();
    if (!this.running) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.running, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  }

  private async loop(): Promise<void> {
    while (this.queue.length > 0 && !this.closed) {
      const item = this.queue[0] as Queued;
      const outcome = await this.deliver(item.event);
      if (outcome === 'done') {
        this.queue.shift();
        continue;
      }
      if (this.now() - item.queuedAt >= this.maxAgeMs) {
        log.warn(`PK95 Core nicht erreichbar, Ereignis ${item.event.type} nach ${item.attempts + 1} Versuchen verworfen`);
        this.queue.shift();
        continue;
      }
      const wait = this.backoffMs[Math.min(item.attempts, this.backoffMs.length - 1)] ?? 60_000;
      item.attempts += 1;
      await this.sleep(wait);
    }
  }

  private async deliver(event: CoreEvent): Promise<'done' | 'retry'> {
    try {
      const response = await fetch(`${this.core.url}/api/v1/events`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.core.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return 'done';
      if (response.status >= 500 || response.status === 429) return 'retry';
      log.warn(`PK95 Core hat das Ereignis ${event.type} abgelehnt (HTTP ${response.status})`);
      return 'done';
    } catch {
      return 'retry';
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.wakeUp = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref();
      this.wakeUp = done;
    });
  }
}
