import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Channel, TelegramChat } from '../../shared/api.ts';
import { setupAdmin, startServer } from '../test-helpers.ts';
import { DeliveryError } from './senders.ts';
import { chatsFromUpdates, findTelegramChats, InvalidTelegramToken } from './telegram-chats.ts';

const TOKEN = '123456789:AAEhBOchatlookupsecretvalueXYZ';

const privateChat = { id: 42, type: 'private', first_name: 'Philipp', last_name: 'K', username: 'pk' };
const group = { id: -1001234567890, type: 'supergroup', title: 'Ops' };
const channel = { id: -100555, type: 'channel', title: 'Alarme' };

function answer(status: number, body: unknown): typeof fetch {
  return async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}

describe('chatsFromUpdates', () => {
  test('reads the chat from every kind of update, newest first and without duplicates', () => {
    const chats = chatsFromUpdates([
      { message: { chat: privateChat } },
      { my_chat_member: { chat: group, new_chat_member: { status: 'member' } } },
      { channel_post: { chat: channel } },
      { edited_message: { chat: privateChat } },
    ]);
    assert.deepEqual(chats, [
      { id: '42', name: 'Philipp K', kind: 'private' },
      { id: '-100555', name: 'Alarme', kind: 'channel' },
      { id: '-1001234567890', name: 'Ops', kind: 'group' },
    ]);
  });

  test('finds the chat inside a button press', () => {
    assert.equal(chatsFromUpdates([{ callback_query: { message: { chat: group } } }])[0]?.id, String(group.id));
  });

  test('a chat that removed or blocked the bot is not offered', () => {
    const removed = chatsFromUpdates([
      { message: { chat: group } },
      { my_chat_member: { chat: group, new_chat_member: { status: 'left' } } },
    ]);
    assert.deepEqual(removed, []);
    const blocked = chatsFromUpdates([
      { message: { chat: privateChat } },
      { my_chat_member: { chat: privateChat, new_chat_member: { status: 'kicked' } } },
    ]);
    assert.deepEqual(blocked, []);
  });

  test('a chat that added the bot again is offered', () => {
    const chats = chatsFromUpdates([
      { my_chat_member: { chat: group, new_chat_member: { status: 'left' } } },
      { my_chat_member: { chat: group, new_chat_member: { status: 'member' } } },
    ]);
    assert.equal(chats.length, 1);
  });

  test('odd updates are skipped and names are cleaned', () => {
    const chats = chatsFromUpdates([
      { poll: {} },
      { message: {} },
      { message: { chat: { type: 'private' } } },
      { message: { chat: { id: 7, type: 'private' } } },
      { message: { chat: { id: 8, type: 'group', title: 'Zeile\neins' } } },
    ]);
    assert.equal(chats.find((chat) => chat.id === '7')?.name, 'Ohne Namen');
    assert.doesNotMatch(chats.find((chat) => chat.id === '8')?.name ?? '', /\n/);
  });
});

describe('findTelegramChats', () => {
  test('calls getUpdates without confirming updates or changing settings of the bot', async () => {
    let url = '';
    let redirect: RequestRedirect | undefined;
    const fetchFn: typeof fetch = async (input, init) => {
      url = String(input);
      redirect = init?.redirect;
      return new Response(JSON.stringify({ ok: true, result: [{ message: { chat: privateChat } }] }));
    };
    const chats = await findTelegramChats(TOKEN, { fetch: fetchFn });
    assert.equal(chats.length, 1);
    assert.equal(new URL(url).hostname, 'api.telegram.org');
    assert.doesNotMatch(url, /offset|allowed_updates/);
    assert.equal(redirect, 'error', 'the token is in the URL and must not follow a redirect');
  });

  test('a token of the wrong shape never reaches the network', async () => {
    const fetchFn: typeof fetch = async () => assert.fail('must not fetch');
    for (const token of ['', 'abc', '../../evil', '123:short', `${TOKEN}/x`, `${TOKEN}?a=1`, `1:${'a'.repeat(30)} `]) {
      await assert.rejects(findTelegramChats(token, { fetch: fetchFn }), InvalidTelegramToken, JSON.stringify(token));
    }
  });

  test('401 and 404 mean the token is wrong', async () => {
    for (const status of [401, 404]) {
      await assert.rejects(findTelegramChats(TOKEN, { fetch: answer(status, { ok: false }) }), InvalidTelegramToken);
    }
  });

  test('a webhook conflict says what to do', async () => {
    await assert.rejects(findTelegramChats(TOKEN, { fetch: answer(409, { ok: false }) }), /von Hand/);
  });

  test('failures give a German sentence without the token', async () => {
    const cases: typeof fetch[] = [
      answer(500, 'kaputt'),
      answer(200, 'kein json'),
      answer(200, { ok: true }),
      async () => {
        throw Object.assign(new TypeError(`fetch failed for https://api.telegram.org/bot${TOKEN}/getUpdates`), { cause: { code: 'ECONNREFUSED' } });
      },
    ];
    for (const fetchFn of cases) {
      await assert.rejects(findTelegramChats(TOKEN, { fetch: fetchFn }), (err: Error) => {
        assert.ok(err instanceof DeliveryError);
        assert.ok(!err.message.includes(TOKEN), err.message);
        assert.match(err.message, /Telegram/);
        return true;
      });
    }
  });
});

