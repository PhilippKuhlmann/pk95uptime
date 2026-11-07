import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import tls from 'node:tls';
import { after, before, describe, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { CertificateConfig, DnsConfig, HttpConfig } from '../../shared/api.ts';
import { atEnd, listen, makeCa, makeLeaf, makeSelfSigned, type KeyPair, type TestCa } from '../test-helpers.ts';
import { checkCertificate } from './certificate.ts';
import { isValidHost } from './common.ts';
import { checkDns } from './dns.ts';
import { checkHttp, parseAcceptedStatus } from './http.ts';
import { runChecker } from './index.ts';
import { checkPing, parsePingLatency, pingArgs, pingCommand } from './ping.ts';
import { checkTcp } from './tcp.ts';

/** Containers often have no IPv6 at all, and that is not what these tests are about. */
const HAS_IPV6_LOOPBACK = Object.values(networkInterfaces()).some((addresses) => addresses?.some((address) => address.address === '::1'));

function listenOnIpv6Loopback(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '::1', () => resolve((server.address() as AddressInfo).port));
  });
}

function closeOnEnd(server: { close: (cb?: () => void) => unknown }): void {
  atEnd(() => new Promise<void>((resolve) => void server.close(() => resolve())));
}

/** A port that was just free and has nothing listening. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function httpConfig(url: string, overrides: Partial<HttpConfig> = {}): HttpConfig {
  return {
    type: 'http',
    url,
    method: 'GET',
    acceptedStatus: '200-299',
    followRedirects: true,
    ignoreTlsErrors: false,
    certWarnDays: 14,
    ...overrides,
  };
}

describe('http checker', () => {
  let base = '';
  const requests: { url: string; method: string; connection?: string }[] = [];

  before(async () => {
    const server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      requests.push({ url, method: req.method ?? '', connection: req.headers.connection });
      const redirect = /^\/hop\/(\d+)$/.exec(url);
      if (redirect) {
        const left = Number(redirect[1]);
        res.writeHead(302, { Location: left > 1 ? `/hop/${left - 1}` : '/ok' });
        res.end();
      } else if (url === '/ok') {
        res.end('Hallo Welt, alles gut');
      } else if (url === '/503') {
        res.statusCode = 503;
        res.end('kaputt');
      } else if (url === '/301') {
        res.writeHead(301, { Location: '/ok' });
        res.end();
      } else if (url === '/redirect-503') {
        res.writeHead(302, { Location: '/503' });
        res.end();
      } else if (url === '/no-location') {
        res.statusCode = 302;
        res.end();
      } else if (url === '/bad-scheme') {
        res.writeHead(302, { Location: 'ftp://localhost/file' });
        res.end();
      } else if (url === '/loop') {
        res.writeHead(302, { Location: '/loop' });
        res.end();
      } else if (url === '/big') {
        // The keyword sits past the 2 MB read limit.
        res.write(Buffer.alloc(2 * 1024 * 1024 + 1024, 'x'));
        res.end('NADEL');
      } else if (url === '/slow') {
        setTimeout(() => res.end('spät'), 2000);
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    base = `http://127.0.0.1:${await listen(server)}`;
    atEnd(() => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }));
  });

  test('200 inside the accepted range is up, with latency and a German message', async () => {
    const result = await checkHttp(httpConfig(`${base}/ok`), 2000);
    assert.equal(result.status, 'up');
    assert.equal(result.message, 'Statuscode 200');
    assert.equal(typeof result.latencyMs, 'number');
    assert.equal(result.certExpiresAt, null);
  });

  test('uses no keep-alive', async () => {
    requests.length = 0;
    await checkHttp(httpConfig(`${base}/ok`), 2000);
    assert.equal(requests[0]?.connection, 'close');
  });

  test('a status outside the range is down and names both values', async () => {
    const result = await checkHttp(httpConfig(`${base}/503`), 2000);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Statuscode 503, erwartet 200-299');
    assert.equal(typeof result.latencyMs, 'number');
  });

  test('acceptedStatus understands lists and ranges', async () => {
    const result = await checkHttp(httpConfig(`${base}/503`, { acceptedStatus: '200-299,503' }), 2000);
    assert.equal(result.status, 'up');
    const accepts = parseAcceptedStatus('200-204, 301') as (code: number) => boolean;
    assert.equal(accepts(204), true);
    assert.equal(accepts(205), false);
    assert.equal(accepts(301), true);
    assert.equal(parseAcceptedStatus('abc'), null);
    assert.equal(parseAcceptedStatus('299-200'), null);
    assert.equal(parseAcceptedStatus(''), null);
  });

  test('keyword: found is up, missing is down', async () => {
    assert.equal((await checkHttp(httpConfig(`${base}/ok`, { keyword: 'Welt' }), 2000)).status, 'up');
    const missing = await checkHttp(httpConfig(`${base}/ok`, { keyword: 'Mond' }), 2000);
    assert.equal(missing.status, 'down');
    assert.equal(missing.message, 'Stichwort „Mond“ nicht gefunden');
  });

  test('inverted keyword: present is down, absent is up', async () => {
    const present = await checkHttp(httpConfig(`${base}/ok`, { keyword: 'Welt', keywordInverted: true }), 2000);
    assert.equal(present.status, 'down');
    assert.equal(present.message, 'Stichwort „Welt“ gefunden');
    assert.equal((await checkHttp(httpConfig(`${base}/ok`, { keyword: 'Mond', keywordInverted: true }), 2000)).status, 'up');
  });

  test('the keyword is ignored for HEAD', async () => {
    const result = await checkHttp(httpConfig(`${base}/ok`, { method: 'HEAD', keyword: 'Mond' }), 2000);
    assert.equal(result.status, 'up');
    assert.equal(requests.at(-1)?.method, 'HEAD');
  });

  test('reads at most 2 MB of body', async () => {
    const result = await checkHttp(httpConfig(`${base}/big`, { keyword: 'NADEL' }), 5000);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Stichwort „NADEL“ nicht gefunden');
  });

  test('follows redirects to the final status', async () => {
    assert.equal((await checkHttp(httpConfig(`${base}/301`), 2000)).message, 'Statuscode 200');
    assert.equal((await checkHttp(httpConfig(`${base}/redirect-503`), 2000)).message, 'Statuscode 503, erwartet 200-299');
  });

  test('with followRedirects off the redirect status itself is judged', async () => {
    const result = await checkHttp(httpConfig(`${base}/301`, { followRedirects: false }), 2000);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Statuscode 301, erwartet 200-299');
    assert.equal((await checkHttp(httpConfig(`${base}/301`, { followRedirects: false, acceptedStatus: '301' }), 2000)).status, 'up');
  });

  test('allows exactly 5 redirects', async () => {
    assert.equal((await checkHttp(httpConfig(`${base}/hop/5`), 2000)).status, 'up');
    const tooMany = await checkHttp(httpConfig(`${base}/hop/6`), 2000);
    assert.equal(tooMany.status, 'down');
    assert.match(tooMany.message, /Zu viele Weiterleitungen/);
  });

  test('a redirect loop ends with a clear failure', async () => {
    const result = await checkHttp(httpConfig(`${base}/loop`), 2000);
    assert.equal(result.status, 'down');
    assert.match(result.message, /Zu viele Weiterleitungen/);
  });

  test('a redirect without a target, or to another protocol, is down', async () => {
    assert.match((await checkHttp(httpConfig(`${base}/no-location`), 2000)).message, /ohne Weiterleitungsziel/);
    assert.match((await checkHttp(httpConfig(`${base}/bad-scheme`), 2000)).message, /nicht unterstütztes Protokoll/);
  });

  test('a timeout names the limit', async () => {
    const result = await checkHttp(httpConfig(`${base}/slow`), 100);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Zeitüberschreitung nach 0.1 s');
  });

  test('a closed port is down, not an exception', async () => {
    const result = await checkHttp(httpConfig(`http://127.0.0.1:${await closedPort()}/`), 2000);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Verbindung abgelehnt');
  });

  test('a nonsense URL is down, not an exception', async () => {
    assert.equal((await checkHttp(httpConfig('kein url'), 500)).status, 'down');
  });

  test('aborting stops the check at once', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = checkHttp(httpConfig(`${base}/slow`), 10_000, controller.signal);
    setTimeout(() => controller.abort(), 20);
    const result = await pending;
    assert.equal(result.status, 'down');
    assert.ok(Date.now() - started < 1000);
  });
});

describe('TLS: http and certificate checkers', () => {
  let ca: TestCa;
  let valid = 0;
  let expiring = 0;
  let expired = 0;
  let wrongHost = 0;
  let selfSigned = 0;
  let unknownCa = 0;
  let previousCas: string[] = [];

  function tlsServer(pair: KeyPair): Promise<number> {
    const server = https.createServer(pair, (_req, res) => res.end('sicher'));
    closeOnEnd({
      close: (cb) => {
        server.closeAllConnections();
        server.close(cb);
      },
    });
    return listen(server);
  }

  const cert = (port: number, overrides: Partial<CertificateConfig> = {}): CertificateConfig => ({
    type: 'certificate',
    host: 'localhost',
    port,
    warnDays: 14,
    ...overrides,
  });

  before(async () => {
    ca = makeCa();
    // Trust the test CA for this process only, so the success path uses real verification.
    previousCas = tls.getCACertificates('default');
    tls.setDefaultCACertificates([ca.cert]);
    valid = await tlsServer(makeLeaf(ca, { days: 90 }));
    expiring = await tlsServer(makeLeaf(ca, { days: 5 }));
    expired = await tlsServer(makeLeaf(ca, { startDate: '20000101000000Z', endDate: '20010101000000Z' }));
    wrongHost = await tlsServer(makeLeaf(ca, { days: 90, altNames: 'DNS:example.org' }));
    selfSigned = await tlsServer(makeSelfSigned());
    unknownCa = await tlsServer(makeLeaf(makeCa(), { days: 90 }));
  });

  after(() => tls.setDefaultCACertificates(previousCas));

  test('certificate: valid chain, far from expiry, is up', async () => {
    const result = await checkCertificate(cert(valid), 2000);
    assert.equal(result.status, 'up');
    assert.match(result.message, /Zertifikat gültig, noch 89 Tage/);
    assert.ok((result.certExpiresAt as number) > Date.now() + 80 * 86_400_000);
  });

  test('certificate: expiry at or below warnDays is warn', async () => {
    const result = await checkCertificate(cert(expiring), 2000);
    assert.equal(result.status, 'warn');
    assert.equal(result.message, 'Zertifikat läuft in 4 Tagen ab');
    assert.ok((result.certExpiresAt as number) > Date.now());
  });

  test('certificate: warnDays 0 disables the warning', async () => {
    assert.equal((await checkCertificate(cert(expiring, { warnDays: 0 }), 2000)).status, 'up');
  });

  test('certificate: warnDays below the remaining days is still up', async () => {
    assert.equal((await checkCertificate(cert(expiring, { warnDays: 3 }), 2000)).status, 'up');
  });

  test('certificate: expired is down with a clear message and the date', async () => {
    const result = await checkCertificate(cert(expired), 2000);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Zertifikat ist abgelaufen');
    assert.equal(result.certExpiresAt, Date.UTC(2001, 0, 1));
  });

  test('certificate: wrong host is down', async () => {
    const result = await checkCertificate(cert(wrongHost), 2000);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Zertifikat ist nicht für localhost ausgestellt');
  });

  test('certificate: self-signed is down as untrusted', async () => {
    const result = await checkCertificate(cert(selfSigned), 2000);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Zertifikat ist nicht vertrauenswürdig');
    assert.ok(result.certExpiresAt);
  });

  test('certificate: unknown CA is down as untrusted', async () => {
    const result = await checkCertificate(cert(unknownCa), 2000);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Zertifikat ist nicht vertrauenswürdig');
  });

  test('certificate: closed port is down', async () => {
    const result = await checkCertificate(cert(await closedPort()), 2000);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Verbindung abgelehnt');
  });

  test('certificate: a server that never handshakes times out', async () => {
    const silent = net.createServer(() => {});
    const port = await listen(silent);
    atEnd(() => silent.close());
    const result = await checkCertificate(cert(port), 100);
    assert.equal(result.status, 'down');
    assert.match(result.message, /Zeitüberschreitung/);
  });

  test('http: valid certificate reports its expiry date', async () => {
    const result = await checkHttp(httpConfig(`https://localhost:${valid}/`), 2000);
    assert.equal(result.status, 'up');
    assert.ok((result.certExpiresAt as number) > Date.now());
  });

  test('http: expiring certificate is warn', async () => {
    const result = await checkHttp(httpConfig(`https://localhost:${expiring}/`), 2000);
    assert.equal(result.status, 'warn');
    assert.match(result.message, /Statuscode 200, Zertifikat läuft in 4 Tagen ab/);
  });

  test('http: certWarnDays 0 disables the warning', async () => {
    assert.equal((await checkHttp(httpConfig(`https://localhost:${expiring}/`, { certWarnDays: 0 }), 2000)).status, 'up');
  });

  for (const [label, port, message] of [
    ['self-signed', () => selfSigned, 'Zertifikat ist nicht vertrauenswürdig'],
    ['expired', () => expired, 'Zertifikat ist abgelaufen'],
    ['wrong host', () => wrongHost, 'Zertifikat ist nicht für localhost ausgestellt'],
  ] as const) {
    test(`http: ${label} certificate is down`, async () => {
      const result = await checkHttp(httpConfig(`https://localhost:${port()}/`), 2000);
      assert.equal(result.status, 'down');
      assert.equal(result.message, message);
      assert.ok(result.certExpiresAt);
    });
  }

  test('http: ignoreTlsErrors accepts an invalid certificate and still reads the date', async () => {
    const result = await checkHttp(httpConfig(`https://localhost:${selfSigned}/`, { ignoreTlsErrors: true, certWarnDays: 0 }), 2000);
    assert.equal(result.status, 'up');
    assert.ok((result.certExpiresAt as number) > Date.now());
  });

  test('http: ignoreTlsErrors with an expired certificate warns instead of failing', async () => {
    const result = await checkHttp(httpConfig(`https://localhost:${expired}/`, { ignoreTlsErrors: true }), 2000);
    assert.equal(result.status, 'warn');
    assert.match(result.message, /abgelaufen/);
  });
});

describe('tcp checker', () => {
  test('an open port is up with a latency', async () => {
    const server = net.createServer((socket) => socket.end());
    const port = await listen(server);
    closeOnEnd(server);
    const result = await checkTcp({ type: 'tcp', host: '127.0.0.1', port }, 2000);
    assert.equal(result.status, 'up');
    assert.equal(typeof result.latencyMs, 'number');
  });

  test('a closed port is down', async () => {
    const result = await checkTcp({ type: 'tcp', host: '127.0.0.1', port: await closedPort() }, 2000);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Verbindung abgelehnt');
    assert.equal(result.latencyMs, null);
  });

  test('an already aborted signal returns at once', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await checkTcp({ type: 'tcp', host: '127.0.0.1', port: 1 }, 2000, controller.signal);
    assert.equal(result.status, 'down');
  });
});

describe('dns checker', () => {
  type Answer = { rcode?: number; silent?: boolean; a?: string[] };
  const zone = new Map<string, Answer>([
    ['ok.test', { a: ['192.0.2.7', '192.0.2.8'] }],
    ['nx.test', { rcode: 3 }],
    ['fail.test', { rcode: 2 }],
    ['silent.test', { silent: true }],
    ['empty.test', { a: [] }],
  ]);
  let resolver = '';

  before(async () => {
    const socket = dgram.createSocket('udp4');
    socket.on('message', (query, remote) => {
      // Question name: length-prefixed labels from offset 12, up to a zero byte.
      const labels: string[] = [];
      let offset = 12;
      while (query[offset] !== 0) {
        const length = query[offset] as number;
        labels.push(query.subarray(offset + 1, offset + 1 + length).toString());
        offset += length + 1;
      }
      const questionEnd = offset + 5;
      const answer = zone.get(labels.join('.')) ?? { rcode: 3 };
      if (answer.silent) return;

      const records = (answer.a ?? []).map((ip) =>
        Buffer.concat([
          Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4]),
          Buffer.from(ip.split('.').map(Number)),
        ]),
      );
      const header = Buffer.alloc(12);
      query.copy(header, 0, 0, 2);
      header.writeUInt16BE(0x8180 | (answer.rcode ?? 0), 2);
      header.writeUInt16BE(1, 4);
      header.writeUInt16BE(records.length, 6);
      const question = query.subarray(12, questionEnd);
      socket.send(Buffer.concat([header, question, ...records]), remote.port, remote.address);
    });
    await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
    resolver = `127.0.0.1:${(socket.address() as AddressInfo).port}`;
    atEnd(() => new Promise<void>((resolve) => socket.close(() => resolve())));
  });

  const dns = (host: string, overrides: Partial<DnsConfig> = {}): DnsConfig => ({ type: 'dns', host, recordType: 'A', resolver, ...overrides });

  test('resolves a record through the given resolver', async () => {
    const result = await checkDns(dns('ok.test'), 2000);
    assert.equal(result.status, 'up');
    assert.equal(result.message, 'A-Eintrag: 192.0.2.7, 192.0.2.8');
  });

  test('expected matches any returned record', async () => {
    assert.equal((await checkDns(dns('ok.test', { expected: '192.0.2.8' }), 2000)).status, 'up');
  });

  test('expected mismatch is down and shows both values', async () => {
    const result = await checkDns(dns('ok.test', { expected: '192.0.2.9' }), 2000);
    assert.equal(result.status, 'down');
    assert.match(result.message, /Erwartet „192\.0\.2\.9“, erhalten „192\.0\.2\.7, 192\.0\.2\.8“/);
  });

  test('NXDOMAIN is down', async () => {
    const result = await checkDns(dns('nx.test'), 2000);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Domain nx.test nicht gefunden');
  });

  test('SERVFAIL is down', async () => {
    const result = await checkDns(dns('fail.test'), 2000);
    assert.equal(result.status, 'down');
    assert.match(result.message, /SERVFAIL/);
  });

  test('an empty answer is down', async () => {
    const result = await checkDns(dns('empty.test'), 2000);
    assert.equal(result.status, 'down');
    assert.equal(result.message, 'Kein A-Eintrag für empty.test');
  });

  test('a silent resolver runs into the timeout', async () => {
    const result = await checkDns(dns('silent.test'), 150);
    assert.equal(result.status, 'down');
    assert.match(result.message, /Zeitüberschreitung/);
  });

  test('an invalid resolver address is down, not an exception', async () => {
    const result = await runChecker(dns('ok.test', { resolver: 'nicht-gueltig' }), 500);
    assert.equal(result.status, 'down');
  });
});

describe('ping checker', () => {
  test('-W is milliseconds on macOS and seconds on Linux', () => {
    assert.deepEqual(pingArgs('h', 10_000, 'darwin'), ['-n', '-c', '1', '-W', '10000', 'h']);
    assert.deepEqual(pingArgs('h', 10_000, 'linux'), ['-n', '-c', '1', '-W', '10', 'h']);
    assert.deepEqual(pingArgs('h', 1500, 'linux'), ['-n', '-c', '1', '-W', '2', 'h']);
  });

  test('reads the latency from time=', () => {
    assert.equal(parsePingLatency('64 bytes from 127.0.0.1: icmp_seq=0 ttl=64 time=12.6 ms'), 13);
    assert.equal(parsePingLatency('time<1 ms'), 1);
    assert.equal(parsePingLatency('keine Zeit'), null);
  });

  test('rejects hosts that could be read as options, without running anything', async () => {
    for (const host of ['-f', '--help', '-c 1000', 'a;rm -rf', 'a b', '$(id)', '', '-oProxyCommand=id', '-::1', '_a b', '::g', ':::', 'a:b', '1.2.3.4:80', '[::1]']) {
      assert.equal(isValidHost(host), false, host);
      const result = await checkPing({ type: 'ping', host }, 500);
      assert.equal(result.status, 'down');
      assert.equal(result.message, 'Ungültiger Hostname');
    }
  });

  test('accepts ordinary hosts and addresses', () => {
    for (const host of ['example.com', 'a', '127.0.0.1', '2001:db8::1', 'my-host.local', '_dmarc.example.com', '_acme-challenge.example.com', 'selector._domainkey.example.com', '::1', '::', '::ffff:192.0.2.1']) {
      assert.equal(isValidHost(host), true, host);
    }
  });

  test('uses the right program for an IPv6 address on each platform', () => {
    assert.equal(pingCommand('::1', 'linux'), 'ping');
    assert.deepEqual(pingArgs('::1', 10_000, 'linux'), ['-n', '-c', '1', '-W', '10', '::1']);
    assert.equal(pingCommand('::1', 'darwin'), 'ping6');
    assert.deepEqual(pingArgs('::1', 10_000, 'darwin'), ['-n', '-c', '1', '::1']);
    assert.equal(pingCommand('example.com', 'darwin'), 'ping');
    assert.equal(pingCommand('127.0.0.1', 'darwin'), 'ping');
  });

  test('pings the IPv6 loopback address', { skip: !HAS_IPV6_LOOPBACK }, async () => {
    const result = await checkPing({ type: 'ping', host: '::1' }, 3000);
    assert.equal(result.status, 'up', result.message);
  });

  test('tcp reaches an IPv6 address', { skip: !HAS_IPV6_LOOPBACK }, async () => {
    const server = net.createServer((socket) => socket.end());
    const port = await listenOnIpv6Loopback(server);
    closeOnEnd(server);
    const result = await checkTcp({ type: 'tcp', host: '::1', port }, 2000);
    assert.equal(result.status, 'up', result.message);
  });

  test('certificate reads an IPv6 address, and judges it by its IP entry', { skip: !HAS_IPV6_LOOPBACK }, async () => {
    const pair = makeSelfSigned('IP:0:0:0:0:0:0:0:1');
    const server = tls.createServer(pair, (socket) => socket.end());
    const port = await listenOnIpv6Loopback(server);
    closeOnEnd(server);
    const result = await checkCertificate({ type: 'certificate', host: '::1', port, warnDays: 14 }, 3000);
    // Self-signed, so it must get past the host check and stop at the trust check.
    assert.equal(result.status, 'down');
    assert.match(result.message, /nicht vertrauenswürdig/);
    assert.ok(result.certExpiresAt);
  });

  test('pings the loopback address', async () => {
    const result = await checkPing({ type: 'ping', host: '127.0.0.1' }, 3000);
    assert.equal(result.status, 'up', result.message);
    assert.equal(typeof result.latencyMs, 'number');
  });
});

describe('dispatcher', () => {
  test('a push config never reaches a checker and never throws', async () => {
    const result = await runChecker({ type: 'push', graceSeconds: 10 }, 100);
    assert.equal(result.status, 'down');
  });
});
