package httpapi_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"pk95uptime/internal/app"
	"pk95uptime/internal/config"
	"pk95uptime/internal/httpapi"
	"pk95uptime/internal/model"
)

func TestHealth(t *testing.T) {
	s := start(t, setting{idle: true})
	s.client().call("GET", "/api/health", nil).want(503).is(`{"ok":false,"schedulerRunning":false}`)
	s.Loop.Do(func() {
		if err := s.Scheduler.Start(); err != nil {
			t.Fatal(err)
		}
	})
	s.client().call("GET", "/api/health", nil).want(200).is(`{"ok":true,"schedulerRunning":true}`)
}

func TestMonitors(t *testing.T) {
	s := start(t, setting{})
	admin := s.admin()
	for target, config := range map[string]object{
		"https://www.example.com/": httpConfig,
		"example.com:22":           {"type": "tcp", "host": "example.com", "port": 22},
		"[2001:db8::1]:22":         {"type": "tcp", "host": "2001:db8::1", "port": 22},
		"192.0.2.1":                {"type": "ping", "host": "192.0.2.1"},
		"example.com (A)":          {"type": "dns", "host": "example.com", "recordType": "A"},
		"example.com:443":          {"type": "certificate", "host": "example.com", "port": 443, "warnDays": 14},
	} {
		if got := admin.create(monitor(config)); got.Target != target || got.PushURL != nil {
			t.Errorf("target %q, want %q", got.Target, target)
		}
	}

	admin.call("POST", "/api/monitors", monitor(object{"type": "ping", "host": "-oProxyCommand=x"})).want(400).contains("config.host")
	admin.call("POST", "/api/monitors", monitor(httpConfig, "channelIds", []string{"gibt-es-nicht"})).want(400).contains("channelIds")

	m := admin.create(monitor(httpConfig, "group", "  Büro "))
	path := "/api/monitors/" + m.ID
	if m.Group != "Büro" {
		t.Errorf("group %q", m.Group)
	}
	eventually(t, "the first check", func() bool { return admin.get(m.ID).Status == "up" })
	admin.call("PUT", path, monitor(httpConfig, "name", "Neu")).want(200).contains(`"name":"Neu"`)
	admin.call("POST", path+"/pause", nil).want(200).contains(`"status":"paused"`)
	admin.call("POST", path+"/check-now", nil).want(409)
	admin.call("POST", path+"/resume", nil).want(200)
	admin.call("POST", path+"/check-now", nil).want(200).contains(`"status":"up"`)
	before := len(into[[]model.MonitorListItem](admin.call("GET", "/api/monitors", nil)))
	admin.call("POST", "/api/monitors/test", object{"timeoutSeconds": 5, "config": httpConfig}).want(200).contains(`"status":"up"`)
	if after := len(into[[]model.MonitorListItem](admin.call("GET", "/api/monitors", nil))); after != before {
		t.Error("a test run saved a monitor")
	}
	admin.call("DELETE", path, nil).want(200)
	admin.call("GET", path, nil).want(404)

	a, b := admin.create(monitor(httpConfig, "group", "Alt")), admin.create(monitor(httpConfig, "group", "Alt"))
	admin.call("POST", "/api/monitors/groups/rename", object{"from": "Alt", "to": "Neu"}).want(200)
	if admin.get(a.ID).Group != "Neu" || admin.get(b.ID).Group != "Neu" {
		t.Error("not renamed")
	}
	admin.call("POST", "/api/monitors/groups/rename", object{"from": "Alt", "to": "Neu"}).want(404)
}

