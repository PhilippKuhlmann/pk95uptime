import type { MonitorConfig } from '../../shared/api.ts';
import { checkCertificate } from './certificate.ts';
import { describeNetError, failure, type Checker } from './common.ts';
import { checkDns } from './dns.ts';
import { checkHttp } from './http.ts';
import { checkPing } from './ping.ts';
import { checkTcp } from './tcp.ts';

/** Dispatches on the monitor type. Push monitors are passive and never reach a checker. */
export const runChecker: Checker<MonitorConfig> = async (config, timeoutMs, signal) => {
  try {
    switch (config.type) {
      case 'http':
        return await checkHttp(config, timeoutMs, signal);
      case 'tcp':
        return await checkTcp(config, timeoutMs, signal);
      case 'ping':
        return await checkPing(config, timeoutMs, signal);
      case 'dns':
        return await checkDns(config, timeoutMs, signal);
      case 'certificate':
        return await checkCertificate(config, timeoutMs, signal);
      case 'push':
        return failure('Push-Monitore werden nicht aktiv geprüft');
    }
  } catch (err) {
    return failure(describeNetError(err));
  }
};
