package demo_test

import (
	"math"
	"os"
	"path/filepath"
	"testing"

	"pk95uptime/internal/app"
	"pk95uptime/internal/config"
	"pk95uptime/internal/demo"
	"pk95uptime/internal/notify"
)

func TestDemoStartsFresh(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	volume := t.TempDir()
	files := func(pattern string) int {
		found, err := filepath.Glob(pattern)
		if err != nil {
			t.Fatal(err)
		}
		return len(found)
	}
	for range 2 {
		a, err := app.Open(&config.Config{DataDir: volume, RetentionDays: 30, Demo: true}, app.Options{Version: "1.2.3"})
		if err != nil {
			t.Fatal(err)
		}
		if err := a.Start(); err != nil {
			t.Fatal(err)
		}
		if files(volume+"/*") != 0 || files(os.TempDir()+"/*/uptime.db") != 1 {
			t.Error("the demo database is in the wrong place")
		}
		a.Loop.Do(func() {
			rows, err := a.Monitors.List()
			if err != nil || len(rows) != demo.Count() {
				t.Fatalf("%d monitors, %v", len(rows), err)
			}
			for _, row := range rows {
				detail, err := a.Monitors.Detail(&row, a.HTTP.Now(), "")
				if err != nil {
					t.Fatal(err)
				}
				// Core's numbers, as far as the history behind them allows.
				week, month, quarter := demo.Uptimes(row.Name)
				tolerance := 0.011
				if a.HTTP.Now()-row.CreatedAt < 2*24*60*60_000 {
					tolerance = 0.03
				}
				for _, c := range []struct{ got, want float64 }{{*detail.Uptime7d, week}, {*detail.Uptime30d, month}, {*detail.Uptime90d, quarter}} {
					if math.Abs(c.got-c.want) > tolerance {
						t.Errorf("%s: %v, Core shows %v", row.Name, c.got, c.want)
					}
				}
			}
			list, err := a.Channels.List()
			if err != nil || len(list) == 0 {
				t.Fatal(err)
			}
			stored, err := a.Channels.GetStored(list[0].ID)
			if err != nil {
				t.Fatal(err)
			}
			if got := a.Notifier.SendTest(*stored, notify.Message{Text: "Test"}); got != demo.NotSent {
				t.Errorf("got %q", got)
			}
			if _, err := a.Monitors.Delete(rows[0].ID); err != nil { // the next start brings it back
				t.Fatal(err)
			}
		})
		a.Stop()
		if err := a.Close(); err != nil {
			t.Fatal(err)
		}
		if files(os.TempDir()+"/*") != 0 {
			t.Error("the demo left files behind")
		}
	}
}