func TestHistory(t *testing.T) {
	s := start(t, setting{idle: true})
	admin := s.admin()
	m := admin.create(monitor(httpConfig))
	const hour = int64(60 * 60_000)
	now := time.Now().UnixMilli()
	s.Loop.Do(func() {
		for _, beat := range []struct {
			ago     int64
			status  string
			latency any
		}{{3 * hour, "up", 10}, {3*hour - 1000, "warn", 30}, {3*hour - 2000, "down", nil}, {1000, "up", 20}} {
			if err := s.DB.Run("INSERT INTO heartbeats (monitor_id, at, status, latency_ms, message) VALUES (?, ?, ?, ?, '')", m.ID, now-beat.ago, beat.status, beat.latency); err != nil {
				t.Fatal(err)
			}
		}
	})
	up, down, warn := int64(0), int64(0), int64(0)
	points := into[[]model.HistoryPoint](admin.call("GET", "/api/monitors/"+m.ID+"/history?range=24h", nil).want(200))
	for _, p := range points {
		up, down, warn = up+p.Up, down+p.Down, warn+p.Warn
	}
	if len(points) > 300 || up != 3 || down != 1 || warn != 1 {
		t.Errorf("%d points, %d up, %d down, %d warn", len(points), up, down, warn)
	}
	if points := into[[]model.HistoryPoint](admin.call("GET", "/api/monitors/"+m.ID+"/history?range=1h", nil).want(200)); len(points) != 1 || *points[0].AvgMs != 20 {
		t.Errorf("got %+v", points)
	}
	admin.call("GET", "/api/monitors/"+m.ID+"/history?range=9y", nil).want(400)
	if list := into[[]model.MonitorListItem](admin.call("GET", "/api/monitors", nil)); len(list) != 1 || len(list[0].Bars24h) != 48 {
		t.Errorf("got %+v", list)
	}
}

func TestChannels(t *testing.T) {
	replies := &telegramServer{}
	s := start(t, setting{idle: true, options: func(o *app.Options) { o.Notifier.Deps.HTTP = replies }})
	admin := s.admin()
	const token = "123456789:AAEhBOsecretsecretsecretsecretXYZ"
	channel := func(config object) object {
		return object{"name": "Kanal", "enabled": true, "defaultForNewMonitors": false, "config": config}
	}
	telegram := into[model.Channel](admin.call("POST", "/api/channels", channel(object{"type": "telegram", "botToken": token, "chatId": "1"})).want(201))
	slack := into[model.Channel](admin.call("POST", "/api/channels", channel(object{"type": "slack", "webhookUrl": "https://hooks.slack.com/services/T/B/secret"})).want(201))
	admin.call("POST", "/api/channels", channel(object{"type": "discord", "webhookUrl": "https://evil.example/api/webhooks/1/x"})).want(400).contains("config.webhookUrl")
	path := "/api/channels/" + telegram.ID
	// A failed delivery is an answer, not an error; the token is scrubbed from it.
	replies.status, replies.body = 401, "Fehler mit "+token
	answers := []*result{
		admin.call("PUT", path, channel(object{"type": "telegram", "botToken": "", "chatId": "2"})).want(200).contains(`"secretsSet":["botToken"]`),
		admin.call("POST", path+"/test", nil).contains("HTTP 401"),
		admin.call("GET", "/api/channels", nil).want(200).contains("HTTP 401"),
	}
	const chats = "/api/channels/telegram/chats"
	answers = append(answers, admin.call("POST", chats, object{"botToken": token}).want(400).contains("config.botToken"))
	replies.status = 500
	answers = append(answers, admin.call("POST", chats, object{"botToken": token}).want(502))
	for _, answer := range answers {
		if strings.Contains(answer.body, "secretsecret") {
			t.Errorf("%s shows the token: %s", answer.what, answer.body)
		}
	}

	replies.status, replies.body, replies.paths = 200, `{"ok":true,"result":[{"message":{"chat":{"id":42,"type":"private","first_name":"Alex"}}}]}`, nil
	const found = `[{"id":"42","name":"Alex","kind":"private"}]`
	admin.call("POST", chats, object{"botToken": "  " + token + "  "}).want(200).is(found)
	admin.call("POST", chats, object{"channelId": telegram.ID}).want(200).is(found)
	if len(replies.paths) != 2 || !strings.Contains(replies.paths[1], token) {
		t.Errorf("asked %v", replies.paths)
	}
	admin.call("POST", chats, object{}).want(400).contains("config.botToken")
	admin.call("POST", chats, object{"channelId": slack.ID}).want(400)
	admin.call("POST", chats, object{"channelId": "gibt-es-nicht"}).want(404)
	if len(replies.paths) != 2 {
		t.Error("asked Telegram without a token")
	}
	admin.call("DELETE", path, nil).want(200)
	admin.call("DELETE", path, nil).want(404)
}

