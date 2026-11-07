import net from 'node:net';
import tls from 'node:tls';
import type { CertificateConfig } from '../../shared/api.ts';
import { daysUntil } from '../format.ts';
import { describeNetError, failure, runWithDeadline, type Checker } from './common.ts';
import { expiryMessage, inspectCertificate, shouldWarn } from './tls.ts';

export const checkCertificate: Checker<CertificateConfig> = (config, timeoutMs, signal) => {
  const startedAt = performance.now();
  return runWithDeadline(timeoutMs, signal, (finish) => {
    const socket = tls.connect({
      host: config.host,
      port: config.port,
      // SNI must not carry an IP address.
      servername: net.isIP(config.host) ? undefined : config.host,
      rejectUnauthorized: false,
    });

    socket.once('secureConnect', () => {
      const now = Date.now();
      const latencyMs = Math.round(performance.now() - startedAt);
      const { expiresAt, problem } = inspectCertificate(socket, config.host, now);
      if (problem) {
        finish(failure(problem, latencyMs, expiresAt));
        return;
      }
      const daysLeft = daysUntil(expiresAt as number, now);
      if (shouldWarn(expiresAt, config.warnDays, now)) {
        finish({ status: 'warn', latencyMs, message: expiryMessage(daysLeft), certExpiresAt: expiresAt });
        return;
      }
      finish({
        status: 'up',
        latencyMs,
        message: `Zertifikat gültig, noch ${daysLeft} ${daysLeft === 1 ? 'Tag' : 'Tage'}`,
        certExpiresAt: expiresAt,
      });
    });
    socket.once('error', (err) => finish(failure(describeNetError(err))));
    return () => socket.destroy();
  });
};
