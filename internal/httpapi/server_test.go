package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"pk95uptime/internal/app"
	"pk95uptime/internal/auth"
	"pk95uptime/internal/config"
	"pk95uptime/internal/httpapi"
	"pk95uptime/internal/model"
	"pk95uptime/internal/notify"
	"pk95uptime/internal/scheduler"
)

const password = "richtig-langes-passwort"

type server struct {
	*app.App
	t              *testing.T
	url, publicURL string
	// ahead is what the clock of the app is ahead of the real one, in milliseconds.
	ahead atomic.Int64
}

type setting struct {
	config  func(*config.Config)
	options func(*app.Options)
	idle    bool // the scheduler does not run
}

func start(t *testing.T, s setting) *server {
	t.Helper()
	running := &server{t: t}
	cfg := &config.Config{DataDir: t.TempDir(), RetentionDays: 30}
	if s.config != nil {
		s.config(cfg)
	}
	options := app.Options{
		Version:  "1.2.3",
		Now:      func() int64 { return time.Now().UnixMilli() + running.ahead.Load() },
		Notifier: notify.Options{Deps: notify.Deps{HTTP: refuseAll{t}}, Backoff: []time.Duration{}},
		Scheduler: scheduler.Options{
			Check:         up,
			StartJitter:   func(time.Duration) time.Duration { return 0 },
			ShutdownGrace: 100 * time.Millisecond,
		},
		Server: func(h *httpapi.Server) { h.Check = up },
	}
	if cfg.Demo {
		options.Scheduler.Check, options.Server = nil, nil
	}
	if s.options != nil {
		s.options(&options)
	}
	var err error
	if running.App, err = app.Open(cfg, options); err != nil {
		t.Fatal(err)
	}
	main, public := httptest.NewServer(running.HTTP), httptest.NewServer(running.HTTP.PublicHandler())
	running.url, running.publicURL = main.URL, public.URL
	t.Cleanup(func() {
		running.Stop()
		main.Close()
		public.Close()
		if err := running.Close(); err != nil {
			t.Error(err)
		}
	})
	if !s.idle {
		if err := running.Start(); err != nil {
			t.Fatal(err)
		}
	}
	return running
}

func up(context.Context, model.MonitorConfig, time.Duration) model.CheckResult {
	return model.CheckResult{Status: "up", LatencyMs: model.Ptr[int64](7), Message: "ok"}
}

// refuseAll stands in for the internet.
type refuseAll struct{ t *testing.T }

func (r refuseAll) RoundTrip(req *http.Request) (*http.Response, error) {
	r.t.Errorf("unexpected request to %s", req.URL.Host)
	return nil, context.Canceled
}

type client struct {
	t       *testing.T
	base    string
	cookies map[string]string
}

func (s *server) client() *client {
	return &client{t: s.t, base: s.url, cookies: map[string]string{}}
}

type result struct {
	t      *testing.T
	what   string
	status int
	header http.Header
	body   string
}

// request sends body as JSON, with the cookies and the CSRF token. headers are pairs of name and value;
// an empty value removes the header.
func (c *client) request(method, path string, body any, headers ...string) *http.Response {
	c.t.Helper()
	var payload io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			c.t.Fatal(err)
		}
		payload = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, c.base+path, payload)
	if err != nil {
		c.t.Fatal(err)
	}
	if method != "GET" && method != "HEAD" {
		if c.cookies[auth.CSRFCookie] == "" && path != "/api/auth/state" {
			c.call("GET", "/api/auth/state", nil)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(auth.CSRFHeader, c.cookies[auth.CSRFCookie])
	}
	for name, value := range c.cookies {
		req.AddCookie(&http.Cookie{Name: name, Value: value})
	}
	for i := 0; i < len(headers); i += 2 {
		if headers[i+1] == "" {
			req.Header.Del(headers[i])
		} else {
			req.Header.Set(headers[i], headers[i+1])
		}
	}
	res, err := http.DefaultTransport.RoundTrip(req)
	if err != nil {
		c.t.Fatalf("%s %s: %v", method, path, err)
	}
	for _, cookie := range res.Cookies() {
		if cookie.Value == "" {
			delete(c.cookies, cookie.Name)
		} else {
			c.cookies[cookie.Name] = cookie.Value
		}
	}
	return res
}

func (c *client) call(method, path string, body any, headers ...string) *result {
	c.t.Helper()
	res := c.request(method, path, body, headers...)
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		c.t.Fatalf("%s %s: %v", method, path, err)
	}
	return &result{c.t, method + " " + path, res.StatusCode, res.Header, string(raw)}
}

func (r *result) want(status int) *result {
	r.t.Helper()
	if r.status != status {
		r.t.Errorf("%s: status %d, want %d: %.300s", r.what, r.status, status, r.body)
	}
	return r
}

func (r *result) contains(text string) *result {
	r.t.Helper()
	if !strings.Contains(r.body, text) {
		r.t.Errorf("%s: no %q in %.300s", r.what, text, r.body)
	}
	return r
}

func (r *result) is(body string) *result {
	r.t.Helper()
	if strings.TrimSpace(r.body) != body {
		r.t.Errorf("%s: got %.300s, want %s", r.what, r.body, body)
	}
	return r
}

func into[T any](r *result) (value T) {
	r.t.Helper()
	if err := json.Unmarshal([]byte(r.body), &value); err != nil {
		r.t.Fatalf("%s: %v: %.300s", r.what, err, r.body)
	}
	return value
}

type object = map[string]any

func (s *server) setupToken() (token string) {
	s.t.Helper()
	s.Loop.Do(func() {
		var err error
		if token, err = s.Auth.PrepareSetup(); err != nil {
			s.t.Fatal(err)
		}
	})
	return token
}

func (s *server) admin() *client {
	s.t.Helper()
	c := s.client()
	c.call("POST", "/api/auth/setup", object{"setupToken": s.setupToken(), "username": "admin", "password": password}).want(200)
	return c
}

func (c *client) login(password string, headers ...string) *result {
	c.t.Helper()
	return c.call("POST", "/api/auth/login", object{"username": "admin", "password": password}, headers...)
}

func monitor(config object, change ...any) object {
	m := object{"name": "Testmonitor", "intervalSeconds": 60, "timeoutSeconds": 5, "retries": 0, "retryIntervalSeconds": 5, "config": config, "channelIds": []string{}}
	for i := 0; i < len(change); i += 2 {
		m[change[i].(string)] = change[i+1]
	}
	return m
}

var (
	httpConfig = object{"type": "http", "url": "https://www.example.com/", "method": "GET", "acceptedStatus": "200-299", "followRedirects": true, "ignoreTlsErrors": false, "certWarnDays": 14}
	pushConfig = object{"type": "push", "graceSeconds": 60}
)

// detail is the part of model.MonitorDetail the tests need; its config can only be written.
type detail struct {
	model.MonitorSummary
	PushURL *string `json:"pushUrl"`
}

func (c *client) create(input object) detail {
	c.t.Helper()
	return into[detail](c.call("POST", "/api/monitors", input).want(201))
}

func (c *client) get(id string) detail {
	c.t.Helper()
	return into[detail](c.call("GET", "/api/monitors/"+id, nil).want(200))
}

func eventually(t *testing.T, what string, condition func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !condition(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

func count(s *server, query string) (n int) {
	s.t.Helper()
	s.Loop.Do(func() {
		if err := s.DB.QueryRow(query).Scan(&n); err != nil {
			s.t.Fatal(err)
		}
	})
	return n
}
