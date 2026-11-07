import { execFile } from 'node:child_process';
import { isIP } from 'node:net';
import type { PingConfig } from '../../shared/api.ts';
import { clean } from '../format.ts';
import { failure, isValidHost, runWithDeadline, type Checker } from './common.ts';

/** Exported for tests: `-W` means seconds on Linux and milliseconds on macOS. */
export function pingArgs(host: string, timeoutMs: number, platform: NodeJS.Platform = process.platform): string[] {
  // macOS has a separate ping6 without -W. The deadline in runWithDeadline still applies.
  if (platform === 'darwin' && isIP(host) === 6) return ['-n', '-c', '1', host];
  const wait = platform === 'darwin' ? Math.max(1, Math.round(timeoutMs)) : Math.max(1, Math.ceil(timeoutMs / 1000));
  return ['-n', '-c', '1', '-W', String(wait), host];
}

/** Exported for tests: on Linux, ping handles both address families itself. */
export function pingCommand(host: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' && isIP(host) === 6 ? 'ping6' : 'ping';
}

export function parsePingLatency(output: string): number | null {
  const match = /time[=<]\s*([\d.]+)/.exec(output);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? Math.round(value) : null;
}

function describePingFailure(err: { code?: string | number | null }, stderr: string, host: string): string {
  if (err.code === 'ENOENT') return 'Das Programm ping ist nicht installiert';
  if (/not permitted|permission denied/i.test(stderr)) {
    return 'Keine Berechtigung für Ping (NET_RAW fehlt)';
  }
  if (/unknown host|cannot resolve|name or service not known|temporary failure in name resolution/i.test(stderr)) {
    return `Host ${clean(host, 100)} nicht gefunden`;
  }
  return `Keine Antwort von ${clean(host, 100)}`;
}

export const checkPing: Checker<PingConfig> = (config, timeoutMs, signal) => {
  if (!isValidHost(config.host)) {
    return Promise.resolve(failure('Ungültiger Hostname'));
  }
  return runWithDeadline(timeoutMs, signal, (finish) => {
    const child = execFile(
      pingCommand(config.host),
      pingArgs(config.host, timeoutMs),
      { env: { ...process.env, LC_ALL: 'C' }, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          finish(failure(describePingFailure(err, stderr, config.host)));
          return;
        }
        finish({
          status: 'up',
          latencyMs: parsePingLatency(stdout),
          message: 'Antwort erhalten',
          certExpiresAt: null,
        });
      },
    );
    return () => {
      child.kill();
    };
  });
};
