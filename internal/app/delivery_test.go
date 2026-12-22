package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	"pk95uptime/internal/config"
	"pk95uptime/internal/model"
	"pk95uptime/internal/notify"
	"pk95uptime/internal/scheduler"
)

// webhook stands in for a chat service that can be out of reach.
type webhook struct {
	mu       sync.Mutex
	offline  bool
	received []string
}

func (w *webhook) RoundTrip(req *http.Request) (*http.Response, error) {
	var body struct{ Content string }
	if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
		return nil, err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.offline {
		return nil, syscall.ECONNREFUSED
	}
	w.received = append(w.received, body.Content)
	return &http.Response{StatusCode: 204, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("")), Request: req}, nil
}

func (w *webhook) set(offline bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.offline = offline
}

func (w *webhook) messages() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]string(nil), w.received...)
}

func openWithChannel(t *testing.T, dir string, hook *webhook) *App {
	t.Helper()
	a, err := Open(&config.Config{DataDir: dir, RetentionDays: 30}, Options{
		Version: "1.2.3",
		Scheduler: scheduler.Options{
			Check:       func(context.Context, model.MonitorConfig, time.Duration) model.CheckResult { return isDown },
			StartJitter: func(time.Duration) time.Duration { return 0 },
		},
		Notifier: notify.Options{Deps: notify.Deps{HTTP: hook}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Start(); err != nil {
		t.Fatal(err)
	}
	return a
}

func shutDown(t *testing.T, a *App) {
	a.Stop()
	if err := a.Close(); err != nil {
		t.Error(err)
	}
}

// An outage of the chat service, or a restart, must not cost the alert.
func TestAlertsAreNotLost(t *testing.T) {
	setup := func(t *testing.T, a *App) {
		a.Loop.Do(func() {
			channel, err := a.Channels.Create(model.ChannelInput{Name: "Chat", Enabled: true,
				Config: model.ChannelConfig{Type: "discord", WebhookURL: "https://discord.com/api/webhooks/1/token"}}, a.now())
			if err != nil {
				t.Fatal(err)
			}
			in := input(tcp, func(in *model.MonitorInput) { in.Name, in.ChannelIDs = "Website", []string{channel.ID} })
			row, err := a.Monitors.Create(in, a.now())
			if err == nil {
				err = a.Scheduler.MonitorChanged(row.ID)
			}
			if err != nil {
				t.Fatal(err)
			}
		})
	}
	want := "🔴 Website ist ausgefallen: Statuscode 503"

	t.Run("the service is out of reach for a few minutes", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			hook := &webhook{offline: true}
			a := openWithChannel(t, t.TempDir(), hook)
			defer shutDown(t, a)
			setup(t, a)
			time.Sleep(5 * time.Minute)
			hook.set(false)
			time.Sleep(time.Hour)
			synctest.Wait()
			if got := hook.messages(); len(got) != 1 || !strings.HasPrefix(got[0], want) {
				t.Errorf("got %q", got)
			}
		})
	})

	t.Run("the server restarts before it could deliver", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			dir := t.TempDir()
			hook := &webhook{offline: true}
			a := openWithChannel(t, dir, hook)
			setup(t, a)
			time.Sleep(time.Second)
			shutDown(t, a)
			hook.set(false)
			a = openWithChannel(t, dir, hook)
			defer shutDown(t, a)
			time.Sleep(time.Hour)
			synctest.Wait()
			if got := hook.messages(); len(got) == 0 || !strings.HasPrefix(got[0], want) {
				t.Errorf("got %q", got)
			}
		})
	})
}

// fullDisk is an app whose database can be made unwritable, with a monitor whose result is set by the
// test.
type fullDisk struct {
	*App
	t      *testing.T
	hook   *webhook
	down   atomic.Bool
	id     string
	tables []string
}

