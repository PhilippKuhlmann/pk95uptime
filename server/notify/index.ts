import type { TelegramChat } from '../../shared/api.ts';
import type { ChannelStore, StoredChannel } from '../channels.ts';
import { log } from '../log.ts';
import type { OutgoingMessage } from './messages.ts';
import { scrubError, secretsOf } from './scrub.ts';
import { defaultSenderDeps, DeliveryError, send, type SenderDeps } from './senders.ts';
import { findTelegramChats } from './telegram-chats.ts';

const MAX_QUEUED_PER_CHANNEL = 200;
const DEFAULT_BACKOFF_MS = [2_000, 8_000];

export type NotifierOptions = {
  channels: ChannelStore;
  deps?: Partial<SenderDeps>;
  /** Waits between attempts. Its length + 1 is the number of attempts. */
  backoffMs?: number[];
  now?: () => number;
  /** Demo mode: nothing is sent, every channel records this text instead. */
  offline?: string;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class Notifier {
  private readonly channels: ChannelStore;
  private readonly deps: SenderDeps;
  private readonly backoffMs: number[];
  private readonly now: () => number;
  private readonly offline: string | undefined;
  /** One chain per channel, so that "down" and "up" never arrive in the wrong order. */
  private readonly queues = new Map<string, { tail: Promise<void>; size: number }>();
  private closed = false;

  constructor(options: NotifierOptions) {
    this.channels = options.channels;
    this.deps = { ...defaultSenderDeps, ...options.deps };
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.now = options.now ?? Date.now;
    this.offline = options.offline;
  }

  /** Fire and forget: returns immediately, so a slow channel never holds up a check. */
  dispatch(channels: StoredChannel[], message: OutgoingMessage): void {
    for (const channel of channels) this.enqueue(channel, message);
  }

  private enqueue(channel: StoredChannel, message: OutgoingMessage): void {
    const queue = this.queues.get(channel.id) ?? { tail: Promise.resolve(), size: 0 };
    if (queue.size >= MAX_QUEUED_PER_CHANNEL) {
      this.recordError(channel, 'Warteschlange voll, Nachricht verworfen');
      return;
    }
    queue.size += 1;
    queue.tail = queue.tail
      .then(() => this.deliverWithRetry(channel, message))
      .catch((err: unknown) => {
        // deliverWithRetry handles delivery failures; this guards the bookkeeping itself.
        log.error(`Kanal ${channel.id}: interner Fehler`, err instanceof DeliveryError ? undefined : err);
      })
      .finally(() => {
        queue.size -= 1;
        if (queue.size === 0) this.queues.delete(channel.id);
      });
    this.queues.set(channel.id, queue);
  }

  private async deliverWithRetry(channel: StoredChannel, message: OutgoingMessage): Promise<void> {
    if (this.offline) {
      this.recordError(channel, this.offline);
      return;
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await send(channel.config, message, this.deps);
        this.recordSuccess(channel);
        return;
      } catch (err) {
        const wait = this.backoffMs[attempt];
        const permanent = err instanceof DeliveryError && err.permanent;
        if (permanent || wait === undefined || this.closed) {
          this.recordError(channel, this.failureText(channel, err));
          return;
        }
        await sleep(wait);
      }
    }
  }

  /**
   * One attempt for the "Testen" button, so the result is immediate. Returns the scrubbed
   * error text, or null when the message was delivered.
   */
  async sendTest(channel: StoredChannel, message: OutgoingMessage): Promise<string | null> {
    if (this.offline) return this.recordError(channel, this.offline);
    try {
      await send(channel.config, message, this.deps);
      this.recordSuccess(channel);
      return null;
    } catch (err) {
      return this.recordError(channel, this.failureText(channel, err));
    }
  }

  /** For the "Chat-ID ermitteln" button. Throws DeliveryError with a text for the user. */
  telegramChats(botToken: string): Promise<TelegramChat[]> {
    return findTelegramChats(botToken, this.deps);
  }

  /** The text for lastError. An unexpected error is for the log; the UI gets a plain sentence. */
  private failureText(channel: StoredChannel, err: unknown): string {
    if (err instanceof DeliveryError) return err.message;
    const raw = err instanceof Error ? err.message : String(err);
    log.warn(`Kanal ${channel.id}: unerwarteter Fehler: ${scrubError(raw, secretsOf(channel.config))}`);
    return 'Versand fehlgeschlagen, Details stehen im Server-Log';
  }

  private recordSuccess(channel: StoredChannel): void {
    try {
      this.channels.recordSuccess(channel.id, this.now());
    } catch (err) {
      log.error(`Kanal ${channel.id}: Status nicht gespeichert`, err);
    }
  }

  private recordError(channel: StoredChannel, rawError: string): string {
    const scrubbed = scrubError(rawError, secretsOf(channel.config));
    log.warn(`Kanal ${channel.id}: ${scrubbed}`);
    try {
      this.channels.recordError(channel.id, this.now(), scrubbed);
    } catch (err) {
      log.error(`Kanal ${channel.id}: Status nicht gespeichert`, err);
    }
    return scrubbed;
  }

  /** Waits for queued deliveries, at most `timeoutMs`, and stops further retries. */
  async drain(timeoutMs: number): Promise<void> {
    this.closed = true;
    const pending = [...this.queues.values()].map((queue) => queue.tail);
    if (pending.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  }
}
