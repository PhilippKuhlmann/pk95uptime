package core

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"pk95uptime/internal/config"
	"pk95uptime/internal/loop"
	"pk95uptime/internal/model"
	"pk95uptime/internal/monitors"
	"pk95uptime/internal/state"
)

const token = "core-token-0123456789-abcdefghijklmnopqrstuvwxyz"

// fakeCore answers with the statuses in turn, the last one repeats; 0 means it cannot be reached.
type fakeCore struct {
	statuses []int
	calls    int
	received []string
	problems []string
}

func (f *fakeCore) RoundTrip(req *http.Request) (*http.Response, error) {
	status := f.statuses[min(f.calls, len(f.statuses)-1)]
	f.calls++
	if status == 0 {
		return nil, errors.New("connection refused")
	}
	var event Event
	if err := json.NewDecoder(req.Body).Decode(&event); err != nil {
		return nil, err
	}
	if req.Method != "POST" || req.URL.String() != "http://pk95core:8080/api/v1/events" || req.Header.Get("Authorization") != "Bearer "+token || req.Header.Get("Content-Type") != "application/json" {
		f.problems = append(f.problems, req.Method+" "+req.URL.String())
	}
	if status < 300 {
		f.received = append(f.received, event.Type)
	}
	return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("")), Request: req}, nil
}

func TestEvents(t *testing.T) {
	for _, c := range []struct {
		name     string
		statuses []int
		wait     time.Duration
		calls    int
		received []string
	}{
		{"in order, after Core was away", []int{503, 0, 429, 202}, time.Hour / 2, 5, []string{"one", "two"}},
		{"a rejected event is dropped", []int{404, 202}, time.Minute, 2, []string{"two"}},
		{"nothing waits forever", []int{0}, 2 * time.Hour, 11, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := &fakeCore{statuses: c.statuses}
				l := loop.New()
				e := NewEvents(l, config.Core{URL: "http://pk95core:8080", Token: token}, func() int64 { return time.Now().UnixMilli() }, Options{})
				e.client.Transport = f
				l.Do(func() {
					e.Send(Event{Type: "one"})
					e.Send(Event{Type: "two"})
				})
				time.Sleep(c.wait)
				synctest.Wait()
				if f.calls != c.calls || !reflect.DeepEqual(f.received, c.received) || f.problems != nil {
					t.Errorf("%d calls, received %v, problems %v", f.calls, f.received, f.problems)
				}
				l.Do(func() { e.Drain(time.Second) })
			})
		})
	}

	t.Run("drain ends the waiting", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := &fakeCore{statuses: []int{503}}
			l := loop.New()
			e := NewEvents(l, config.Core{URL: "http://pk95core:8080", Token: token}, func() int64 { return time.Now().UnixMilli() }, Options{MaxQueued: 2})
			e.client.Transport = f
			l.Do(func() { e.Send(Event{Type: "one"}) })
			synctest.Wait()
			started := time.Now()
			l.Do(func() {
				e.Drain(5 * time.Second)
				e.Send(Event{Type: "zu spät"})
			})
			if f.calls != 1 || time.Since(started) != 0 {
				t.Errorf("%d calls, %v", f.calls, time.Since(started))
			}
		})
	})
}

func TestAlertEvent(t *testing.T) {
	row := &monitors.Row{ID: "m1", Name: "Shop", Type: "certificate", Config: `{"type":"certificate","host":"shop.example","port":443,"warnDays":14}`}
	at := time.Date(2026, 11, 8, 10, 41, 0, 0, time.UTC).UnixMilli()
	const occurred = "2026-11-08T10:41:00.000Z"
	data := func(key string, value any) map[string]any {
		all := map[string]any{"monitorId": "m1", "monitorName": "Shop"}
		if key != "" {
			all[key] = value
		}
		return all
	}
	days := model.Ptr[int64](3)
	for _, c := range []struct {
		alert state.Alert
		want  Event
	}{
		{state.Alert{Kind: state.AlertDown, Message: "Verbindung abgelehnt"}, Event{"monitor.down", "critical", "Shop ist ausgefallen: Verbindung abgelehnt", "Verbindung abgelehnt", data("", nil), occurred}},
		{state.Alert{Kind: state.AlertRecovered, DurationMs: 60_000}, Event{"monitor.up", "info", "Shop ist wieder erreichbar, Ausfalldauer 1 Min.", "", data("durationMs", int64(60_000)), occurred}},
		{state.Alert{Kind: state.AlertCertExpiring, DaysLeft: days}, Event{"certificate.expiring", "warning", "Zertifikat von shop.example läuft in 3 Tagen ab", "", data("daysLeft", days), occurred}},
		{state.Alert{Kind: state.AlertCertRenewed}, Event{"certificate.renewed", "info", "Zertifikat von shop.example wurde erneuert", "", data("", nil), occurred}},
	} {
		if got, err := AlertEvent(row, c.alert, at); err != nil || !reflect.DeepEqual(got, c.want) {
			t.Errorf("got %+v, %v", got, err)
		}
	}
}

func TestBearer(t *testing.T) {
	for header, want := range map[string]bool{
		"Bearer " + token: true, "Bearer falsch": false, "Bearer ": false, token: false, "": false, "Basic " + token: false, "Bearer " + token + "x": false,
	} {
		if BearerMatches(header, token) != want {
			t.Errorf("%q: got %v", header, !want)
		}
	}
}
