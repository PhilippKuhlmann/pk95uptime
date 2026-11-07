import assert from 'node:assert/strict';
import http from 'node:http';
import { before, beforeEach, describe, test } from 'node:test';
import type { Channel, ChannelConfig, ChannelInput, MonitorConfig } from '../../shared/api.ts';
import { ChannelStore, ChannelValidationError } from '../channels.ts';
import { openDatabase } from '../db.ts';
import { formatDuration } from '../format.ts';
import type { MonitorRow } from '../monitors.ts';
import { atEnd, listen, sleep, tempDir, waitFor } from '../test-helpers.ts';
import { Notifier } from './index.ts';
import { alertMessage } from './messages.ts';
import { scrubError, secretsOf } from './scrub.ts';
import { escapeSlack, escapeTelegramHtml, isDiscordWebhook, isSlackWebhook, stripLineBreaks, type MailOptions, type MailTransport } from './senders.ts';

const BOT_TOKEN = '123456789:AAEhBOsecretsecretsecretsecretXYZ';
const DISCORD_URL = 'https://discord.com/api/webhooks/1234567890/discordSecretTokenValue123456';
const SLACK_URL = 'https://hooks.slack.com/services/T000/B000/slackSecretTokenValue123456';
const SMTP_PASSWORD = 'smtp-passwort-geheim';

type Received = { path: string; body: any };
const received: Received[] = [];
/** Scripted answers from the fake endpoint: status plus optional body. Empty means 200. */
let script: { status: number; body?: string }[] = [];
let port = 0;

before(async () => {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ path: req.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString() || 'null') });
      const answer = script.shift() ?? { status: 200 };
      res.statusCode = answer.status;
      res.end(answer.body ?? '{}');
    });
  });
  port = await listen(server);
  atEnd(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
});

beforeEach(() => {
  received.length = 0;
  script = [];
});

/** Sends the real request, with the host swapped for the fake endpoint. */
const rewritingFetch: typeof fetch = (input, init) => {
  const url = new URL(String(input));
  return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
};

function fixture(options: { backoffMs?: number[]; transport?: MailTransport; mailOptions?: MailOptions[] } = {}) {
  const db = openDatabase(tempDir());
  atEnd(() => db.close());
  const channels = new ChannelStore(db);
  const notifier = new Notifier({
    channels,
    backoffMs: options.backoffMs ?? [1, 1],
    deps: {
      fetch: rewritingFetch,
      createMailTransport: (mail) => {
        options.mailOptions?.push(mail);
        return options.transport as MailTransport;
      },
    },
  });
  const add = (config: ChannelConfig): Channel =>
    channels.create({ name: 'Kanal', enabled: true, defaultForNewMonitors: false, config }, Date.now());
  return { channels, notifier, add, db };
}

const TELEGRAM: ChannelConfig = { type: 'telegram', botToken: BOT_TOKEN, chatId: '42' };
const MESSAGE = { text: 'Hallo <b>& Welt</b>', subject: 'Betreff' };