type telegramServer struct {
	status int
	body   string
	paths  []string
}

func (s *telegramServer) RoundTrip(req *http.Request) (*http.Response, error) {
	s.paths = append(s.paths, req.URL.Path)
	return &http.Response{StatusCode: s.status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(s.body)), Request: req}, nil
}

func TestPush(t *testing.T) {
	s := start(t, setting{config: func(c *config.Config) { c.PublicURL = "https://uptime.example.com" }})
	admin := s.admin()
	m := admin.create(monitor(pushConfig))
	token, found := strings.CutPrefix(*m.PushURL, "https://uptime.example.com/api/push/")
	if !found || len(token) != 43 {
		t.Fatalf("got %s", *m.PushURL)
	}
	path := "/api/push/" + token
	c := s.client()
	c.call("GET", path+"?status=down&msg=Kein%20Platz%0Amehr"+strings.Repeat("x", 300)+"&ping=abc", nil).want(200).is(`{"ok":true}`)
	got := admin.get(m.ID)
	if got.Status != "down" || !strings.HasPrefix(*got.LastMessage, "Kein Platz mehrx") || len(*got.LastMessage) > 203 || got.LastLatencyMs != nil {
		t.Errorf("got %+v", got)
	}
	if incidents := into[[]model.Incident](admin.call("GET", "/api/monitors/"+m.ID+"/incidents", nil)); len(incidents) != 1 || incidents[0].ResolvedAt != nil {
		t.Errorf("got %+v", incidents)
	}
	// A cronjob sends no token, no JSON and perhaps a strange origin.
	c.call("POST", path+"?ping=12", nil, "Content-Type", "", "X-CSRF-Token", "", "Origin", "https://cron.example").want(200)
	if got := admin.get(m.ID); got.Status != "up" || *got.LastLatencyMs != 12 {
		t.Errorf("got %+v", got)
	}
	c.call("GET", path+"?status=kaputt", nil).want(400)
	c.call("GET", "/api/push/"+strings.Repeat("x", 43), nil).want(404)
	admin.call("POST", "/api/monitors/"+m.ID+"/check-now", nil).want(400)
	admin.call("POST", "/api/monitors/"+m.ID+"/pause", nil).want(200)
	c.call("GET", path+"?status=down", nil).want(200)
	if got := admin.get(m.ID); got.Status != "paused" {
		t.Errorf("got %s", got.Status)
	}
	statuses := map[int]int{}
	for range 70 {
		statuses[c.call("GET", path, nil).status]++
	}
	if statuses[200] > 60 || statuses[429] == 0 {
		t.Errorf("got %v", statuses)
	}
}

