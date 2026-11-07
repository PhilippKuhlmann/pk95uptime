import { promises as dns } from 'node:dns';
import type { DnsConfig, DnsRecordType } from '../../shared/api.ts';
import { clean } from '../format.ts';
import { failure, runWithDeadline, type Checker } from './common.ts';

async function query(resolver: dns.Resolver, host: string, type: DnsRecordType): Promise<string[]> {
  switch (type) {
    case 'A':
      return resolver.resolve4(host);
    case 'AAAA':
      return resolver.resolve6(host);
    case 'CNAME':
      return resolver.resolveCname(host);
    case 'NS':
      return resolver.resolveNs(host);
    case 'MX':
      return (await resolver.resolveMx(host)).map((record) => record.exchange);
    case 'TXT':
      return (await resolver.resolveTxt(host)).map((chunks) => chunks.join(''));
  }
}

function normalise(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '');
}

function describeDnsError(err: unknown, config: DnsConfig): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const host = clean(config.host, 100);
  switch (code) {
    case 'ENOTFOUND':
      return `Domain ${host} nicht gefunden`;
    case 'ENODATA':
      return `Kein ${config.recordType}-Eintrag für ${host}`;
    case 'ETIMEOUT':
      return 'Zeitüberschreitung bei der DNS-Abfrage';
    case 'ESERVFAIL':
      return 'DNS-Server meldet einen Fehler (SERVFAIL)';
    case 'EREFUSED':
      return 'DNS-Server verweigert die Abfrage';
    case 'ECONNREFUSED':
      return 'DNS-Server nicht erreichbar';
    case 'EBADNAME':
    case 'EBADQUERY':
      return 'Ungültiger Domainname';
    default:
      return `DNS-Fehler: ${clean(code ?? (err instanceof Error ? err.message : String(err)), 100)}`;
  }
}

export const checkDns: Checker<DnsConfig> = (config, timeoutMs, signal) => {
  const startedAt = performance.now();
  return runWithDeadline(timeoutMs, signal, (finish) => {
    const resolver = new dns.Resolver({ timeout: timeoutMs, tries: 1 });
    if (config.resolver) resolver.setServers([config.resolver]);

    query(resolver, config.host, config.recordType).then(
      (records) => {
        const latencyMs = Math.round(performance.now() - startedAt);
        const shown = clean(records.join(', '), 150);
        if (config.expected && !records.some((record) => normalise(record) === normalise(config.expected as string))) {
          finish(failure(`Erwartet „${clean(config.expected, 100)}“, erhalten „${shown}“`, latencyMs));
          return;
        }
        finish({
          status: 'up',
          latencyMs,
          message: `${config.recordType}-Eintrag: ${shown}`,
          certExpiresAt: null,
        });
      },
      (err: unknown) => finish(failure(describeDnsError(err, config))),
    );

    return () => resolver.cancel();
  });
};