describe('senders', () => {
  test('telegram uses sendMessage with parse_mode HTML and escaped text', async () => {
    const { notifier, add, channels } = fixture();
    const channel = channels.getStored(add(TELEGRAM).id)!;
    notifier.dispatch([channel], MESSAGE);
    await waitFor(() => received.length === 1);
    assert.equal(received[0]?.path, `/bot${BOT_TOKEN}/sendMessage`);
    assert.equal(received[0]?.body.parse_mode, 'HTML');
    assert.equal(received[0]?.body.chat_id, '42');
    assert.equal(received[0]?.body.text, 'Hallo &lt;b&gt;&amp; Welt&lt;/b&gt;');
    await waitFor(() => channels.get(channel.id)?.lastSuccessAt !== null);
  });

  test('discord disables all mentions', async () => {
    const { notifier, add, channels } = fixture();
    notifier.dispatch([channels.getStored(add({ type: 'discord', webhookUrl: DISCORD_URL }).id)!], { text: '@everyone kaputt', subject: '' });
    await waitFor(() => received.length === 1);
    assert.deepEqual(received[0]?.body, { content: '@everyone kaputt', allowed_mentions: { parse: [] } });
    assert.equal(received[0]?.path, new URL(DISCORD_URL).pathname);
  });

  test('slack escapes its control characters', async () => {
    const { notifier, add, channels } = fixture();
    notifier.dispatch([channels.getStored(add({ type: 'slack', webhookUrl: SLACK_URL }).id)!], { text: '<!channel> a & b', subject: '' });
    await waitFor(() => received.length === 1);
    assert.deepEqual(received[0]?.body, { text: '&lt;!channel&gt; a &amp; b' });
  });

  test('email: secure false requires TLS, and line breaks cannot inject headers', async () => {
    const sent: any[] = [];
    let closed = false;
    const mailOptions: MailOptions[] = [];
    const transport: MailTransport = {
      sendMail: async (message) => void sent.push(message),
      close: () => {
        closed = true;
      },
    };
    const { notifier, add, channels } = fixture({ transport, mailOptions });
    const channel = channels.getStored(
      add({ type: 'email', host: 'smtp.example.org', port: 587, secure: false, username: 'user', password: SMTP_PASSWORD, from: 'a@example.org', to: 'b@example.org' }).id,
    )!;
    const error = await notifier.sendTest(channel, { text: 'Text', subject: 'Betreff\r\nBcc: boese@example.org' });
    assert.equal(error, null);
    assert.equal(mailOptions[0]?.secure, false);
    assert.equal(mailOptions[0]?.requireTLS, true);
    assert.deepEqual(mailOptions[0]?.auth, { user: 'user', pass: SMTP_PASSWORD });
    assert.equal(sent[0].subject, 'Betreff Bcc: boese@example.org');
    assert.equal(closed, true);
  });

  test('email: secure true uses implicit TLS without requireTLS, no auth without a username', async () => {
    const mailOptions: MailOptions[] = [];
    const transport: MailTransport = { sendMail: async () => undefined, close: () => {} };
    const { notifier, add, channels } = fixture({ transport, mailOptions });
    const channel = channels.getStored(add({ type: 'email', host: 'smtp.example.org', port: 465, secure: true, from: 'a@example.org', to: 'b@example.org' }).id)!;
    await notifier.sendTest(channel, MESSAGE);
    assert.equal(mailOptions[0]?.secure, true);
    assert.equal(mailOptions[0]?.requireTLS, false);
    assert.equal(mailOptions[0]?.auth, undefined);
  });

  test('escape and strip helpers', () => {
    assert.equal(escapeTelegramHtml('<a>&'), '&lt;a&gt;&amp;');
    assert.equal(escapeSlack('<a>&'), '&lt;a&gt;&amp;');
    assert.equal(stripLineBreaks('a\r\nb\nc d'), 'a b c d');
  });

  test('only the official webhook hosts pass', () => {
    assert.equal(isDiscordWebhook(DISCORD_URL), true);
    assert.equal(isDiscordWebhook('https://discordapp.com/api/webhooks/1/x'), true);
    for (const bad of [
      'http://discord.com/api/webhooks/1/x',
      'https://evil.example/api/webhooks/1/x',
      'https://discord.com.evil.example/api/webhooks/1/x',
      'https://discord.com@evil.example/api/webhooks/1/x',
      'https://discord.com/other/1/x',
      'https://discord.com/api/webhooks/',
      'https://discord.com:8443/api/webhooks/1/x',
      'kein url',
    ]) {
      assert.equal(isDiscordWebhook(bad), false, bad);
    }
    assert.equal(isSlackWebhook(SLACK_URL), true);
    assert.equal(isSlackWebhook('https://hooks.slack.com.evil.example/services/x'), false);
    assert.equal(isSlackWebhook('http://hooks.slack.com/services/x'), false);
  });
});

