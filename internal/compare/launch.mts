// Runs version 1.8 of the server, which needs Node.js, for the comparison in compare_test.go.
// UPTIME_NODE is a checkout of the tag v1.8.0 with "npm ci" and "npm run build" done. CLOCK is a file
// with the time in ms. Scheduled checks never start on their own; DATA_DIR is seeded with SEED=1.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const root = process.env.UPTIME_NODE as string;
const load = (path: string) => import(pathToFileURL(`${root}/${path}`).href);
const { loadConfig } = await load('server/config.ts');
const { openRuntime } = await load('server/runtime.ts');
const { publicFetch } = await load('server/public-port.ts');
const { seedDemo } = await load('server/demo.ts');
const { serve } = await import(pathToFileURL(createRequire(`${root}/package.json`).resolve('@hono/node-server')).href);

const now = (): number => Number(readFileSync(process.env.CLOCK as string, 'utf8'));
const { runtime, dispose } = await openRuntime(loadConfig(), { now, scheduler: { startJitterMs: () => 2 ** 31 - 1 }, notifier: { backoffMs: [] } });
process.on('exit', dispose);
if (process.env.SEED) await seedDemo(runtime, now());
runtime.start();

const listen = (fetch: unknown): Promise<any> => new Promise((resolve) => {
  const server: any = serve({ fetch, port: 0, hostname: '127.0.0.1' } as any, () => resolve(server));
});
const servers = [await listen(runtime.app.fetch), await listen(publicFetch(runtime.app, runtime.config.webRoot))];
console.log(`READY ${servers.map((server) => server.address().port).join(' ')}`);
// The test closes standard input when it is done.
process.stdin.resume().on('end', async () => {
  await runtime.stop();
  process.exit(0);
});
