import type { DatabaseSync } from 'node:sqlite';
import { createApp, type AppDeps } from './app.ts';
import { AuthService } from './auth.ts';
import { ChannelStore } from './channels.ts';
import type { Config } from './config.ts';
import { alertEvent, CoreEvents, type CoreEventsOptions } from './core.ts';
import { openDatabase } from './db.ts';
import { EventBus } from './events.ts';
import { MonitorStore } from './monitors.ts';
import { Notifier, type NotifierOptions } from './notify/index.ts';
import type { ConcurrencyGate } from './ratelimit.ts';
import { startRetention } from './retention.ts';
import { Scheduler, type SchedulerOptions } from './scheduler.ts';
import { StatusPageService } from './statuspage.ts';
import { PasskeyService } from './passkeys.ts';
import { DEMO_NOT_SENT, demoChecker, demoDataDir, demoSenderDeps, seedDemo } from './demo.ts';

const NOTIFY_DRAIN_MS = 3_000;

export type RuntimeOverrides = {
  now?: () => number;
  notifier?: Partial<Pick<NotifierOptions, 'deps' | 'backoffMs'>>;
  scheduler?: Partial<Pick<SchedulerOptions, 'check' | 'startJitterMs' | 'shutdownGraceMs'>>;
  app?: Partial<Pick<AppDeps, 'attempts' | 'pushLimiter' | 'check' | 'sseKeepaliveMs'>>;
  credentialGate?: ConcurrencyGate;
  coreEvents?: CoreEventsOptions;
};

export type Runtime = ReturnType<typeof createRuntime>;

/**
 * The runtime of server/index.ts. In demo mode it runs on a fresh database in a temporary
 * directory, never in DATA_DIR, filled with the sample data; `dispose` removes the directory.
 */
export async function openRuntime(loaded: Config, overrides: RuntimeOverrides = {}): Promise<{ runtime: Runtime; dispose: () => void }> {
  if (!loaded.demo) return { runtime: createRuntime(loaded, overrides), dispose: () => undefined };
  const temp = demoDataDir();
  try {
    const runtime = createRuntime({ ...loaded, dataDir: temp.dir }, overrides);
    await seedDemo(runtime, (overrides.now ?? Date.now)());
    return { runtime, dispose: temp.remove };
  } catch (err) {
    temp.remove();
    throw err;
  }
}

/** Wires all services together. Shared by server/index.ts and the tests. */
export function createRuntime(config: Config, overrides: RuntimeOverrides = {}) {
  const now = overrides.now ?? Date.now;
  // Demo mode: fake checks and no notification leaves the app (server/demo.ts).
  const demoCheck = config.demo ? demoChecker(now(), now) : undefined;
  const db: DatabaseSync = openDatabase(config.dataDir);
  const monitors = new MonitorStore(db);
  const channels = new ChannelStore(db);
  const bus = new EventBus();
  const notifier = new Notifier({ channels, now, ...overrides.notifier, deps: config.demo ? demoSenderDeps : overrides.notifier?.deps, offline: config.demo ? DEMO_NOT_SENT : undefined });
  // Core mode: alerts go to PK95 Core, which owns the notification channels.
  const coreEvents = config.core ? new CoreEvents(config.core, { now, ...overrides.coreEvents }) : null;
  const alertSink = coreEvents ? (row: Parameters<typeof alertEvent>[0], alert: Parameters<typeof alertEvent>[1]) => coreEvents.send(alertEvent(row, alert, now())) : undefined;
  const scheduler = new Scheduler({ monitors, channels, notifier, bus, now, alertSink, ...(demoCheck ? { check: demoCheck } : {}), ...overrides.scheduler });
  const auth = new AuthService(db, now, overrides.credentialGate);
  const statusPage = new StatusPageService(db, monitors, now);
  const passkeys = new PasskeyService(db, now);

  const healthy = (): boolean => {
    try {
      db.prepare('SELECT 1').get();
      return true;
    } catch {
      return false;
    }
  };

  // Before a backup by PK95 Core: write the WAL back into the database file.
  const checkpoint = (): void => {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  };

  const app = createApp({ config, monitors, channels, notifier, scheduler, bus, auth, statusPage, passkeys, now, healthy, checkpoint, ...(demoCheck ? { check: demoCheck } : {}), ...overrides.app });

  let stopRetention: (() => void) | null = null;

  return {
    config,
    db,
    monitors,
    channels,
    bus,
    notifier,
    coreEvents,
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
      await coreEvents?.drain(NOTIFY_DRAIN_MS);
      db.close();
    },
  };
}