describe('delivery', () => {
  test('dispatch returns immediately, so a slow channel cannot hold up a check', async () => {
    const { notifier, add, channels } = fixture();
    const started = performance.now();
    notifier.dispatch([channels.getStored(add(TELEGRAM).id)!], MESSAGE);
    assert.ok(performance.now() - started < 20);
    assert.equal(received.length, 0);
    await waitFor(() => received.length === 1);
  });

  test('retries up to 3 attempts, then succeeds and records the success', async () => {
    script = [{ status: 500 }, { status: 502 }];
    const { notifier, add, channels } = fixture();
    const channel = add(TELEGRAM);
    notifier.dispatch([channels.getStored(channel.id)!], MESSAGE);
    await waitFor(() => channels.get(channel.id)?.lastSuccessAt !== null);
    assert.equal(received.length, 3);
    assert.equal(channels.get(channel.id)?.lastError, null);
  });

  test('gives up after 3 attempts and records the error', async () => {
    script = [{ status: 500 }, { status: 500 }, { status: 500 }, { status: 200 }];
    const { notifier, add, channels } = fixture();
    const channel = add(TELEGRAM);
    notifier.dispatch([channels.getStored(channel.id)!], MESSAGE);
    await waitFor(() => channels.get(channel.id)?.lastError !== null);
    assert.equal(received.length, 3);
    assert.match(channels.get(channel.id)?.lastError ?? '', /HTTP 500/);
    assert.ok(channels.get(channel.id)?.lastErrorAt);
  });

  test('a rejected request (401) is not retried', async () => {
    script = [{ status: 401, body: '{"description":"Unauthorized"}' }];
    const { notifier, add, channels } = fixture();
    const channel = add(TELEGRAM);
    notifier.dispatch([channels.getStored(channel.id)!], MESSAGE);
    await waitFor(() => channels.get(channel.id)?.lastError !== null);
    await sleep(20);
    assert.equal(received.length, 1);
  });

  test('429 is retried', async () => {
    script = [{ status: 429 }];
    const { notifier, add, channels } = fixture();
    const channel = add(TELEGRAM);
    notifier.dispatch([channels.getStored(channel.id)!], MESSAGE);
    await waitFor(() => channels.get(channel.id)?.lastSuccessAt !== null);
    assert.equal(received.length, 2);
  });

  test('a later success clears the visible error', async () => {
    script = [{ status: 401 }];
    const { notifier, add, channels } = fixture();
    const channel = add(TELEGRAM);
    assert.ok(await notifier.sendTest(channels.getStored(channel.id)!, MESSAGE));
    assert.ok(channels.get(channel.id)?.lastError);
    assert.equal(await notifier.sendTest(channels.getStored(channel.id)!, MESSAGE), null);
    assert.equal(channels.get(channel.id)?.lastError, null);
  });

  test('messages to one channel keep their order, even with a retry in between', async () => {
    script = [{ status: 500 }];
    const { notifier, add, channels } = fixture();
    const channel = channels.getStored(add(TELEGRAM).id)!;
    notifier.dispatch([channel], { text: 'eins', subject: '' });
    notifier.dispatch([channel], { text: 'zwei', subject: '' });
    await waitFor(() => received.length === 3);
    assert.deepEqual(received.map((item) => item.body.text), ['eins', 'eins', 'zwei']);
  });

  test('an unreachable endpoint is recorded, not swallowed', async () => {
    const db = openDatabase(tempDir());
    atEnd(() => db.close());
    const channels = new ChannelStore(db);
    const closed = http.createServer();
    const closedPort = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));
    const notifier = new Notifier({
      channels,
      backoffMs: [],
      deps: { fetch: () => fetch(`http://127.0.0.1:${closedPort}/`) },
    });
    const channel = channels.create({ name: 'k', enabled: true, defaultForNewMonitors: false, config: TELEGRAM }, Date.now());
    notifier.dispatch([channels.getStored(channel.id)!], MESSAGE);
    await waitFor(() => channels.get(channel.id)?.lastError !== null);
    assert.equal(channels.get(channel.id)?.lastError, 'Telegram nicht erreichbar: Verbindung abgelehnt');
  });

  /** What ends up in lastError when fetch itself fails with `error`. */
  async function lastErrorFor(error: unknown, config: ChannelConfig = TELEGRAM): Promise<string> {
    const db = openDatabase(tempDir());
    atEnd(() => db.close());
    const channels = new ChannelStore(db);
    const notifier = new Notifier({ channels, backoffMs: [], deps: { fetch: () => Promise.reject(error) } });
    const channel = channels.create({ name: 'k', enabled: true, defaultForNewMonitors: false, config }, Date.now());
    const returned = await notifier.sendTest(channels.getStored(channel.id)!, MESSAGE);
    const stored = channels.get(channel.id)?.lastError ?? '';
    assert.equal(returned, stored);
    return stored;
  }

  const fetchFailed = (cause: object): TypeError => Object.assign(new TypeError('fetch failed'), { cause });

  test('network failures reach lastError as short German text', async () => {
    const cases: [object, string][] = [
      [Object.assign(new Error('connect ECONNREFUSED 149.154.167.220:443'), { code: 'ECONNREFUSED' }), 'Verbindung abgelehnt'],
      [Object.assign(new Error('getaddrinfo ENOTFOUND api.telegram.org'), { code: 'ENOTFOUND' }), 'Host nicht gefunden'],
      [Object.assign(new Error('getaddrinfo EAI_AGAIN api.telegram.org'), { code: 'EAI_AGAIN' }), 'Namensauflösung vorübergehend fehlgeschlagen'],
      [Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), 'Verbindung vom Gegenüber zurückgesetzt'],
      [Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }), 'Zeitüberschreitung beim Verbindungsaufbau'],
      [Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }), 'Zertifikat ist abgelaufen'],
      [Object.assign(new AggregateError([]), { errors: [{ code: 'EHOSTUNREACH' }] }), 'Host nicht erreichbar'],
      [new Error('unexpected redirect'), 'Unerwartete Weiterleitung'],
      [Object.assign(new Error('something odd happened'), { code: 'ESOMETHINGODD' }), 'Netzwerkfehler (ESOMETHINGODD)'],
      [new Error('something odd happened'), 'Netzwerkfehler'],
    ];
    for (const [cause, text] of cases) {
      assert.equal(await lastErrorFor(fetchFailed(cause)), `Telegram nicht erreichbar: ${text}`);
    }
    assert.equal(await lastErrorFor(new DOMException('aborted', 'TimeoutError')), 'Telegram nicht erreichbar: Zeitüberschreitung');
  });

  test('a redirect from a real server is named, and the URL stays out', async () => {
    const redirecting = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/' });
      res.end();
    });
    const redirectPort = await listen(redirecting);
    atEnd(() => new Promise((resolve) => {
      redirecting.closeAllConnections();
      redirecting.close(resolve);
    }));
    const db = openDatabase(tempDir());
    atEnd(() => db.close());
    const channels = new ChannelStore(db);
    const notifier = new Notifier({
      channels,
      backoffMs: [],
      deps: { fetch: (_url, init) => fetch(`http://127.0.0.1:${redirectPort}/`, init) },
    });
    const channel = channels.create({ name: 'k', enabled: true, defaultForNewMonitors: false, config: TELEGRAM }, Date.now());
    const error = await notifier.sendTest(channels.getStored(channel.id)!, MESSAGE);
    assert.equal(error, 'Telegram nicht erreichbar: Unerwartete Weiterleitung');
  });

  test('a code that is really free text does not get through', async () => {
    const text = await lastErrorFor(fetchFailed({ code: `kaputt ${BOT_TOKEN}`, message: `fehler ${BOT_TOKEN}` }));
    assert.equal(text, 'Telegram nicht erreichbar: Netzwerkfehler');
  });

  test('a raw network message that quotes a secret is not stored, not even masked', async () => {
    const text = await lastErrorFor(new TypeError(`Failed to parse URL from https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`));
    assert.equal(text, 'Telegram nicht erreichbar: Netzwerkfehler');
    const discord = await lastErrorFor(fetchFailed(new Error(`connect ECONNREFUSED ${DISCORD_URL}`)), { type: 'discord', webhookUrl: DISCORD_URL });
    assert.equal(discord, 'Discord nicht erreichbar: Netzwerkfehler');
  });

  test('mail failures reach lastError as short German text, without the raw message', async () => {
    const cases: [Error, string][] = [
      [Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:587'), { code: 'ESOCKET', originalCode: 'ECONNREFUSED' }), 'Verbindung abgelehnt'],
      [Object.assign(new Error('getaddrinfo ENOTFOUND smtp.example.org'), { code: 'EDNS', originalCode: 'ENOTFOUND' }), 'Host nicht gefunden'],
      [Object.assign(new Error('Greeting never received'), { code: 'ETIMEDOUT' }), 'Zeitüberschreitung beim Verbindungsaufbau'],
      [Object.assign(new Error('wrong version number'), { code: 'ESOCKET', originalCode: 'ERR_SSL_WRONG_VERSION_NUMBER' }), 'TLS-Verbindung fehlgeschlagen'],
      [Object.assign(new Error('Error upgrading connection with STARTTLS'), { code: 'ETLS' }), 'TLS-Verbindung zum Mailserver fehlgeschlagen'],
      [Object.assign(new Error('Connection closed unexpectedly'), { code: 'ECONNECTION' }), 'Verbindung zum Mailserver fehlgeschlagen'],
      [Object.assign(new Error(`Invalid login: 535 ${SMTP_PASSWORD}`), { code: 'EAUTH', responseCode: 535 }), 'Anmeldung am Mailserver abgelehnt (SMTP 535)'],
      [Object.assign(new Error('Message failed: 550 rejected'), { code: 'EENVELOPE', responseCode: 550 }), 'Absender oder Empfänger abgelehnt (SMTP 550)'],
      [Object.assign(new Error('mailbox busy'), { responseCode: 452 }), 'Mailserver lehnt ab (SMTP 452)'],
      [new Error('etwas Unbekanntes'), 'Versand fehlgeschlagen'],
    ];
    for (const [thrown, text] of cases) {
      const transport: MailTransport = {
        sendMail: () => Promise.reject(thrown),
        close: () => {},
      };
      const { notifier, add, channels } = fixture({ transport, backoffMs: [] });
      const channel = add({ type: 'email', host: 'smtp.example.org', port: 587, secure: false, username: 'u', password: SMTP_PASSWORD, from: 'a@b.de', to: 'c@d.de' });
      await notifier.sendTest(channels.getStored(channel.id)!, MESSAGE);
      assert.equal(channels.get(channel.id)?.lastError, `E-Mail nicht zugestellt: ${text}`);
    }
  });

  test('an unexpected error stays out of lastError and reaches the log scrubbed', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const db = openDatabase(tempDir());
    atEnd(() => db.close());
    const channels = new ChannelStore(db);
    const notifier = new Notifier({
      channels,
      backoffMs: [],
      deps: {
        createMailTransport: () => {
          throw new Error(`transport kaputt, Passwort ${SMTP_PASSWORD}`);
        },
      },
    });
    const channel = channels.create(
      { name: 'k', enabled: true, defaultForNewMonitors: false, config: { type: 'email', host: 'smtp.example.org', port: 587, secure: false, username: 'u', password: SMTP_PASSWORD, from: 'a@b.de', to: 'c@d.de' } },
      Date.now(),
    );
    const error = await notifier.sendTest(channels.getStored(channel.id)!, MESSAGE);
    assert.equal(error, 'Versand fehlgeschlagen, Details stehen im Server-Log');
    const logged = warn.mock.calls.map((call) => String(call.arguments[0])).join('\n');
    assert.match(logged, /transport kaputt/);
    assert.ok(!logged.includes(SMTP_PASSWORD));
  });

  test('drain waits for deliveries in progress', async () => {
    const { notifier, add, channels } = fixture();
    const channel = add(TELEGRAM);
    notifier.dispatch([channels.getStored(channel.id)!], MESSAGE);
    await notifier.drain(2000);
    assert.ok(channels.get(channel.id)?.lastSuccessAt);
  });
});

