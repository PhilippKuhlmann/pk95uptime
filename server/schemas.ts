import { isIP } from 'node:net';
import { z } from 'zod';
import type {
  ChannelInput,
  GroupRenameInput,
  HistoryRange,
  LoginInput,
  MonitorInput,
  MonitorTestInput,
  PasswordChangeInput,
  SetupInput,
  StatusPageInput,
} from '../shared/api.ts';
import { isValidHost } from './checks/common.ts';
import { parseAcceptedStatus } from './checks/http.ts';
import { isDiscordWebhook, isSlackWebhook } from './notify/senders.ts';

z.config(z.locales.de());

const PASSWORD_MIN = 10;
// scrypt cost does not grow with length, but there is no reason to accept megabytes.
const PASSWORD_MAX = 1024;

/** Optional text field: the UI sends "" for an empty input, which means "not set". */
function optionalText(max: number) {
  return z
    .string()
    .trim()
    .max(max, `Höchstens ${max} Zeichen`)
    .optional()
    .transform((value) => value || undefined);
}

const host = z
  .string()
  .trim()
  .min(1, 'Bitte einen Host angeben')
  .max(253, 'Hostname ist zu lang')
  .refine(isValidHost, 'Ungültiger Hostname oder ungültige IP-Adresse');

const port = z
  .number('Bitte einen Port angeben')
  .int('Der Port muss eine ganze Zahl sein')
  .min(1, 'Der Port muss zwischen 1 und 65535 liegen')
  .max(65535, 'Der Port muss zwischen 1 und 65535 liegen');

const warnDays = z
  .number('Bitte eine Anzahl Tage angeben')
  .int('Bitte eine ganze Zahl angeben')
  .min(0, 'Der Wert darf nicht negativ sein')
  .max(365, 'Höchstens 365 Tage');

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0;
  } catch {
    return false;
  }
}

/** An IP, optionally with a port ("192.0.2.1:5353", "[2001:db8::1]:5353"). */
function isResolverAddress(value: string): boolean {
  if (isIP(value)) return true;
  const withPort = /^(\d+\.\d+\.\d+\.\d+|\[[0-9a-fA-F:.]+\]):(\d{1,5})$/.exec(value);
  if (!withPort) return false;
  const address = (withPort[1] as string).replace(/^\[|\]$/g, '');
  return isIP(address) !== 0 && Number(withPort[2]) <= 65535;
}

const httpConfig = z.object({
  type: z.literal('http'),
  url: z.string().trim().max(2048, 'Die URL ist zu lang').refine(isHttpUrl, 'Bitte eine gültige http- oder https-URL angeben'),
  method: z.enum(['GET', 'HEAD'], 'Bitte GET oder HEAD wählen'),
  acceptedStatus: z
    .string()
    .trim()
    .max(200, 'Zu viele Statuscodes')
    .refine((value) => parseAcceptedStatus(value) !== null, 'Beispiel für ein gültiges Format: 200-299,301'),
  keyword: optionalText(500),
  keywordInverted: z.boolean().optional(),
  followRedirects: z.boolean(),
  ignoreTlsErrors: z.boolean(),
  certWarnDays: warnDays,
});

