// Package retention deletes old data. Daily totals live far longer than raw checks, for the 90-day
// uptime figures, and resolved incidents just as long. An incident still open stays, however old.
package retention

import (
	"time"

	"pk95uptime/internal/format"
	"pk95uptime/internal/log"
	"pk95uptime/internal/loop"
	"pk95uptime/internal/monitors"
	"pk95uptime/internal/store"
)

const (
	dailyStatsDays       = 400
	resolvedIncidentDays = 400
	interval             = time.Hour
)

func Prune(db *store.DB, retentionDays, now int64) error {
	ids, err := store.All(db, store.Value[string], "SELECT id FROM monitors")
	if err != nil {
		return err
	}
	for _, id := range ids {
		// Per monitor, because that is what the (monitor_id, at) index can serve.
		if err := db.Run("DELETE FROM heartbeats WHERE monitor_id = ? AND at < ?", id, now-retentionDays*format.DayMs); err != nil {
			return err
		}
	}
	if err := monitors.NewStore(db).PruneBuckets(now); err != nil {
		return err
	}
	if err := db.Run("DELETE FROM daily_stats WHERE day < ?", format.DayKey(now, -dailyStatsDays)); err != nil {
		return err
	}
	if err := db.Run("DELETE FROM incidents WHERE resolved_at IS NOT NULL AND resolved_at < ?", now-resolvedIncidentDays*format.DayMs); err != nil {
		return err
	}
	return db.Run("DELETE FROM sessions WHERE expires_at <= ?", now)
}

// Start prunes now and every hour. The caller holds the loop lock, also when calling stop.
func Start(l *loop.Loop, db *store.DB, retentionDays int64, now func() int64) (stop func()) {
	run := func() {
		if err := Prune(db, retentionDays, now()); err != nil {
			log.Error("Bereinigung alter Daten fehlgeschlagen", err)
		}
	}
	run()
	stopped := false
	done := make(chan struct{})
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				l.Do(func() {
					if !stopped {
						run()
					}
				})
			}
		}
	}()
	return func() {
		stopped = true
		close(done)
	}
}