describe('secrets never leave through errors', () => {
  test('telegram: an upstream error that echoes the token is scrubbed', async () => {
    script = [{ status: 401, body: `Fehler bei https://api.telegram.org/bot${BOT_TOKEN}/sendMessage, Token ${BOT_TOKEN}` }];
    const { notifier, add, channels } = fixture({ backoffMs: [] });
    const channel = add(TELEGRAM);
    const error = await notifier.sendTest(channels.getStored(channel.id)!, MESSAGE);
    const stored = channels.get(channel.id)?.lastError ?? '';
    assert.ok(stored.includes('HTTP 401'));
    for (const text of [error ?? '', stored]) {
      assert.ok(!text.includes(BOT_TOKEN), text);
      assert.ok(!text.includes(BOT_TOKEN.split(':')[1] as string), text);
    }
  });

  test('discord: an upstream error that echoes the URL or its token is scrubbed', async () => {
    const tokenPart = DISCORD_URL.split('/').pop() as string;
    script = [{ status: 404, body: `Unbekannter Webhook ${DISCORD_URL} (${tokenPart})` }];
    const { notifier, add, channels } = fixture({ backoffMs: [] });
    const channel = add({ type: 'discord', webhookUrl: DISCORD_URL });
    await notifier.sendTest(channels.getStored(channel.id)!, MESSAGE);
    const stored = channels.get(channel.id)?.lastError ?? '';
    assert.ok(stored.length > 0);
    assert.ok(!stored.includes(tokenPart), stored);
    assert.ok(!stored.includes('webhooks/1234567890'), stored);
  });

  test('slack: an upstream error that echoes the URL is scrubbed', async () => {
    script = [{ status: 403, body: `invalid ${SLACK_URL}` }];
    const { notifier, add, channels } = fixture({ backoffMs: [] });
    const channel = add({ type: 'slack', webhookUrl: SLACK_URL });
    await notifier.sendTest(channels.getStored(channel.id)!, MESSAGE);
    assert.ok(!(channels.get(channel.id)?.lastError ?? '').includes('slackSecretTokenValue'));
  });

  test('email: a server error that quotes the password is scrubbed', async () => {
    const transport: MailTransport = {
      sendMail: async () => {
        throw Object.assign(new Error(`535 Login mit ${SMTP_PASSWORD} abgelehnt`), { responseCode: 535 });
      },
      close: () => {},
    };
    const { notifier, add, channels } = fixture({ transport, backoffMs: [] });
    const channel = add({ type: 'email', host: 'smtp.example.org', port: 587, secure: false, username: 'u', password: SMTP_PASSWORD, from: 'a@b.de', to: 'c@d.de' });
    const error = await notifier.sendTest(channels.getStored(channel.id)!, MESSAGE);
    assert.ok(error?.includes('535'));
    assert.ok(!error?.includes(SMTP_PASSWORD));
    assert.ok(!(channels.get(channel.id)?.lastError ?? '').includes(SMTP_PASSWORD));
  });

  test('scrubError masks encoded values and look-alikes, and limits the length', () => {
    const secret = 'a b/c+d';
    assert.ok(!scrubError(`x ${encodeURIComponent(secret)} y`, [secret]).includes(encodeURIComponent(secret)));
    assert.ok(!scrubError(`bot${BOT_TOKEN}`, []).includes('secretsecret'));
    assert.ok(!scrubError(`siehe ${DISCORD_URL}`, []).includes('discordSecret'));
    assert.ok(!scrubError(`siehe ${SLACK_URL}`, []).includes('slackSecret'));
    assert.ok(scrubError('x'.repeat(5000), []).length <= 300);
  });

  test('secretsOf covers every channel type', () => {
    assert.ok(secretsOf(TELEGRAM).includes(BOT_TOKEN));
    assert.ok(secretsOf({ type: 'discord', webhookUrl: DISCORD_URL }).includes(DISCORD_URL));
    assert.ok(secretsOf({ type: 'slack', webhookUrl: SLACK_URL }).includes(SLACK_URL));
    assert.ok(secretsOf({ type: 'email', host: 'h', port: 1, secure: true, password: 'p', from: 'f', to: 't' }).includes('p'));
  });
});