describe('POST /api/channels/telegram/chats', () => {
  const path = '/api/channels/telegram/chats';

  async function setup(fetchFn: typeof fetch) {
    const server = await startServer({ startScheduler: false, overrides: { notifier: { deps: { fetch: fetchFn } } } });
    return { server, admin: await setupAdmin(server) };
  }

  const found = () => {
    const urls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ ok: true, result: [{ message: { chat: privateChat } }] }));
    };
    return { urls, fetchFn };
  };

  test('needs a session', async () => {
    const { fetchFn, urls } = found();
    const { server } = await setup(fetchFn);
    const response = await fetch(server.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ botToken: TOKEN }) });
    assert.equal(response.status, 401);
    assert.equal(urls.length, 0);
  });

  test('refuses a foreign origin', async () => {
    const { fetchFn, urls } = found();
    const { admin } = await setup(fetchFn);
    const response = await admin.request('POST', path, { botToken: TOKEN }, { Origin: 'https://evil.example' });
    assert.equal(response.status, 403);
    assert.equal(urls.length, 0);
  });

  test('works with a typed token', async () => {
    const { fetchFn } = found();
    const { admin } = await setup(fetchFn);
    const response = await admin.request('POST', path, { botToken: `  ${TOKEN}  ` });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()) as TelegramChat[], [{ id: '42', name: 'Philipp K', kind: 'private' }]);
  });

  test('uses the stored token of a channel, and a typed one wins', async () => {
    const { fetchFn, urls } = found();
    const { admin } = await setup(fetchFn);
    const created = await admin.request('POST', '/api/channels', { name: 'T', enabled: true, defaultForNewMonitors: false, config: { type: 'telegram', botToken: TOKEN, chatId: '1' } });
    const channel = (await created.json()) as Channel;

    assert.equal((await admin.request('POST', path, { channelId: channel.id })).status, 200);
    assert.ok(urls[0]?.includes(TOKEN));

    const other = '987654321:AAFanotherlookupsecretvalueABC';
    assert.equal((await admin.request('POST', path, { channelId: channel.id, botToken: other })).status, 200);
    assert.ok(urls[1]?.includes(other));
  });

  test('asks for a token if there is none', async () => {
    const { fetchFn, urls } = found();
    const { admin } = await setup(fetchFn);
    const response = await admin.request('POST', path, {});
    assert.equal(response.status, 400);
    assert.ok(((await response.json()) as { fields: Record<string, string> }).fields['config.botToken']);
    assert.equal(urls.length, 0);
  });

  test('a channel of another type lends no secret', async () => {
    const { fetchFn, urls } = found();
    const { admin } = await setup(fetchFn);
    const created = await admin.request('POST', '/api/channels', { name: 'S', enabled: true, defaultForNewMonitors: false, config: { type: 'slack', webhookUrl: 'https://hooks.slack.com/services/T/B/geheimgeheim' } });
    const channel = (await created.json()) as Channel;
    assert.equal((await admin.request('POST', path, { channelId: channel.id })).status, 400);
    assert.equal(urls.length, 0);
  });

  test('an unknown channel is a 404', async () => {
    const { fetchFn } = found();
    const { admin } = await setup(fetchFn);
    assert.equal((await admin.request('POST', path, { channelId: 'gibt-es-nicht' })).status, 404);
  });

  test('a wrong token is a field error, other failures a 502, and neither shows the token', async () => {
    const wrong = await setup(answer(401, { ok: false }));
    const denied = await wrong.admin.request('POST', path, { botToken: TOKEN });
    const deniedText = await denied.text();
    assert.equal(denied.status, 400);
    assert.match(deniedText, /config\.botToken/);
    assert.ok(!deniedText.includes(TOKEN));

    const broken = await setup(answer(500, 'kaputt'));
    const failed = await broken.admin.request('POST', path, { botToken: TOKEN });
    const failedText = await failed.text();
    assert.equal(failed.status, 502);
    assert.ok(!failedText.includes(TOKEN));
  });
});
