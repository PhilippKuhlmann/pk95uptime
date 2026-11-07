import nodemailer from 'nodemailer';
import type { ChannelConfig } from '../../shared/api.ts';
import { netErrorText } from '../checks/common.ts';
import { clean } from '../format.ts';
import type { OutgoingMessage } from './messages.ts';

const REQUEST_TIMEOUT_MS = 10_000;

export type MailOptions = {
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  auth?: { user: string; pass: string };
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
  disableFileAccess: boolean;
  disableUrlAccess: boolean;
};

export type MailTransport = {
  sendMail(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
  close(): void;
};

export type SenderDeps = {
  fetch: typeof globalThis.fetch;
  createMailTransport: (options: MailOptions) => MailTransport;
};

export const defaultSenderDeps: SenderDeps = {
  fetch: (...args) => globalThis.fetch(...args),
  createMailTransport: (options) => nodemailer.createTransport(options) as unknown as MailTransport,
};

/** `permanent` means another attempt cannot help, e.g. a rejected token. */
export class DeliveryError extends Error {
  readonly permanent: boolean;
  constructor(message: string, permanent: boolean) {
    super(message);
    this.permanent = permanent;
  }
}

export function escapeTelegramHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function escapeSlack(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Removes line breaks so a value cannot inject additional mail headers. */
export function stripLineBreaks(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
}

function isWebhookUrl(raw: string, hosts: string[], pathPrefix: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === 'https:' &&
      hosts.includes(url.hostname) &&
      url.port === '' &&
      url.username === '' &&
      url.password === '' &&
      url.pathname.startsWith(pathPrefix) &&
      url.pathname.length > pathPrefix.length
    );
  } catch {
    return false;
  }
}

export function isDiscordWebhook(raw: string): boolean {
  return isWebhookUrl(raw, ['discord.com', 'discordapp.com'], '/api/webhooks/');
}

export function isSlackWebhook(raw: string): boolean {
  return isWebhookUrl(raw, ['hooks.slack.com'], '/');
}

/** A code is only shown if it really looks like one: free text can echo the request. */
function codeSuffix(code: unknown): string {
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : '';
}

/**
 * Why a request never got an answer, as short German text. The raw message stays out: it
 * reads "connect ECONNREFUSED 1.2.3.4:443" at best and can quote the URL at worst.
 */
export function fetchFailureReason(err: unknown): string {
  if ((err as Error | null)?.name === 'TimeoutError') return 'Zeitüberschreitung';
  const cause = (err as { cause?: { code?: unknown; message?: unknown; errors?: { code?: unknown }[] } } | null)?.cause;
  const code = cause?.code ?? cause?.errors?.[0]?.code ?? (err as { code?: unknown } | null)?.code;
  const known = typeof code === 'string' ? netErrorText(code) : null;
  if (known) return known;
  if (/redirect/i.test(String(cause?.message ?? ''))) return 'Unerwartete Weiterleitung';
  return `Netzwerkfehler${codeSuffix(code)}`;
}

const MAIL_ERROR_TEXT: Record<string, string> = {
  EAUTH: 'Anmeldung am Mailserver abgelehnt',
  EENVELOPE: 'Absender oder Empfänger abgelehnt',
  EMESSAGE: 'Nachricht abgelehnt',
  ETLS: 'TLS-Verbindung zum Mailserver fehlgeschlagen',
  EREQUIRETLS: 'TLS-Verbindung zum Mailserver fehlgeschlagen',
  EPROTOCOL: 'Mailserver antwortet nicht wie erwartet',
  EDNS: 'Mailserver nicht gefunden',
  ESOCKET: 'Verbindung zum Mailserver fehlgeschlagen',
  ECONNECTION: 'Verbindung zum Mailserver fehlgeschlagen',
};

/**
 * Same for mail. Nodemailer replaces `code` with its own category (ESOCKET) and keeps
 * the system's code in `originalCode`. Its messages can quote the server's reply, and a
 * server may quote the login in it, so they stay out as well.
 */
function mailFailureReason(err: unknown): string {
  const { code, originalCode, responseCode } = (err ?? {}) as { code?: string; originalCode?: string; responseCode?: number };
  const known = netErrorText(originalCode) ?? (code ? (MAIL_ERROR_TEXT[code] ?? netErrorText(code)) : null);
  const reason = known ?? (typeof responseCode === 'number' ? 'Mailserver lehnt ab' : `Versand fehlgeschlagen${codeSuffix(code)}`);
  return typeof responseCode === 'number' ? `${reason} (SMTP ${responseCode})` : reason;
}

async function postJson(deps: SenderDeps, label: string, url: string, body: unknown): Promise<void> {
  let response: Response;
  try {
    response = await deps.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      // A webhook URL is a credential: it must never be replayed to a redirect target.
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new DeliveryError(`${label} nicht erreichbar: ${fetchFailureReason(err)}`, false);
  }

  if (response.ok) {
    await response.body?.cancel();
    return;
  }
  const detail = clean((await response.text().catch(() => '')).slice(0, 500), 200);
  const permanent = response.status >= 400 && response.status < 500 && response.status !== 429;
  throw new DeliveryError(`${label} antwortet mit HTTP ${response.status}${detail ? `: ${detail}` : ''}`, permanent);
}

export async function send(config: ChannelConfig, message: OutgoingMessage, deps: SenderDeps): Promise<void> {
  switch (config.type) {
    case 'telegram': {
      await postJson(deps, 'Telegram', `https://api.telegram.org/bot${config.botToken}/sendMessage`, {
        chat_id: config.chatId,
        text: escapeTelegramHtml(message.text).slice(0, 4096),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      });
      return;
    }
    case 'discord': {
      if (!isDiscordWebhook(config.webhookUrl ?? '')) {
        throw new DeliveryError('Ungültige Discord-Webhook-URL', true);
      }
      await postJson(deps, 'Discord', config.webhookUrl as string, {
        content: message.text.slice(0, 2000),
        allowed_mentions: { parse: [] },
      });
      return;
    }
    case 'slack': {
      if (!isSlackWebhook(config.webhookUrl ?? '')) {
        throw new DeliveryError('Ungültige Slack-Webhook-URL', true);
      }
      await postJson(deps, 'Slack', config.webhookUrl as string, { text: escapeSlack(message.text) });
      return;
    }
    case 'email': {
      const transport = deps.createMailTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        requireTLS: !config.secure,
        auth: config.username ? { user: config.username, pass: config.password ?? '' } : undefined,
        connectionTimeout: REQUEST_TIMEOUT_MS,
        greetingTimeout: REQUEST_TIMEOUT_MS,
        socketTimeout: REQUEST_TIMEOUT_MS,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      try {
        await transport.sendMail({
          from: stripLineBreaks(config.from),
          to: stripLineBreaks(config.to),
          subject: stripLineBreaks(message.subject),
          text: message.text,
        });
      } catch (err) {
        const code = (err as { responseCode?: number }).responseCode;
        // 5xx from the SMTP server is a definite no (bad login, unknown recipient).
        const permanent = typeof code === 'number' && code >= 500;
        throw new DeliveryError(`E-Mail nicht zugestellt: ${mailFailureReason(err)}`, permanent);
      } finally {
        transport.close();
      }
    }
  }
}