describe('channel store', () => {
  const input = (config: ChannelConfig, overrides: Partial<ChannelInput> = {}): ChannelInput => ({
    name: 'Kanal',
    enabled: true,
    defaultForNewMonitors: true,
    config,
    ...overrides,
  });

  test('never returns secrets and lists them in secretsSet', () => {
    const { channels } = fixture();
    const channel = channels.create(input(TELEGRAM), Date.now());
    assert.deepEqual(channel.secretsSet, ['botToken']);
    assert.ok(!JSON.stringify(channel).includes(BOT_TOKEN));
    assert.ok(!JSON.stringify(channels.list()).includes(BOT_TOKEN));
  });

  test('an absent or empty secret on update keeps the stored value', () => {
    const { channels } = fixture();
    const { id } = channels.create(input(TELEGRAM), Date.now());
    channels.update(id, input({ type: 'telegram', chatId: '99' }));
    assert.equal((channels.getStored(id)?.config as { botToken: string }).botToken, BOT_TOKEN);
    assert.equal((channels.getStored(id)?.config as { chatId: string }).chatId, '99');
  });

  test('a new secret replaces the stored value', () => {
    const { channels } = fixture();
    const { id } = channels.create(input(TELEGRAM), Date.now());
    channels.update(id, input({ type: 'telegram', botToken: '1:neu', chatId: '42' }));
    assert.equal((channels.getStored(id)?.config as { botToken: string }).botToken, '1:neu');
  });

  test('a missing required secret is a field error', () => {
    const { channels } = fixture();
    assert.throws(
      () => channels.create(input({ type: 'telegram', chatId: '1' }), Date.now()),
      (err: unknown) => err instanceof ChannelValidationError && err.fields['config.botToken'] !== undefined,
    );
  });

  test('changing the type does not carry over a secret of the old type', () => {
    const { channels } = fixture();
    const { id } = channels.create(input({ type: 'discord', webhookUrl: DISCORD_URL }), Date.now());
    assert.throws(() => channels.update(id, input({ type: 'slack' })), ChannelValidationError);
  });

  test('only enabled channels of the monitor receive alerts', () => {
    const { channels, db } = fixture();
    const on = channels.create(input(TELEGRAM, { name: 'an' }), Date.now());
    const off = channels.create(input(TELEGRAM, { name: 'aus', enabled: false }), Date.now());
    const other = channels.create(input(TELEGRAM, { name: 'fremd' }), Date.now());
    db.prepare(
      `INSERT INTO monitors (id, name, type, config, interval_seconds, timeout_seconds, retries, retry_interval_seconds, status, status_since, created_at)
       VALUES ('m', 'm', 'tcp', '{}', 60, 5, 0, 5, 'up', 0, 0)`,
    ).run();
    const link = db.prepare("INSERT INTO monitor_channels (monitor_id, channel_id) VALUES ('m', ?)");
    link.run(on.id);
    link.run(off.id);
    assert.deepEqual(channels.enabledForMonitor('m').map((channel) => channel.name), ['an']);
    assert.ok(other.id);
  });
});

