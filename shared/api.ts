// The API contract between the server (internal/model) and web/. Types only: no runtime code,
// so it is imported with `import type`.

export type MonitorType = 'http' | 'tcp' | 'ping' | 'dns' | 'push' | 'certificate';

/**
 * up       check passed
 * warn     reachable, but a certificate expires soon
 * down     failed after all retries
 * pending  no conclusive result yet (new monitor, or first check still retrying)
 * paused   checks are switched off by the user
 */
export type MonitorStatus = 'up' | 'warn' | 'down' | 'pending' | 'paused';

export type HttpConfig = {
  type: 'http';
  url: string;
  method: 'GET' | 'HEAD';
  /** Comma separated codes and ranges, e.g. "200-299,301". */
  acceptedStatus: string;
  keyword?: string;
  /** Fail when the keyword IS present. */
  keywordInverted?: boolean;
  followRedirects: boolean;
  /** Accept invalid certificates. The expiry date is still read and reported. */
  ignoreTlsErrors: boolean;
  /** Status becomes "warn" at or below this many days. 0 disables the warning. */
  certWarnDays: number;
};
export type TcpConfig = { type: 'tcp'; host: string; port: number };
export type PingConfig = { type: 'ping'; host: string };
export type DnsRecordType = 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'NS';
export type DnsConfig = {
  type: 'dns';
  host: string;
  recordType: DnsRecordType;
  /** When set, one returned record must equal this value (case-insensitive). */
  expected?: string;
  /** IP of a resolver to ask instead of the system resolver. */
  resolver?: string;
};
export type PushConfig = {
  type: 'push';
  /** Extra seconds allowed after the interval before the monitor counts as down. */
  graceSeconds: number;
};
export type CertificateConfig = {
  type: 'certificate';
  host: string;
  port: number;
  warnDays: number;
};
export type MonitorConfig =
  | HttpConfig
  | TcpConfig
  | PingConfig
  | DnsConfig
  | PushConfig
  | CertificateConfig;

/** Body of POST /api/monitors and PUT /api/monitors/:id. */
export type MonitorInput = {
  name: string;
  /** 20 to 86400 */
  intervalSeconds: number;
  /** 1 to 60 */
  timeoutSeconds: number;
  /** Extra attempts before declaring down, 0 to 10 */
  retries: number;
  /** 5 to 3600 */
  retryIntervalSeconds: number;
  config: MonitorConfig;
  channelIds: string[];
  /**
   * Named group, at most 60 characters. "" means no group. Left out on PUT, the group stays as it
   * is. A name differing only in case from an existing group takes that group's spelling.
   */
  group?: string;
};

/** Row in the monitor list. Also the payload of the SSE "monitor" event. */
export type MonitorSummary = {
  id: string;
  name: string;
  type: MonitorType;
  /** Human readable target, e.g. the URL or host:port. Never exposed publicly. */
  target: string;
  /** "" means no group. Admin only: the status page keeps its own public group per entry. */
  group: string;
  status: MonitorStatus;
  /** Epoch ms when the current status began. */
  statusSince: number;
  /** Failed attempts in a row while still inside the retry budget. 0 when healthy. */
  retrying: number;
  lastCheckAt: number | null;
  lastLatencyMs: number | null;
  lastMessage: string | null;
  certExpiresAt: number | null;
  /** Percent 0-100, null when there is no data for the period. */
  uptime24h: number | null;
  /** Up to 60 latest checks, oldest first. */
  beats: Beat[];
};

/** One check as the status bars show it. */
export type Beat = {
  at: number;
  /** "pending" is a failed attempt still inside the retry budget. */
  status: 'up' | 'warn' | 'pending' | 'down';
  latencyMs: number | null;
  /** Why the check was not up. null when it was. */
  message: string | null;
};

export type MonitorDetail = MonitorSummary & {
  intervalSeconds: number;
  timeoutSeconds: number;
  retries: number;
  retryIntervalSeconds: number;
  config: MonitorConfig;
  channelIds: string[];
  /** Only for type "push": absolute URL to call from a cronjob. */
  pushUrl: string | null;
  uptime7d: number | null;
  uptime30d: number | null;
  uptime90d: number | null;
  avgLatency24hMs: number | null;
  createdAt: number;
};

export type HistoryRange = '1h' | '24h' | '7d' | '30d';

/** One downsampled bucket. At most 300 per response, ordered oldest first. */
export type HistoryPoint = {
  at: number;
  avgMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  /** Checks that were up, "warn" included (as before "warn" existed here). */
  up: number;
  /** The share of `up` that was "warn". Plain up is `up - warn`. */
  warn: number;
  down: number;
};

/**
 * One section of the 24-hour status bars in the monitor list: checks with start `at` <= t < `end`.
 * "pending" does not count. All counts 0: no data in this section (not yet created, paused, gap).
 */
export type StatusBar = {
  at: number;
  end: number;
  up: number;
  warn: number;
  down: number;
};

/** An entry of GET /api/monitors: the summary plus the status bars. */
export type MonitorListItem = MonitorSummary & {
  /** Always 48 sections of 30 minutes, oldest first, the last one still running. */
  bars24h: StatusBar[];
};

export type Incident = {
  id: string;
  monitorId: string;
  startedAt: number;
  resolvedAt: number | null;
  cause: string;
};

export type CheckResult = {
  status: 'up' | 'warn' | 'down';
  latencyMs: number | null;
  message: string;
  certExpiresAt: number | null;
};

