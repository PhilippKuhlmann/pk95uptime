import type { TelegramChat } from '../../shared/api.ts';
import { clean } from '../format.ts';
import { DeliveryError, fetchFailureReason, type SenderDeps } from './senders.ts';

const REQUEST_TIMEOUT_MS = 10_000;

/** A token must have this shape before it goes into a URL path. */
const TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]{20,}$/;

/** Telegram does not know this bot, as opposed to a problem on the way there. */
export class InvalidTelegramToken extends DeliveryError {
  constructor() {
    super('Telegram kennt diesen Bot-Token nicht', true);
  }
}

type RawChat = { id?: unknown; type?: unknown; title?: unknown; first_name?: unknown; last_name?: unknown; username?: unknown };
type RawUpdate = Record<string, { chat?: RawChat; message?: { chat?: RawChat }; new_chat_member?: { status?: unknown } } | undefined>;

const CHAT_CARRIERS = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'my_chat_member', 'chat_member', 'callback_query'];

function chatName(chat: RawChat): string {
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const name = text(chat.title) || [text(chat.first_name), text(chat.last_name)].filter(Boolean).join(' ') || text(chat.username);
  return clean(name, 100) || 'Ohne Namen';
}

function chatKind(type: unknown): TelegramChat['kind'] {
  if (type === 'private') return 'private';
  return type === 'channel' ? 'channel' : 'group';
}

/** The chats that recently wrote to the bot or added it, newest first. */
export function chatsFromUpdates(updates: RawUpdate[]): TelegramChat[] {
  const chats = new Map<string, TelegramChat>();
  for (const update of updates) {
    for (const carrier of CHAT_CARRIERS) {
      const entry = update[carrier];
      const chat = entry?.chat ?? entry?.message?.chat;
      if (typeof chat?.id !== 'number' && typeof chat?.id !== 'string') continue;
      const id = String(chat.id);
      // Re-inserting moves a chat to the end, and the list is reversed below.
      chats.delete(id);
      const status = entry?.new_chat_member?.status;
      // The bot was removed or blocked there, so it could not deliver anything.
      if (carrier === 'my_chat_member' && (status === 'left' || status === 'kicked')) continue;
      chats.set(id, { id, name: chatName(chat), kind: chatKind(chat.type) });
    }
  }
  return [...chats.values()].reverse();
}

/**
 * Asks Telegram who contacted the bot. Without an offset, getUpdates confirms nothing, and
 * without allowed_updates it changes no setting of the bot, so another program using the same
 * bot is not disturbed. Telegram keeps updates for 24 hours.
 */
export async function findTelegramChats(botToken: string, deps: Pick<SenderDeps, 'fetch'>): Promise<TelegramChat[]> {
  if (!TOKEN_PATTERN.test(botToken)) throw new InvalidTelegramToken();

  let response: Response;
  try {
    response = await deps.fetch(`https://api.telegram.org/bot${botToken}/getUpdates?limit=100&timeout=0`, {
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new DeliveryError(`Telegram nicht erreichbar: ${fetchFailureReason(err)}`, false);
  }

  if (response.status === 401 || response.status === 404) {
    await response.body?.cancel();
    throw new InvalidTelegramToken();
  }
  if (response.status === 409) {
    await response.body?.cancel();
    throw new DeliveryError('Dieser Bot nutzt einen Webhook oder wird gerade von einem anderen Programm abgefragt. Trage die Chat-ID bitte von Hand ein.', true);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new DeliveryError(`Telegram antwortet mit HTTP ${response.status}`, false);
  }

  const body = (await response.json().catch(() => null)) as { result?: unknown } | null;
  if (!Array.isArray(body?.result)) throw new DeliveryError('Telegram antwortet nicht wie erwartet', false);
  return chatsFromUpdates(body.result as RawUpdate[]);
}
