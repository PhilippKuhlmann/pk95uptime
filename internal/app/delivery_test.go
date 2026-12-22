package app

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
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
