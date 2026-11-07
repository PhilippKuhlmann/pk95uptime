import net from 'node:net';
import type { TcpConfig } from '../../shared/api.ts';
import { describeNetError, failure, runWithDeadline, type Checker } from './common.ts';

export const checkTcp: Checker<TcpConfig> = (config, timeoutMs, signal) => {
  const startedAt = performance.now();
  return runWithDeadline(timeoutMs, signal, (finish) => {
    const socket = net.connect({ host: config.host, port: config.port });
    socket.once('connect', () => {
      finish({
        status: 'up',
        latencyMs: Math.round(performance.now() - startedAt),
        message: 'Verbindung hergestellt',
        certExpiresAt: null,
      });
    });
    socket.once('error', (err) => finish(failure(describeNetError(err))));
    return () => socket.destroy();
  });
};