describe('alert texts', () => {
  const row = (config: MonitorConfig, name = 'Website'): MonitorRow => ({ name, config: JSON.stringify(config) }) as MonitorRow;
  const http_: MonitorConfig = { type: 'http', url: 'https://example.com/x', method: 'GET', acceptedStatus: '200', followRedirects: true, ignoreTlsErrors: false, certWarnDays: 14 };

  test('match the wording of the specification', () => {
    assert.equal(alertMessage(row(http_), { kind: 'down', message: 'Statuscode 503' }).text, '🔴 Website ist ausgefallen: Statuscode 503');
    assert.equal(alertMessage(row(http_), { kind: 'recovered', durationMs: 12 * 60_000 }).text, '🟢 Website ist wieder erreichbar, Ausfalldauer 12 Min.');
    assert.equal(alertMessage(row(http_), { kind: 'cert-expiring', daysLeft: 14 }).text, '🟠 Zertifikat von example.com läuft in 14 Tagen ab');
    assert.equal(alertMessage(row({ type: 'certificate', host: 'cert.example', port: 443, warnDays: 14 }), { kind: 'cert-expiring', daysLeft: 1 }).text, '🟠 Zertifikat von cert.example läuft in 1 Tag ab');
    assert.match(alertMessage(row(http_), { kind: 'cert-renewed' }).text, /erneuert/);
  });

  test('a monitor name with line breaks cannot break the subject', () => {
    const message = alertMessage(row(http_, 'Name\r\nBcc: x@y'), { kind: 'down', message: 'kaputt' });
    assert.ok(!/[\r\n]/.test(message.subject));
  });

  test('outage durations read naturally', () => {
    assert.equal(formatDuration(45_000), '45 Sek.');
    assert.equal(formatDuration(12 * 60_000), '12 Min.');
    assert.equal(formatDuration(60 * 60_000), '1 Std.');
    assert.equal(formatDuration(185 * 60_000), '3 Std. 5 Min.');
    assert.equal(formatDuration(24 * 60 * 60_000), '1 Tag');
    assert.equal(formatDuration(52 * 60 * 60_000), '2 Tage 4 Std.');
  });
});