func TestStatusPages(t *testing.T) {
	// Distinctive values, so that a search over the answer proves their absence.
	const secretHost, secretMessage, secretLatency = "geheimer-host.intern.example", "Interner-Fehler-XYZ", 987654
	s := start(t, setting{idle: true})
	admin, visitor := s.admin(), s.client()
	visitor.call("GET", "/api/public/status", nil).want(200).is(`{"enabled":false}`)
	visitor.call("GET", "/api/public/status/gibt-es-nicht", nil).want(200).is(`{"enabled":false}`)

	var monitors []detail
	for _, config := range []object{{"type": "tcp", "host": secretHost, "port": 54321}, pushConfig, httpConfig} {
		m := admin.create(monitor(config, "name", "Interner Name", "group", "Geheime-Gruppe"))
		monitors = append(monitors, m)
		s.Loop.Do(func() {
			if err := s.DB.Run("UPDATE monitors SET status = 'down', last_message = ?, last_latency_ms = ? WHERE id = ?", secretMessage, secretLatency, m.ID); err != nil {
				t.Fatal(err)
			}
			if err := s.DB.Run("INSERT INTO incidents (id, monitor_id, started_at, cause) VALUES (?, ?, ?, ?)", "i-"+m.ID, m.ID, time.Now().UnixMilli()-1000, secretMessage); err != nil {
				t.Fatal(err)
			}
		})
	}
	page := func(slug string, change ...any) object {
		p := object{"slug": slug, "enabled": true, "title": "Unser Status", "description": "Beschreibung", "range": "90d", "monitors": []object{
			{"monitorId": monitors[0].ID, "publicName": "Website", "group": "Dienste"},
			{"monitorId": monitors[1].ID, "publicName": "Backup", "group": "Technik"},
		}}
		for i := 0; i < len(change); i += 2 {
			p[change[i].(string)] = change[i+1]
		}
		return p
	}
	created := into[model.StatusPage](admin.call("POST", "/api/status-pages", page("homelab")).want(201))
	for _, path := range []string{"/api/public/status", "/api/public/status/homelab", "/api/public/status/HomeLab"} {
		answer := visitor.call("GET", path, nil).want(200)
		if answer.header.Get("Cache-Control") != "public, max-age=30" {
			t.Errorf("%s: %s", path, answer.header.Get("Cache-Control"))
		}
		hidden := []string{secretHost, "54321", secretMessage, fmt.Sprint(secretLatency), "Interner Name", "Geheime-Gruppe", "/api/push/", created.ID, "message", "config", "latency"}
		for _, m := range monitors {
			hidden = append(hidden, m.ID)
		}
		for _, text := range hidden {
			if strings.Contains(strings.ToLower(answer.body), strings.ToLower(text)) {
				t.Errorf("%s shows %s", path, text)
			}
		}
		// The exact shape, so that a new field fails this test by default.
		got := into[struct {
			Groups []struct {
				Name     string
				Monitors []map[string]any
			}
			Incidents []map[string]any
			Overall   string
		}](answer)
		keys := func(m map[string]any) string {
			var list []string
			for key := range m {
				list = append(list, key)
			}
			slices.Sort(list)
			return strings.Join(list, " ")
		}
		if keys(into[map[string]any](answer)) != "description enabled groups incidents overall range title updatedAt" || len(got.Groups) != 2 || got.Overall != "outage" ||
			keys(got.Groups[0].Monitors[0]) != "bars key name status uptime" || len(got.Groups[0].Monitors[0]["bars"].([]any)) != 90 ||
			len(got.Incidents) != 2 || keys(got.Incidents[0]) != "monitorName resolvedAt startedAt" {
			t.Errorf("%s: %.500s", path, answer.body)
		}
	}

	path := "/api/status-pages/" + created.ID
	admin.call("POST", "/api/status-pages", page("homelab")).want(400).contains(`"slug"`)
	admin.call("POST", "/api/status-pages", page("zweite", "monitors", []object{{"monitorId": "gibt-es-nicht", "publicName": "X", "group": ""}})).want(400)
	admin.call("PUT", path, page("homelab", "title", "Neu", "range", "24h")).want(200)
	visitor.call("GET", "/api/public/status/homelab", nil).contains(`"title":"Neu"`) // despite the cache
	admin.call("DELETE", "/api/monitors/"+monitors[0].ID, nil).want(200)
	if got := visitor.call("GET", "/api/public/status/homelab", nil); strings.Contains(got.body, "Website") {
		t.Error("a deleted monitor stays on the page")
	}
	admin.call("PUT", path, page("homelab", "enabled", false, "monitors", []object{})).want(200)
	visitor.call("GET", "/api/public/status/homelab", nil).is(`{"enabled":false}`)
	admin.call("DELETE", path, nil).want(200)
	admin.call("DELETE", path, nil).want(404)
}

// stream reads the live events of a session.
type stream struct {
	t      *testing.T
	events chan string // "name data", closed at the end of the stream
	cancel func()
}

