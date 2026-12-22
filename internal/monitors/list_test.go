package monitors

import (
	"fmt"
	"os"
	"testing"
	"time"

	"pk95uptime/internal/format"
	"pk95uptime/internal/model"
	"pk95uptime/internal/state"
	"pk95uptime/internal/store"
)

// TestListTime measures what the monitor list costs with 100 monitors that are checked every 20 s and
// keep 30 days of history. Run with UPTIME_MEASURE=1; it prints the time per list.
func TestListTime(t *testing.T) {
	if os.Getenv("UPTIME_MEASURE") == "" {
		t.Skip("UPTIME_MEASURE is not set")
	}
	db, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := NewStore(db)
	now := time.Now().UnixMilli()
	const interval = 20_000
	for i := range 100 {
		row, err := s.Create(model.MonitorInput{Name: fmt.Sprintf("M%d", i), IntervalSeconds: 20, TimeoutSeconds: 5, RetryIntervalSeconds: 20,
			Config: model.MonitorConfig{Type: "tcp", Host: "example.com", Port: 443}}, now-30*format.DayMs)
		if err != nil {
			t.Fatal(err)
		}
		err = db.Run(`WITH RECURSIVE n(k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM n WHERE k < ?)
			INSERT INTO heartbeats (monitor_id, at, status, latency_ms) SELECT ?, ? - k * ?, CASE WHEN k % 97 = 0 THEN 'down' ELSE 'up' END, 12 FROM n`,
			30*format.DayMs/interval, row.ID, now, interval)
		if err != nil {
			t.Fatal(err)
		}
	}
	if extra := os.Getenv("UPTIME_MEASURE_SQL"); extra != "" {
		if err := db.Run(extra); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Run("ANALYZE"); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	if err := s.RebuildBuckets(now); err != nil {
		t.Fatal(err)
	}
	t.Logf("rebuild at start: %v", time.Since(start))
	list := func() {
		bars, err := s.StatusBars(now)
		if err != nil || len(bars) != 100 {
			t.Fatal(err)
		}
		rows, err := s.List()
		if err != nil {
			t.Fatal(err)
		}
		for i := range rows {
			if _, err := s.Summary(&rows[i], now); err != nil {
				t.Fatal(err)
			}
		}
	}
	list() // warm the cache
	const runs = 10
	start = time.Now()
	for range runs {
		list()
	}
	t.Logf("%d heartbeats, %v per list", 100*30*format.DayMs/interval, time.Since(start)/runs)
	if os.Getenv("UPTIME_MEASURE_PARTS") != "" {
		rows, _ := s.List()
		part := func(name string, fn func()) {
			start := time.Now()
			fn()
			t.Logf("%s: %v", name, time.Since(start))
		}
		part("bars", func() { _, _ = s.StatusBars(now) })
		part("uptime", func() {
			for i := range rows {
				_, _ = s.uptimeSince(rows[i].ID, now-format.DayMs)
			}
		})
		part("beats", func() {
			for i := range rows {
				_, _ = s.beats(rows[i].ID)
			}
		})
	}
}

// The running totals must give exactly what counting the heartbeats gives.
func TestBucketsMatchHeartbeats(t *testing.T) {
	db, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := NewStore(db)
	now := int64(1_797_000_000_000) + 12_345
	row, err := s.Create(model.MonitorInput{Name: "M", IntervalSeconds: 20, TimeoutSeconds: 5, RetryIntervalSeconds: 20, Retries: 1,
		Config: model.MonitorConfig{Type: "tcp", Host: "example.com", Port: 443}}, now-2*format.DayMs)
	if err != nil {
		t.Fatal(err)
	}
	statuses := []string{"up", "up", "warn", "down", "pending", "up", "down"}
	for k := range int64(6000) {
		at := now - 30*60*60*1000 + k*17_777
		if at >= now-time.Minute.Milliseconds() {
			break
		}
		if err := db.Run("INSERT INTO heartbeats (monitor_id, at, status) VALUES (?, ?, ?)", row.ID, at, statuses[k%int64(len(statuses))]); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.RebuildBuckets(now - 10*time.Minute.Milliseconds()); err != nil {
		t.Fatal(err)
	}
	// And a few checks the normal way, which add to the totals.
	for k, status := range []string{"down", "down", "up", "up"} {
		if _, err := s.ApplyResult(row.ID, state.Outcome{CheckResult: model.CheckResult{Status: status, Message: "x"}, At: now - int64(4-k)*1000}, ApplyOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	for _, at := range []int64{now, now - 7*60*1000, now + 25*60*1000, now/StatusBarMs*StatusBarMs + format.DayMs} {
		var good, bad int64
		err := db.QueryRow(`SELECT COALESCE(SUM(status IN ('up', 'warn')), 0), COALESCE(SUM(status = 'down'), 0)
			FROM heartbeats WHERE monitor_id = ? AND at > ?`, row.ID, at-format.DayMs).Scan(&good, &bad)
		if err != nil {
			t.Fatal(err)
		}
		got, err := s.uptimeSince(row.ID, at-format.DayMs)
		if want := format.Percent(good, good+bad); err != nil || (got == nil) != (want == nil) || got != nil && *got != *want {
			t.Errorf("uptime at %d: got %v, want %v (%v)", at, got, want, err)
		}
		bars, err := s.StatusBars(at)
		if err != nil {
			t.Fatal(err)
		}
		first := statusBarStart(at)
		for i, bar := range bars[row.ID] {
			var up, warn, down int64
			err := db.QueryRow(`SELECT COALESCE(SUM(status = 'up'), 0), COALESCE(SUM(status = 'warn'), 0), COALESCE(SUM(status = 'down'), 0)
				FROM heartbeats WHERE monitor_id = ? AND at >= ? AND at < ?`, row.ID, first+int64(i)*StatusBarMs, first+int64(i+1)*StatusBarMs).Scan(&up, &warn, &down)
			if err != nil {
				t.Fatal(err)
			}
			if bar.Up != up || bar.Warn != warn || bar.Down != down {
				t.Errorf("bar %d at %d: got %+v, want %d/%d/%d", i, at, bar, up, warn, down)
			}
		}
	}
}
