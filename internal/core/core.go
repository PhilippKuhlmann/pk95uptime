// Package core is the PK95 Core mode: this instance is run and managed by PK95 Core (app protocol v1,
// see docs/app-protocol.md in the PK95 Core repository). Core talks to the API with a bearer token,
// reads the manifest, and receives alerts as events instead of the channels here.
package core

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"pk95uptime/internal/auth"
	"pk95uptime/internal/config"
	"pk95uptime/internal/js"
	"pk95uptime/internal/log"
	"pk95uptime/internal/loop"
	"pk95uptime/internal/monitors"
	"pk95uptime/internal/notify"
	"pk95uptime/internal/state"
)

const Protocol = 1

type MenuItem struct {
	Key   string `json:"key"`
	Label string `json:"label"`
	Icon  string `json:"icon"`
}

type Manifest struct {
	ID           string     `json:"id"`
	Name         string     `json:"name"`
	Version      string     `json:"version"`
	Protocol     int        `json:"protocol"`
	Icon         string     `json:"icon"`
	Menu         []MenuItem `json:"menu"`
	Capabilities []string   `json:"capabilities"`
	Events       []string   `json:"events"`
}

func NewManifest(version string) Manifest {
	return Manifest{
		ID:       "uptime",
		Name:     "PK95 Uptime",
		Version:  version,
		Protocol: Protocol,
		Icon:     "signal",
		Menu: []MenuItem{
			{"monitors", "Monitore", "signal"},
			{"status-pages", "Statusseiten", "globe"},
		},
		Capabilities: []string{"events", "backup"},
		Events:       []string{"monitor.down", "monitor.up", "certificate.expiring", "certificate.renewed"},
	}
}

// BearerMatches compares "Bearer <token>" in constant time.
func BearerMatches(header, token string) bool {
	given, found := strings.CutPrefix(header, "Bearer ")
	given = js.Trim(given)
	return found && given != "" && auth.ConstantTimeEquals(given, token)
}

type Event struct {
	Type       string         `json:"type"`
	Severity   string         `json:"severity"`
	Title      string         `json:"title"`
	Body       string         `json:"body"`
	Data       map[string]any `json:"data"`
	OccurredAt string         `json:"occurred_at"`
}

func AlertEvent(row *monitors.Row, alert state.Alert, at int64) (Event, error) {
	message, err := notify.AlertMessage(row, alert)
	if err != nil {
		return Event{}, err
	}
	// The channel text starts with a status emoji; Core shows the severity itself.
	_, size := utf8.DecodeRuneInString(message.Text)
	event := Event{
		Title:      strings.TrimLeftFunc(message.Text[size:], js.IsSpace),
		Data:       map[string]any{"monitorId": row.ID, "monitorName": row.Name},
		OccurredAt: time.UnixMilli(at).UTC().Format("2006-01-02T15:04:05.000Z"),
	}
	switch alert.Kind {
	case state.AlertDown:
		event.Type, event.Severity, event.Body = "monitor.down", "critical", alert.Message
	case state.AlertRecovered:
		event.Type, event.Severity = "monitor.up", "info"
		event.Data["durationMs"] = alert.DurationMs
	case state.AlertCertExpiring:
		event.Type, event.Severity = "certificate.expiring", "warning"
		event.Data["daysLeft"] = alert.DaysLeft
	case state.AlertCertRenewed:
		event.Type, event.Severity = "certificate.renewed", "info"
	}
	return event, nil
}

const requestTimeout = 10 * time.Second

type Options struct {
	// Backoff holds the waits between delivery attempts; the last value repeats.
	Backoff []time.Duration
	// MaxAge is how long an event waits for Core before it is dropped.
	MaxAge    time.Duration
	MaxQueued int
}

type queued struct {
	event    Event
	queuedAt int64
	attempts int
}

// Events sends events to PK95 Core in order, one at a time. Fire and forget for the caller; while
// Core is unreachable the events wait (at most an hour), a clear rejection drops them. It belongs to
// the holder of the loop lock.
type Events struct {
	loop    *loop.Loop
	core    config.Core
	now     func() int64
	options Options
	client  *http.Client
	queue   []*queued
	// running is closed when the sender has nothing left to do; nil while there is none.
	running chan struct{}
	stop    chan struct{}
	closed  bool
}

func NewEvents(l *loop.Loop, core config.Core, now func() int64, options Options) *Events {
	if options.Backoff == nil {
		options.Backoff = []time.Duration{5 * time.Second, 30 * time.Second, 2 * time.Minute, 10 * time.Minute}
	}
	if options.MaxAge == 0 {
		options.MaxAge = time.Hour
	}
	if options.MaxQueued == 0 {
		options.MaxQueued = 500
	}
	return &Events{loop: l, core: core, now: now, options: options, client: &http.Client{Transport: notify.NewTransport()}, stop: make(chan struct{})}
}

func (e *Events) Send(event Event) {
	if e.closed {
		return
	}
	if len(e.queue) >= e.options.MaxQueued {
		log.Warn("PK95 Core: Warteschlange voll, Ereignis " + e.queue[0].event.Type + " verworfen")
		e.queue = e.queue[1:]
	}
	e.queue = append(e.queue, &queued{event: event, queuedAt: e.now()})
	if e.running == nil {
		e.running = make(chan struct{})
		go e.work(e.running)
	}
}

func (e *Events) work(done chan struct{}) {
	e.loop.Lock()
	defer e.loop.Unlock()
	defer func() {
		e.running = nil
		close(done)
	}()
	for len(e.queue) > 0 && !e.closed {
		item := e.queue[0]
		retry := false
		e.loop.Await(func() { retry = e.deliver(item.event) })
		if retry && e.now()-item.queuedAt < e.options.MaxAge.Milliseconds() {
			wait := e.options.Backoff[min(item.attempts, len(e.options.Backoff)-1)]
			item.attempts++
			e.loop.Await(func() {
				select {
				case <-time.After(wait):
				case <-e.stop:
				}
			})
			continue
		}
		if retry {
			log.Warn(fmt.Sprintf("PK95 Core nicht erreichbar, Ereignis %s nach %d Versuchen verworfen", item.event.Type, item.attempts+1))
		}
		// A full queue may have dropped this very event meanwhile.
		if len(e.queue) > 0 && e.queue[0] == item {
			e.queue = e.queue[1:]
		}
	}
}

func (e *Events) deliver(event Event) (retry bool) {
	body, err := js.JSON(event)
	if err != nil {
		log.Error("PK95 Core: Ereignis "+event.Type+" nicht gesendet", err)
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", e.core.URL+"/api/v1/events", bytes.NewReader(body))
	if err != nil {
		return true
	}
	req.Header.Set("Authorization", "Bearer "+e.core.Token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "PK95-Uptime")
	res, err := e.client.Do(req)
	if err != nil {
		return true
	}
	_ = res.Body.Close()
	switch {
	case res.StatusCode >= 200 && res.StatusCode < 300:
		return false
	case res.StatusCode >= 500 || res.StatusCode == 429:
		return true
	}
	log.Warn(fmt.Sprintf("PK95 Core hat das Ereignis %s abgelehnt (HTTP %d)", event.Type, res.StatusCode))
	return false
}

// Drain stops retrying and waits up to timeout for a delivery in progress.
func (e *Events) Drain(timeout time.Duration) {
	if !e.closed {
		e.closed = true
		close(e.stop)
	}
	running := e.running
	if running == nil {
		return
	}
	e.loop.Await(func() {
		select {
		case <-running:
		case <-time.After(timeout):
		}
	})
}