/** Body of POST /api/monitors/test. Runs once and saves nothing. */
export type MonitorTestInput = { timeoutSeconds: number; config: MonitorConfig };

/** Body of POST /api/monitors/groups/rename. Onto an existing group merges; to "" removes the group. */
export type GroupRenameInput = { from: string; to: string };

export type GroupRenameResult = {
  /** The name that was stored: an existing group's spelling after a merge. */
  group: string;
  /** Every monitor that changed. Each one is also published as an SSE "monitor" event. */
  monitors: MonitorSummary[];
};

// ── Notification channels ────────────────────────────────────────────────

export type ChannelType = 'telegram' | 'discord' | 'slack' | 'email';

/**
 * Input shapes. Secret fields (botToken, webhookUrl, password) are write-only:
 * GET responses leave them out and list them in `secretsSet` instead. On PUT, an
 * absent or empty secret keeps the stored value.
 */
export type ChannelConfig =
  | { type: 'telegram'; botToken?: string; chatId: string }
  | { type: 'discord'; webhookUrl?: string }
  | { type: 'slack'; webhookUrl?: string }
  | {
      type: 'email';
      host: string;
      port: number;
      /** true = implicit TLS (465), false = STARTTLS required. */
      secure: boolean;
      username?: string;
      password?: string;
      from: string;
      to: string;
    };

export type ChannelInput = {
  name: string;
  enabled: boolean;
  /** Pre-select this channel for newly created monitors. */
  defaultForNewMonitors: boolean;
  config: ChannelConfig;
};

export type Channel = ChannelInput & {
  id: string;
  secretsSet: string[];
  lastSuccessAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
};

/** Body of POST /api/channels/telegram/chats. A typed token wins over the stored one of the channel. */
export type TelegramChatsInput = { botToken?: string; channelId?: string };

/** A chat that recently contacted the bot. */
export type TelegramChat = { id: string; name: string; kind: 'private' | 'group' | 'channel' };

// ── Status page ──────────────────────────────────────────────────────────

export type StatusPageMonitorConfig = {
  monitorId: string;
  /** Name shown publicly. Must not need to reveal the real target. */
  publicName: string;
  group: string;
};

/** How far back the bars of a status page reach. */
export type StatusPageRange = '24h' | '7d' | '30d' | '90d';

/** Body of POST /api/status-pages and PUT /api/status-pages/:id. */
export type StatusPageInput = {
  /** The page lives at /status/<slug>. Lower case letters, digits and single hyphens, 1 to 60. */
  slug: string;
  enabled: boolean;
  title: string;
  description: string;
  range: StatusPageRange;
  /** Order in this array is the display order. */
  monitors: StatusPageMonitorConfig[];
};

export type StatusPageConfig = StatusPageInput & { id: string; createdAt: number };

export type PublicStatus = 'operational' | 'degraded' | 'outage' | 'paused' | 'unknown';

/**
 * One bar: an hour or six hours for the short ranges, a calendar day of the server for the long
 * ones. `end` is exclusive.
 */
export type PublicBar = {
  start: number;
  end: number;
  /** Percent 0-100, null when no checks ran in this span. */
  uptime: number | null;
};

export type PublicMonitor = {
  /** Opaque per-entry id, not the internal monitor id. */
  key: string;
  name: string;
  status: PublicStatus;
  /** Uptime over the whole range of the page. */
  uptime: number | null;
  /** Oldest first: 24 hours, 28 six-hour spans, 30 days or 90 days. */
  bars: PublicBar[];
};

/**
 * GET /api/public/status/:slug, and GET /api/public/status for the first enabled page. This object
 * is the entire public surface: it must never contain URLs, hosts, ports, error messages,
 * latencies or internal ids. An unknown and a disabled page give the same answer.
 */
export type PublicStatusResponse =
  | { enabled: false }
  | {
      enabled: true;
      title: string;
      description: string;
      range: StatusPageRange;
      overall: PublicStatus;
      updatedAt: number;
      groups: { name: string; monitors: PublicMonitor[] }[];
      incidents: {
        monitorName: string;
        startedAt: number;
        resolvedAt: number | null;
      }[];
    };

// ── Auth ─────────────────────────────────────────────────────────────────

export type AuthState = {
  /** No admin exists yet. The setup token is printed to the server log on boot. */
  setupRequired: boolean;
  authenticated: boolean;
  username: string | null;
  /** Send back as X-CSRF-Token on every state-changing request. null under PK95 Core. */
  csrfToken: string | null;
  /** Version of the app, shown in the sidebar and on the login page. */
  version: string;
  /** Demo mode (PK95_DEMO=1): the login page shows the demo login, every page the demo banner. */
  demo: boolean;
};
export type SetupInput = { setupToken: string; username: string; password: string };
/** remember: "Angemeldet bleiben", the session lasts 30 days instead of ending with the browser. */
export type LoginInput = { username: string; password: string; remember?: boolean };
export type PasswordChangeInput = { currentPassword: string; newPassword: string };

// ── Errors and live events ───────────────────────────────────────────────

/** Every non-2xx JSON response has this shape. `fields` maps input paths to German messages. */
export type ApiError = {
  error: string;
  fields?: Record<string, string>;
  /** "csrf": the CSRF token is missing or stale; fetch GET /api/auth/state and try again. */
  code?: string;
};

/**
 * GET /api/events is a Server-Sent Events stream with these named events:
 *   "monitor"  data: MonitorSummary   created or changed
 *   "deleted"  data: { id: string }   removed
 *   "ping"     data: {}               keepalive every 25 s
 */
export type DeletedEvent = { id: string };