func (c *client) stream() *stream {
	c.t.Helper()
	res := c.request("GET", "/api/events", nil)
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "text/event-stream" {
		c.t.Fatalf("status %d, %v", res.StatusCode, res.Header)
	}
	s := &stream{c.t, make(chan string, 1000), func() { _ = res.Body.Close() }}
	go func() {
		defer close(s.events)
		lines := bufio.NewScanner(res.Body)
		name := ""
		for lines.Scan() {
			if value, found := strings.CutPrefix(lines.Text(), "event: "); found {
				name = value
			} else if value, found := strings.CutPrefix(lines.Text(), "data: "); found {
				s.events <- name + " " + value
			}
		}
	}()
	s.next("ping {}")
	return s
}

// next waits for an event starting with text, or for the end of the stream if text is "".
func (s *stream) next(text string) string {
	s.t.Helper()
	timeout := time.After(5 * time.Second)
	for {
		select {
		case event, open := <-s.events:
			if !open && text != "" {
				s.t.Fatalf("the stream ended before %q", text)
			}
			if !open || text != "" && strings.HasPrefix(event, text) {
				return event
			}
		case <-timeout:
			s.t.Fatalf("no %q", text)
		}
	}
}

func TestEvents(t *testing.T) {
	s := start(t, setting{})
	admin, other := s.admin(), s.client()
	other.login(password).want(200)
	size := func() (n int) {
		s.Loop.Do(func() { n = s.Bus.Size() })
		return n
	}

	own, foreign := admin.stream(), other.stream()
	m := admin.create(monitor(httpConfig, "name", "Live"))
	for {
		event, _ := strings.CutPrefix(own.next("monitor "), "monitor ")
		var got model.MonitorSummary
		if err := json.Unmarshal([]byte(event), &got); err != nil || got.ID != m.ID || got.Name != "Live" {
			t.Fatalf("got %s, %v", event, err)
		}
		if got.Status == "up" && len(got.Beats) == 1 {
			break
		}
	}
	admin.call("DELETE", "/api/monitors/"+m.ID, nil).want(200)
	if got := own.next("deleted "); got != `deleted {"id":"`+m.ID+`"}` {
		t.Errorf("got %s", got)
	}

	// A new password ends the streams of all other sessions at once, logging out the own.
	admin.call("POST", "/api/auth/password", object{"currentPassword": password, "newPassword": "ganz-neues-passwort"}).want(200)
	foreign.next("")
	eventually(t, "the foreign stream to unsubscribe", func() bool { return size() == 1 })
	admin.call("POST", "/api/auth/logout", nil).want(200)
	own.next("")
	eventually(t, "the own stream to unsubscribe", func() bool { return size() == 0 })

	admin.login("ganz-neues-passwort").want(200)
	for range 5 {
		admin.call("HEAD", "/api/events", nil).want(200)
	}
	if size() != 0 {
		t.Error("HEAD opened a stream")
	}
	left := admin.stream()
	left.cancel()
	eventually(t, "a closed connection to unsubscribe", func() bool { return size() == 0 })
	last := admin.stream()
	s.Stop()
	last.next("")
}

func TestEventKeepalive(t *testing.T) {
	s := start(t, setting{idle: true, options: func(o *app.Options) {
		o.Server = func(h *httpapi.Server) { h.SSEKeepalive = 20 * time.Millisecond }
	}})
	admin := s.admin()
	stream := admin.stream()
	stream.next("ping {}")
	// An expired session ends with the next keepalive.
	s.ahead.Add((13 * time.Hour).Milliseconds())
	stream.next("")
}

func TestSlowCheckHoldsUpNobody(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	s := start(t, setting{idle: true, options: func(o *app.Options) {
		o.Server = func(h *httpapi.Server) {
			h.Check = func(context.Context, model.MonitorConfig, time.Duration) model.CheckResult {
				close(started)
				<-release
				return model.CheckResult{Status: "up"}
			}
		}
	}})
	admin := s.admin()
	done := make(chan struct{})
	go func() {
		defer close(done)
		admin.call("POST", "/api/monitors/test", object{"timeoutSeconds": 5, "config": httpConfig}).want(200)
	}()
	<-started
	s.client().call("GET", "/api/auth/state", nil).want(200)
	close(release)
	<-done
}
