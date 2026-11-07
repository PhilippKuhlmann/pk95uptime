import type { ChannelConfig } from '../../shared/api.ts';
import { clean } from '../format.ts';

const MAX_ERROR_LENGTH = 300;
const MASK = '***';

/** Every string that must not appear in a stored or logged error for this channel. */
export function secretsOf(config: ChannelConfig): string[] {
  switch (config.type) {
    case 'telegram': {
      const token = config.botToken ?? '';
      return [token, token.split(':')[1] ?? ''];
    }
    case 'discord':
    case 'slack': {
      const url = config.webhookUrl ?? '';
      let path = '';
      try {
        path = new URL(url).pathname;
      } catch {
        // An unparseable URL is still masked as a whole below.
      }
      return [url, path, ...path.split('/').filter((part) => part.length >= 16)];
    }
    case 'email':
      return [config.password ?? ''];
  }
}

/**
 * Removes secrets from an error text before it is stored or logged. Beyond the known
 * values it also masks anything shaped like a bot token or webhook URL, because upstream
 * errors can echo a request in a form that does not match the stored value exactly.
 */
export function scrubError(text: string, secrets: string[]): string {
  let result = text;
  const ordered = secrets.filter((secret) => secret.length > 0).sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    result = result.replaceAll(secret, MASK);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) result = result.replaceAll(encoded, MASK);
  }
  result = result
    .replace(/\bbot\d+:[A-Za-z0-9_-]+/g, `bot${MASK}`)
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{20,}/g, MASK)
    .replace(/https?:\/\/(?:[\w-]+\.)?(?:discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com)\/\S*/gi, MASK);
  return clean(result, MAX_ERROR_LENGTH);
}
