package store

import (
	"database/sql"
	"os"
	"path/filepath"
	"testing"
)

// before writes a database as an older version left it.
func before(t *testing.T, version int, statements ...string) (dir string) {
	t.Helper()
	dir = t.TempDir()
	db, err := sql.Open("sqlite", filepath.Join(dir, "uptime.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range append(append([]string{}, migrations[:version]...), statements...) {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec("PRAGMA user_version = " + string(rune('0'+version))); err != nil {
		t.Fatal(err)
	}
	return dir
}

func open(t *testing.T, dir string) *DB {
	t.Helper()
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func value[T comparable](t *testing.T, db *DB, query string, want T) {
	t.Helper()
	var got T
	if err := db.QueryRow(query).Scan(&got); err != nil {
		t.Fatalf("%s: %v", query, err)
	}
	if got != want {
		t.Errorf("%s: got %v, want %v", query, got, want)
	}
}

func TestNewDatabase(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "neu")
	db := open(t, dir)
	value(t, db, "PRAGMA user_version", len(migrations))
	value(t, db, "PRAGMA journal_mode", "wal")
	value(t, db, "PRAGMA foreign_keys", 1)
	info, err := os.Stat(filepath.Join(dir, "uptime.db"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("got %v, %v", info.Mode(), err)
	}
}

func TestMigrationFromVersion1(t *testing.T) {
	dir := before(t, 1,
		`INSERT INTO monitors (id, name, type, config, interval_seconds, timeout_seconds, retries, retry_interval_seconds, status, status_since, consecutive_failures, last_check_at, last_latency_ms, last_message, created_at)
		 VALUES ('m1', 'Bestand', 'tcp', '{"type":"tcp","host":"127.0.0.1","port":1}', 60, 5, 2, 20, 'down', 1000, 3, 2000, 12, 'Verbindung abgelehnt', 500)`,
		`INSERT INTO heartbeats (monitor_id, at, status, latency_ms, message) VALUES ('m1', 2000, 'down', 12, 'Verbindung abgelehnt')`,
		`INSERT INTO daily_stats (monitor_id, day, up_checks, down_checks, latency_sum, latency_count) VALUES ('m1', '2026-11-01', 5, 1, 60, 5)`,
		`INSERT INTO incidents (id, monitor_id, started_at, resolved_at, cause) VALUES ('i1', 'm1', 1000, NULL, 'Verbindung abgelehnt')`,
		`INSERT INTO channels (id, name, type, enabled, default_for_new, config, created_at) VALUES ('c1', 'Mail', 'slack', 1, 0, '{}', 500)`,
		`INSERT INTO monitor_channels (monitor_id, channel_id) VALUES ('m1', 'c1')`,
	)
	for range 2 { // a second start changes nothing
		db := open(t, dir)
		value(t, db, "PRAGMA user_version", len(migrations))
		value(t, db, "SELECT group_name FROM monitors WHERE id = 'm1' AND name = 'Bestand' AND status = 'down' AND status_since = 1000 AND consecutive_failures = 3", "")
		for _, table := range []string{"heartbeats", "daily_stats", "incidents", "channels", "monitor_channels"} {
			value(t, db, "SELECT COUNT(*) FROM "+table, 1)
		}
		_ = db.Close()
	}
}

func TestMigrationFromVersion2(t *testing.T) {
	setting := func(value string) string {
		return "INSERT INTO settings (key, value) VALUES ('status_page', '" + value + "')"
	}
	const monitors = `[{"monitorId":"m1","publicName":"Website","group":"Dienste"}]`
	db := open(t, before(t, 2, setting(`{"enabled":true,"title":"Mein Status","description":"Hallo","monitors":`+monitors+`}`)))
	value(t, db, "SELECT monitors FROM status_pages WHERE slug = 'status' AND enabled = 1 AND title = 'Mein Status' AND description = 'Hallo' AND period = '90d' AND created_at > 1700000000000", monitors)
	// An older version started on this database still finds its page.
	value(t, db, "SELECT COUNT(*) FROM settings WHERE key = 'status_page'", 1)

	db = open(t, before(t, 2, setting(`{"enabled":false,"title":"","description":"","monitors":[]}`)))
	value(t, db, "SELECT title FROM status_pages WHERE enabled = 0", "Status")

	db = open(t, before(t, 2))
	value(t, db, "SELECT COUNT(*) FROM status_pages", 0)
}
