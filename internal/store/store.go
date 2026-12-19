// Package store opens the SQLite database. The file is the one versions up to 1.8 wrote, and a
// database used by this version still opens with them.
package store

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"

	_ "modernc.org/sqlite" // driver "sqlite"
)

// DB is one connection with at most one open transaction. It is not safe for concurrent use: the
// caller holds the loop lock. Inside Transaction every call on the same DB belongs to it.
type DB struct {
	sql *sql.DB
	tx  *sql.Tx
}

// ErrNoRows is returned by QueryRow(...).Scan when nothing matches.
var ErrNoRows = sql.ErrNoRows

func Open(dataDir string) (*DB, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, err
	}
	file := filepath.Join(dataDir, "uptime.db")
	// Create the file with tight permissions before SQLite touches it. SQLite gives the -wal and
	// -shm files the permissions of the main file.
	f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	if err := errors.Join(f.Chmod(0o600), f.Close()); err != nil {
		return nil, err
	}
	dsn := (&url.URL{Scheme: "file", OmitHost: true, Path: file}).String() +
		"?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=foreign_keys(ON)&_txlock=immediate"
	handle, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	handle.SetMaxOpenConns(1)
	handle.SetConnMaxIdleTime(0)
	handle.SetConnMaxLifetime(0)
	db := &DB{sql: handle}
	if err := db.migrate(); err != nil {
		return nil, errors.Join(err, handle.Close())
	}
	return db, nil
}

func (d *DB) migrate() error {
	var version int
	if err := d.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	for ; version < len(migrations); version++ {
		err := d.Transaction(func() error {
			if _, err := d.Exec(migrations[version]); err != nil {
				return err
			}
			_, err := d.Exec(fmt.Sprintf("PRAGMA user_version = %d", version+1))
			return err
		})
		if err != nil {
			return fmt.Errorf("migration %d: %w", version+1, err)
		}
	}
	return nil
}

func (d *DB) Close() error { return d.sql.Close() }

// Checkpoint writes the WAL back into the database file.
func (d *DB) Checkpoint() error {
	var busy, log, done int
	return d.QueryRow("PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &log, &done)
}

func (d *DB) Exec(query string, args ...any) (sql.Result, error) {
	if d.tx != nil {
		return d.tx.Exec(query, args...)
	}
	return d.sql.Exec(query, args...)
}

// Run is Exec for callers that only need the error.
func (d *DB) Run(query string, args ...any) error {
	_, err := d.Exec(query, args...)
	return err
}

func (d *DB) QueryRow(query string, args ...any) *sql.Row {
	if d.tx != nil {
		return d.tx.QueryRow(query, args...)
	}
	return d.sql.QueryRow(query, args...)
}

func (d *DB) query(query string, args ...any) (*sql.Rows, error) {
	if d.tx != nil {
		return d.tx.Query(query, args...)
	}
	return d.sql.Query(query, args...)
}

// Transaction rolls back when fn fails or panics.
func (d *DB) Transaction(fn func() error) (err error) {
	tx, err := d.sql.Begin()
	if err != nil {
		return err
	}
	d.tx = tx
	done := false
	defer func() {
		d.tx = nil
		if !done {
			_ = tx.Rollback()
		}
	}()
	if err := fn(); err != nil {
		return err
	}
	done = true
	return tx.Commit()
}

// Scanner is a row to read columns from.
type Scanner interface{ Scan(dest ...any) error }

// All reads every row before it returns, so fn and the caller may query again.
func All[T any](d *DB, scan func(Scanner) (T, error), query string, args ...any) ([]T, error) {
	rows, err := d.query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []T
	for rows.Next() {
		v, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// One returns nil when nothing matches.
func One[T any](d *DB, scan func(Scanner) (T, error), query string, args ...any) (*T, error) {
	v, err := scan(d.QueryRow(query, args...))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &v, nil
}

// Value scans a single column.
func Value[T any](s Scanner) (T, error) {
	var v T
	err := s.Scan(&v)
	return v, err
}