func openFullDisk(t *testing.T, retries int64) *fullDisk {
	f := &fullDisk{t: t, hook: &webhook{}, tables: []string{"heartbeats", "outbox", "incidents", "daily_stats", "status_buckets"}}
	var err error
	f.App, err = Open(&config.Config{DataDir: t.TempDir(), RetentionDays: 30}, Options{
		Version: "1.2.3",
		Scheduler: scheduler.Options{
			Check: func(context.Context, model.MonitorConfig, time.Duration) model.CheckResult {
				if f.down.Load() {
					return isDown
				}
				return isUp
			},
			StartJitter: func(time.Duration) time.Duration { return 0 },
		},
		Notifier: notify.Options{Deps: notify.Deps{HTTP: f.hook}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Start(); err != nil {
		t.Fatal(err)
	}
	f.Loop.Do(func() {
		channel, err := f.Channels.Create(model.ChannelInput{Name: "Chat", Enabled: true,
			Config: model.ChannelConfig{Type: "discord", WebhookURL: "https://discord.com/api/webhooks/1/token"}}, f.now())
		if err != nil {
			t.Fatal(err)
		}
		row, err := f.Monitors.Create(input(tcp, func(in *model.MonitorInput) {
			in.Name, in.ChannelIDs, in.Retries, in.RetryIntervalSeconds = "Website", []string{channel.ID}, retries, 20
		}), f.now())
		if err == nil {
			err = f.Scheduler.MonitorChanged(row.ID)
		}
		if err != nil {
			t.Fatal(err)
		}
		f.id = row.ID
	})
	time.Sleep(time.Minute)
	synctest.Wait()
	return f
}

func (f *fullDisk) exec(query string) {
	f.Loop.Do(func() {
		if err := f.DB.Run(query); err != nil {
			f.t.Fatal(err)
		}
	})
}

func (f *fullDisk) full(on bool) {
	for _, table := range f.tables {
		if on {
			f.exec("CREATE TRIGGER full_" + table + " BEFORE INSERT ON " + table + " BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END")
		} else {
			f.exec("DROP TRIGGER full_" + table)
		}
	}
	if on {
		f.exec("CREATE TRIGGER full_monitors BEFORE UPDATE ON monitors BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END")
	} else {
		f.exec("DROP TRIGGER full_monitors")
	}
}

// expect waits d and compares the messages sent so far by their first words.
func (f *fullDisk) expect(d time.Duration, want ...string) {
	f.t.Helper()
	time.Sleep(d)
	synctest.Wait()
	var got []string
	for _, text := range f.hook.messages() {
		got = append(got, strings.Join(strings.Fields(text)[:4], " "))
	}
	if strings.Join(got, " | ") != strings.Join(want, " | ") {
		f.t.Fatalf("got %q, want %q", got, want)
	}
}

// open is the number of incidents without an end, and the stored status.
func (f *fullDisk) stored() (open int, status string) {
	f.Loop.Do(func() {
		if err := f.DB.QueryRow("SELECT COUNT(*) FROM incidents WHERE resolved_at IS NULL").Scan(&open); err != nil {
			f.t.Fatal(err)
		}
		row, err := f.Monitors.Get(f.id)
		if err != nil {
			f.t.Fatal(err)
		}
		status = row.Status
	})
	return open, status
}

const (
	wentDown  = "🔴 Website ist ausgefallen:"
	cameBack  = "🟢 Website ist wieder"
	wentDown2 = wentDown
)

// A full disk: nothing can be written. The alert still goes out, once, and when writing works again
// the stored state continues from what was reported.
func TestAlertWithoutWritableDatabase(t *testing.T) {
	for _, retries := range []int64{0, 2} {
		t.Run(fmt.Sprintf("an outage that goes on, %d retries", retries), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := openFullDisk(t, retries)
				defer shutDown(t, f.App)
				f.full(true)
				f.down.Store(true)
				f.expect(5*time.Minute, wentDown)
				f.full(false)
				f.expect(5*time.Minute, wentDown)
				if open, status := f.stored(); open != 1 || status != "down" {
					t.Errorf("stored: %d open incidents, %s", open, status)
				}
				f.down.Store(false)
				f.expect(2*time.Minute, wentDown, cameBack)
				if open, status := f.stored(); open != 0 || status != "up" {
					t.Errorf("stored: %d open incidents, %s", open, status)
				}
			})
		})
	}

	t.Run("an outage that ends before the retries are used up", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := openFullDisk(t, 10)
			defer shutDown(t, f.App)
			f.full(true)
			f.down.Store(true)
			f.expect(5*time.Minute, wentDown)
			f.full(false)
			f.expect(80*time.Second, wentDown)
			f.down.Store(false)
			f.expect(2*time.Minute, wentDown, cameBack)
			if open, status := f.stored(); open != 0 || status != "up" {
				t.Errorf("stored: %d open incidents, %s", open, status)
			}
		})
	})

	t.Run("a recovery reported while the database still says down", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := openFullDisk(t, 2)
			defer shutDown(t, f.App)
			f.down.Store(true)
			f.expect(5*time.Minute, wentDown)
			f.full(true)
			f.down.Store(false)
			f.expect(3*time.Minute, wentDown, cameBack)
			f.full(false)
			f.expect(3*time.Minute, wentDown, cameBack)
			if open, status := f.stored(); open != 0 || status != "up" {
				t.Errorf("stored: %d open incidents, %s", open, status)
			}
			f.down.Store(true)
			f.expect(5*time.Minute, wentDown, cameBack, wentDown2)
			if open, _ := f.stored(); open != 1 {
				t.Errorf("stored: %d open incidents", open)
			}
		})
	})
}

// A push monitor that missed its signal while the disk was full recovers with the next signal.
func TestPushRecoversAfterFullDisk(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := openFullDisk(t, 0)
		defer shutDown(t, f.App)
		var id string
		f.Loop.Do(func() {
			channels, err := f.Channels.EnabledForMonitor(f.id)
			if err != nil || len(channels) != 1 {
				t.Fatal(err)
			}
			row, err := f.Monitors.Create(input(push(10), func(in *model.MonitorInput) {
				in.Name, in.ChannelIDs = "Website", []string{channels[0].ID}
			}), f.now())
			if err == nil {
				err = f.Scheduler.MonitorChanged(row.ID)
				f.Scheduler.MonitorStopped(f.id) // only the push monitor
			}
			if err != nil {
				t.Fatal(err)
			}
			id = row.ID
		})
		signal := func() error {
			var err error
			f.Loop.Do(func() { err = f.Scheduler.RecordPush(id, scheduler.Signal{Status: "up", Message: "ok"}) })
			return err
		}
		if err := signal(); err != nil {
			t.Fatal(err)
		}
		f.full(true)
		f.expect(3*time.Minute, wentDown)
		f.full(false)
		if err := signal(); err != nil {
			t.Fatal(err)
		}
		f.expect(time.Second, wentDown, cameBack)
		f.id = id
		if open, status := f.stored(); open != 0 || status != "up" {
			t.Errorf("stored: %d open incidents, %s", open, status)
		}
	})
}
