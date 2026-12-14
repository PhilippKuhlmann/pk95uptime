import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { loadConfig } from './config.ts';
import { log } from './log.ts';
import { publicFetch } from './public-port.ts';
import { openRuntime } from './runtime.ts';
import { DEMO_PASSWORD, DEMO_USERNAME } from './demo.ts';

const FORCE_EXIT_MS = 15_000;

async function main(): Promise<void> {
  // Demo mode: a fresh database in a temporary directory on every start, never DATA_DIR.
  const { runtime, dispose } = await openRuntime(loadConfig());
  process.on('exit', dispose);
  const config = runtime.config;
  if (config.demo) {
    log.info(`Demo-Modus: Beispieldaten, keine echten Prüfungen und Benachrichtigungen. Anmeldung: ${DEMO_USERNAME} / ${DEMO_PASSWORD}`);
  }

  if (!existsSync(config.webRoot)) {
    log.warn('dist/web fehlt: Nur die API ist verfügbar. Mit "npm run build" entsteht die Oberfläche.');
  }

  // Under PK95 Core there is no own login: Core manages this instance with its service token.
  const setupToken = config.core ? null : runtime.auth.prepareSetup();
  if (config.core) {
    log.info(`Core-Modus: verwaltet von PK95 Core (${config.core.url})`);
  } else if (setupToken) {
    log.info('Noch kein Administrator eingerichtet.');
    log.info(`Setup-Token für die Ersteinrichtung: ${setupToken}`);
  }

  if (!config.core && process.env.PK95_UI_URL && !config.uiUrl) {
    log.warn('PK95_UI_URL beginnt nicht mit https://: Passkeys bleiben aus.');
  }

  runtime.auth.warmUp();
  runtime.start();

  const server = serve({ fetch: runtime.app.fetch, port: config.port, hostname: config.host }, (info) => {
    log.info(`PK95 Uptime läuft auf http://${info.address}:${info.port}`);
  }) as Server;

  server.on('error', (err) => {
    log.error('HTTP-Server fehlgeschlagen', err);
    process.exit(1);
  });

  // Only the public status pages, for a proxy on its own domain. See server/public-port.ts.
  const publicServer =
    config.publicPort === null
      ? null
      : (serve({ fetch: publicFetch(runtime.app, config.webRoot), port: config.publicPort, hostname: config.host }, (info) => {
          log.info(`Öffentliche Statusseiten auf http://${info.address}:${info.port}/status`);
        }) as Server);
  publicServer?.on('error', (err) => {
    log.error('HTTP-Server für die Statusseiten fehlgeschlagen', err);
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`${signal} empfangen, fahre herunter`);

    const force = setTimeout(() => {
      log.error('Herunterfahren dauert zu lange, beende hart');
      process.exit(1);
    }, FORCE_EXIT_MS);
    force.unref();

    const servers = publicServer ? [server, publicServer] : [server];
    const closed = Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    // runtime.stop() ends the SSE streams; only then can open connections drain.
    runtime
      .stop()
      .then(() => {
        for (const s of servers) s.closeAllConnections();
        return closed;
      })
      .then(() => {
        log.info('Beendet');
        process.exit(0);
      })
      .catch((err: unknown) => {
        log.error('Fehler beim Herunterfahren', err);
        process.exit(1);
      });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // A bug in one code path must not take monitoring down with it. The scheduler catches
  // its own errors; this is the last line of defence for stray rejections.
  process.on('unhandledRejection', (err) => log.error('Unbehandelte Ablehnung', err));
}

void main().catch((err: unknown) => {
  log.error('Start fehlgeschlagen', err);
  process.exit(1);
});
