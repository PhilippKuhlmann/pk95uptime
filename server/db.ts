import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Each entry moves the schema one version forward. Never edit an entry after release. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE monitors (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    config TEXT NOT NULL,
    interval_seconds INTEGER NOT NULL,
    timeout_seconds INTEGER NOT NULL,
    retries INTEGER NOT NULL,
    retry_interval_seconds INTEGER NOT NULL,
    push_token TEXT UNIQUE,
    status TEXT NOT NULL,
    status_since INTEGER NOT NULL,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_check_at INTEGER,
    last_latency_ms INTEGER,
    last_message TEXT,
    last_signal_at INTEGER,
    cert_expires_at INTEGER,
    last_cert_alert_days INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE heartbeats (
    id INTEGER PRIMARY KEY,
    monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    status TEXT NOT NULL,
    latency_ms INTEGER,
    message TEXT
  );
  CREATE INDEX idx_heartbeats_monitor_at ON heartbeats(monitor_id, at);

  CREATE TABLE daily_stats (
    monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    up_checks INTEGER NOT NULL DEFAULT 0,
    down_checks INTEGER NOT NULL DEFAULT 0,
    latency_sum INTEGER NOT NULL DEFAULT 0,
    latency_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (monitor_id, day)
  ) WITHOUT ROWID;

  CREATE TABLE incidents (
    id TEXT PRIMARY KEY,
    monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    started_at INTEGER NOT NULL,
    resolved_at INTEGER,
    cause TEXT NOT NULL
  );
  CREATE INDEX idx_incidents_monitor_started ON incidents(monitor_id, started_at);

  CREATE TABLE channels (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    default_for_new INTEGER NOT NULL,
    config TEXT NOT NULL,
    last_success_at INTEGER,
    last_error_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE monitor_channels (
    monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    PRIMARY KEY (monitor_id, channel_id)
  ) WITHOUT ROWID;
  CREATE INDEX idx_monitor_channels_channel ON monitor_channels(channel_id);

  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX idx_sessions_user ON sessions(user_id);

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE monitors ADD COLUMN group_name TEXT NOT NULL DEFAULT '';
  `,
  // Several status pages. The single page of before becomes the page "status"; its settings row
  // stays, so an older version started on this database still finds it.
  `
  CREATE TABLE status_pages (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
    enabled INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    period TEXT NOT NULL DEFAULT '90d',
    monitors TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
  );
  INSERT INTO status_pages (id, slug, enabled, title, description, period, monitors, created_at)
    SELECT lower(hex(randomblob(16))), 'status',
      CASE WHEN json_extract(value, '$.enabled') THEN 1 ELSE 0 END,
      COALESCE(NULLIF(json_extract(value, '$.title'), ''), 'Status'),
      COALESCE(json_extract(value, '$.description'), ''),
      '90d',
      COALESCE(json_extract(value, '$.monitors'), '[]'),
      CAST(unixepoch('subsec') * 1000 AS INTEGER)
    FROM settings WHERE key = 'status_page' AND json_valid(value);
  `,
  // "Angemeldet bleiben" and passkeys. Sessions of before count as remembered; the password
  // has to be confirmed again before passkeys can be added or removed.
  `
  ALTER TABLE sessions ADD COLUMN persistent INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE sessions ADD COLUMN password_confirmed_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN webauthn_user_id TEXT;
  CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT NOT NULL DEFAULT '[]',
    aaguid TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_passkeys_user ON passkeys(user_id);
  `,
];

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function migrate(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let version = row.user_version; version < MIGRATIONS.length; version++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[version] as string);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    });
  }
}

export function openDatabase(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, 'uptime.db');
  // Create the file with tight permissions before SQLite touches it. SQLite gives
  // the -wal and -shm files the permissions of the main file.
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);

  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  return db;
}
