import type { DatabaseSync } from 'node:sqlite';
import { createApp, type AppDeps } from './app.ts';
import { AuthService } from './auth.ts';
import { ChannelStore } from './channels.ts';
import type { Config } from './config.ts';
import { openDatabase } from './db.ts';
import { EventBus } from './events.ts';
import { MonitorStore } from './monitors.ts';
import { Notifier, type NotifierOptions } from './notify/index.ts';
import type { ConcurrencyGate } from './ratelimit.ts';
import { startRetention } from './retention.ts';
import { Scheduler, type SchedulerOptions } from './scheduler.ts';
import { StatusPageService } from './statuspage.ts';

const NOTIFY_DRAIN_MS = 3_000;

export type RuntimeOverrides = {
  now?: () => number;
  notifier?: Partial<Pick<NotifierOptions, 'deps' | 'backoffMs'>>;
  scheduler?: Partial<Pick<SchedulerOptions, 'check' | 'startJitterMs' | 'shutdownGraceMs'>>;
  app?: Partial<Pick<AppDeps, 'attempts' | 'pushLimiter' | 'check' | 'sseKeepaliveMs'>>;
  credentialGate?: ConcurrencyGate;
};

export type Runtime = ReturnType<typeof createRuntime>;

/** Wires all services together. Shared by server/index.ts and the tests. */
export function createRuntime(config: Config, overrides: RuntimeOverrides = {}) {
  const now = overrides.now ?? Date.now;
  const db: DatabaseSync = openDatabase(config.dataDir);
  const monitors = new MonitorStore(db);
  const channels = new ChannelStore(db);
  const bus = new EventBus();
  const notifier = new Notifier({ channels, now, ...overrides.notifier });
  const scheduler = new Scheduler({ monitors, channels, notifier, bus, now, ...overrides.scheduler });
  const auth = new AuthService(db, now, overrides.credentialGate);
  const statusPage = new StatusPageService(db, monitors, now);

  const healthy = (): boolean => {
    try {
      db.prepare('SELECT 1').get();
      return true;
    } catch {
      return false;
    }
  };

  const app = createApp({ config, monitors, channels, notifier, scheduler, bus, auth, statusPage, now, healthy, ...overrides.app });

  let stopRetention: (() => void) | null = null;

  return {
    config,
    db,
    monitors,
    channels,
    bus,
    notifier,
    scheduler,
    auth,
    statusPage,
    app,
    start(): void {
      stopRetention = startRetention(db, config.retentionDays, now);
      scheduler.start();
    },
    async stop(): Promise<void> {
      stopRetention?.();
      bus.closeAll();
      await scheduler.stop();
      await notifier.drain(NOTIFY_DRAIN_MS);
      db.close();
    },
  };
}