const tcpConfig = z.object({ type: z.literal('tcp'), host, port });
const pingConfig = z.object({ type: z.literal('ping'), host });
const dnsConfig = z.object({
  type: z.literal('dns'),
  host,
  recordType: z.enum(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS'], 'Bitte einen Eintragstyp wählen'),
  expected: optionalText(500),
  resolver: optionalText(60).refine((value) => value === undefined || isResolverAddress(value), 'Bitte eine IP-Adresse angeben'),
});
const pushConfig = z.object({
  type: z.literal('push'),
  graceSeconds: z
    .number('Bitte eine Anzahl Sekunden angeben')
    .int('Bitte eine ganze Zahl angeben')
    .min(0, 'Der Wert darf nicht negativ sein')
    .max(86400, 'Höchstens 86400 Sekunden'),
});
const certificateConfig = z.object({ type: z.literal('certificate'), host, port, warnDays });

const monitorConfig = z.discriminatedUnion(
  'type',
  [httpConfig, tcpConfig, pingConfig, dnsConfig, pushConfig, certificateConfig],
  'Bitte einen gültigen Monitortyp wählen',
);

function intInRange(label: string, min: number, max: number) {
  const message = `${label} muss zwischen ${min} und ${max} liegen`;
  return z.number(message).int(message).min(min, message).max(max, message);
}

const timeoutSeconds = intInRange('Die Zeitüberschreitung', 1, 60);

// Control and format characters, line separators, and whatever else draws nothing (joiners, bidi
// overrides, fillers). Whitespace at the edges is trimmed before this looks.
const NOT_IN_GROUP_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
// Fine inside a name, but a name of nothing else shows up as an empty header.
const BLANK_GROUP_NAME = /^[\p{Z}\p{M}\u2800]+$/u;
// Emoji sequences are the one place joiners and selectors belong. A set of strings needs the v flag,
// which a literal may only use from target ES2024 on.
const EMOJI = new RegExp('\\p{RGI_Emoji}', 'gv');

function isDrawableGroupName(value: string): boolean {
  return !NOT_IN_GROUP_NAME.test(value.replace(EMOJI, '')) && !BLANK_GROUP_NAME.test(value);
}

const groupName = z
  .string('Bitte den Namen der Gruppe als Text angeben')
  .trim()
  .max(60, 'Höchstens 60 Zeichen')
  .refine(isDrawableGroupName, 'Keine Steuerzeichen oder Zeilenumbrüche erlaubt');

export const monitorInputSchema = z.object({
  name: z.string().trim().min(1, 'Bitte einen Namen angeben').max(100, 'Höchstens 100 Zeichen'),
  intervalSeconds: intInRange('Das Intervall', 20, 86400),
  timeoutSeconds,
  retries: intInRange('Die Anzahl der Wiederholungen', 0, 10),
  retryIntervalSeconds: intInRange('Das Wiederholungsintervall', 5, 3600),
  config: monitorConfig,
  channelIds: z.array(z.string().max(64)).max(100),
  group: groupName.optional(),
});

export const groupRenameSchema = z.object({
  from: z.string('Bitte die Gruppe angeben').trim().min(1, 'Monitore ohne Gruppe lassen sich nicht umbenennen'),
  to: groupName,
});

export const monitorTestSchema = z.object({ timeoutSeconds, config: monitorConfig });

const secret = (max: number) => optionalText(max);

const telegramConfig = z.object({
  type: z.literal('telegram'),
  botToken: secret(200),
  chatId: z.string().trim().min(1, 'Bitte die Chat-ID angeben').max(100, 'Höchstens 100 Zeichen'),
});
export const telegramChatsSchema = z.object({
  botToken: secret(200),
  channelId: z.string().max(64).optional(),
});

const discordConfig = z.object({
  type: z.literal('discord'),
  webhookUrl: secret(500).refine(
    (value) => value === undefined || isDiscordWebhook(value),
    'Die URL muss mit https://discord.com/api/webhooks/ beginnen',
  ),
});
const slackConfig = z.object({
  type: z.literal('slack'),
  webhookUrl: secret(500).refine(
    (value) => value === undefined || isSlackWebhook(value),
    'Die URL muss mit https://hooks.slack.com/ beginnen',
  ),
});

const noLineBreak = (value: string): boolean => !/[\r\n]/.test(value);

const emailConfig = z.object({
  type: z.literal('email'),
  host,
  port,
  secure: z.boolean(),
  username: optionalText(200),
  password: z
    .string()
    .max(500, 'Höchstens 500 Zeichen')
    .optional()
    .transform((value) => value || undefined),
  from: z.string().trim().min(3, 'Bitte einen Absender angeben').max(200, 'Höchstens 200 Zeichen').refine(noLineBreak, 'Keine Zeilenumbrüche erlaubt'),
  to: z.string().trim().min(3, 'Bitte einen Empfänger angeben').max(500, 'Höchstens 500 Zeichen').refine(noLineBreak, 'Keine Zeilenumbrüche erlaubt'),
});

export const channelInputSchema = z.object({
  name: z.string().trim().min(1, 'Bitte einen Namen angeben').max(100, 'Höchstens 100 Zeichen'),
  enabled: z.boolean(),
  defaultForNewMonitors: z.boolean(),
  config: z.discriminatedUnion('type', [telegramConfig, discordConfig, slackConfig, emailConfig], 'Bitte einen gültigen Kanaltyp wählen'),
});

export const STATUS_PAGE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const statusPageSchema = z.object({
  slug: z
    .string('Bitte eine Adresse angeben')
    .trim()
    .toLowerCase()
    .min(1, 'Bitte eine Adresse angeben')
    .max(60, 'Höchstens 60 Zeichen')
    .regex(STATUS_PAGE_SLUG, 'Nur Kleinbuchstaben, Ziffern und einzelne Bindestriche, zum Beispiel homelab'),
  enabled: z.boolean(),
  range: z.enum(['24h', '7d', '30d', '90d'], 'Bitte einen Zeitraum wählen'),
  title: z.string().trim().min(1, 'Bitte einen Titel angeben').max(100, 'Höchstens 100 Zeichen'),
  description: z.string().trim().max(500, 'Höchstens 500 Zeichen'),
  monitors: z
    .array(
      z.object({
        monitorId: z.string().max(64),
        publicName: z.string().trim().min(1, 'Bitte einen Anzeigenamen angeben').max(100, 'Höchstens 100 Zeichen'),
        group: z.string().trim().max(100, 'Höchstens 100 Zeichen'),
      }),
    )
    .max(500),
});

const newPassword = z
  .string('Bitte ein Passwort angeben')
  .min(PASSWORD_MIN, `Das Passwort muss mindestens ${PASSWORD_MIN} Zeichen lang sein`)
  .max(PASSWORD_MAX, 'Das Passwort ist zu lang');

const username = z.string('Bitte einen Benutzernamen angeben').trim().min(1, 'Bitte einen Benutzernamen angeben').max(64, 'Höchstens 64 Zeichen');

export const setupSchema = z.object({
  setupToken: z.string('Bitte den Setup-Token angeben').min(1, 'Bitte den Setup-Token angeben').max(200, 'Ungültiger Setup-Token'),
  username,
  password: newPassword,
});

export const loginSchema = z.object({
  // Trimmed like at setup, so a stray space from autofill does not burn an attempt.
  username: z.string('Bitte einen Benutzernamen angeben').trim().max(64, 'Höchstens 64 Zeichen'),
  password: z.string('Bitte ein Passwort angeben').max(PASSWORD_MAX, 'Das Passwort ist zu lang'),
  remember: z.boolean().optional(),
});

export const passwordChangeSchema = z.object({
  currentPassword: z.string('Bitte das aktuelle Passwort angeben').max(PASSWORD_MAX, 'Das Passwort ist zu lang'),
  newPassword,
});

export const historyRangeSchema = z.enum(['1h', '24h', '7d', '30d'], 'Ungültiger Zeitraum');

/** Copies a parsed issue list into the `fields` map of ApiError; first issue per path wins. */
export function issuesToFields(error: z.ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const path = issue.path.join('.') || '_';
    fields[path] ??= issue.message;
  }
  return fields;
}

// Compile-time proof that the schemas produce exactly what the shared contract expects.
type Assert<T extends true> = T;
type Assignable<A, B> = [A] extends [B] ? true : false;
export type SchemaContract = [
  Assert<Assignable<z.output<typeof monitorInputSchema>, MonitorInput>>,
  Assert<Assignable<z.output<typeof groupRenameSchema>, GroupRenameInput>>,
  Assert<Assignable<z.output<typeof monitorTestSchema>, MonitorTestInput>>,
  Assert<Assignable<z.output<typeof channelInputSchema>, ChannelInput>>,
  Assert<Assignable<z.output<typeof statusPageSchema>, StatusPageInput>>,
  Assert<Assignable<z.output<typeof setupSchema>, SetupInput>>,
  Assert<Assignable<z.output<typeof loginSchema>, LoginInput>>,
  Assert<Assignable<z.output<typeof passwordChangeSchema>, PasswordChangeInput>>,
  Assert<Assignable<z.output<typeof historyRangeSchema>, HistoryRange>>,
];
