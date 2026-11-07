import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Channel, ChannelConfig, ChannelInput, ChannelType } from '../shared/api.ts';
import { transaction } from './db.ts';

/** Fields that are write-only over the API. */
export const SECRET_FIELDS: Record<ChannelType, string[]> = {
  telegram: ['botToken'],
  discord: ['webhookUrl'],
  slack: ['webhookUrl'],
  email: ['password'],
};

/** Secrets a channel cannot work without. The e-mail password is optional. */
const REQUIRED_SECRETS: Record<ChannelType, { field: string; message: string }[]> = {
  telegram: [{ field: 'botToken', message: 'Bitte den Bot-Token angeben' }],
  discord: [{ field: 'webhookUrl', message: 'Bitte die Webhook-URL angeben' }],
  slack: [{ field: 'webhookUrl', message: 'Bitte die Webhook-URL angeben' }],
  email: [],
};

type ChannelRow = {
  id: string;
  name: string;
  type: ChannelType;
  enabled: number;
  default_for_new: number;
  config: string;
  last_success_at: number | null;
  last_error_at: number | null;
  last_error: string | null;
};

/** A channel including its secrets. Must never be serialised to a client. */
export type StoredChannel = {
  id: string;
  name: string;
  enabled: boolean;
  config: ChannelConfig;
};

export class ChannelValidationError extends Error {
  readonly fields: Record<string, string>;
  constructor(fields: Record<string, string>) {
    super('Channel validation failed');
    this.fields = fields;
  }
}

function asRecord(config: ChannelConfig): Record<string, unknown> {
  return config as unknown as Record<string, unknown>;
}

function toPublic(row: ChannelRow): Channel {
  const config = { ...asRecord(JSON.parse(row.config) as ChannelConfig) };
  const secretsSet: string[] = [];
  for (const field of SECRET_FIELDS[row.type]) {
    if (config[field]) secretsSet.push(field);
    delete config[field];
  }
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    defaultForNewMonitors: row.default_for_new === 1,
    config: config as ChannelConfig,
    secretsSet,
    lastSuccessAt: row.last_success_at,
    lastErrorAt: row.last_error_at,
    lastError: row.last_error,
  };
}

function toStored(row: ChannelRow): StoredChannel {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    config: JSON.parse(row.config) as ChannelConfig,
  };
}

/** Applies "an absent secret keeps the stored value" and checks required secrets. */
function mergeSecrets(incoming: ChannelConfig, stored: ChannelConfig | null): ChannelConfig {
  const merged = { ...asRecord(incoming) };
  if (stored && stored.type === incoming.type) {
    const previous = asRecord(stored);
    for (const field of SECRET_FIELDS[incoming.type]) {
      if (!merged[field] && previous[field]) merged[field] = previous[field];
    }
  }
  const fields: Record<string, string> = {};
  for (const { field, message } of REQUIRED_SECRETS[incoming.type]) {
    if (!merged[field]) fields[`config.${field}`] = message;
  }
  if (Object.keys(fields).length > 0) throw new ChannelValidationError(fields);
  return merged as ChannelConfig;
}

export class ChannelStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private row(id: string): ChannelRow | null {
    return (this.db.prepare('SELECT * FROM channels WHERE id = ?').get(id) as unknown as ChannelRow | undefined) ?? null;
  }

  list(): Channel[] {
    const rows = this.db.prepare('SELECT * FROM channels ORDER BY name COLLATE NOCASE, id').all() as unknown as ChannelRow[];
    return rows.map(toPublic);
  }

  get(id: string): Channel | null {
    const row = this.row(id);
    return row ? toPublic(row) : null;
  }

  getStored(id: string): StoredChannel | null {
    const row = this.row(id);
    return row ? toStored(row) : null;
  }

  exists(id: string): boolean {
    return this.row(id) !== null;
  }

  create(input: ChannelInput, now: number): Channel {
    const config = mergeSecrets(input.config, null);
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO channels (id, name, type, enabled, default_for_new, config, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.name, config.type, input.enabled ? 1 : 0, input.defaultForNewMonitors ? 1 : 0, JSON.stringify(config), now);
    return this.get(id) as Channel;
  }

  update(id: string, input: ChannelInput): Channel | null {
    return transaction(this.db, () => {
      const existing = this.row(id);
      if (!existing) return null;
      const config = mergeSecrets(input.config, JSON.parse(existing.config) as ChannelConfig);
      this.db
        .prepare('UPDATE channels SET name = ?, type = ?, enabled = ?, default_for_new = ?, config = ? WHERE id = ?')
        .run(input.name, config.type, input.enabled ? 1 : 0, input.defaultForNewMonitors ? 1 : 0, JSON.stringify(config), id);
      return this.get(id);
    });
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM channels WHERE id = ?').run(id).changes > 0;
  }

  enabledForMonitor(monitorId: string): StoredChannel[] {
    const rows = this.db
      .prepare(
        `SELECT c.* FROM channels c
         JOIN monitor_channels mc ON mc.channel_id = c.id
         WHERE mc.monitor_id = ? AND c.enabled = 1`,
      )
      .all(monitorId) as unknown as ChannelRow[];
    return rows.map(toStored);
  }

  recordSuccess(id: string, at: number): void {
    this.db.prepare('UPDATE channels SET last_success_at = ?, last_error = NULL, last_error_at = NULL WHERE id = ?').run(at, id);
  }

  /** `scrubbedError` must already be free of secrets; see notify/scrub.ts. */
  recordError(id: string, at: number, scrubbedError: string): void {
    this.db.prepare('UPDATE channels SET last_error = ?, last_error_at = ? WHERE id = ?').run(scrubbedError, at, id);
  }
}
