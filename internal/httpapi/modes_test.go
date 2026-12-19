package httpapi_test

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"pk95uptime/internal/app"
	"pk95uptime/internal/config"
	"pk95uptime/internal/demo"
	"pk95uptime/internal/model"
	"pk95uptime/internal/passkeys/softkey"
	"pk95uptime/internal/store"
)

// build is what Vite leaves behind, in small.
func build() fstest.MapFS {
	web := fstest.MapFS{".vite/manifest.json": {Data: []byte(`{
		"index.html": {"file": "assets/index-1.js", "css": ["assets/index-1.css"], "isEntry": true, "dynamicImports": ["src/App.tsx", "src/public/PublicStatus.tsx"]},
		"src/App.tsx": {"file": "assets/App-1.js", "css": ["assets/App-1.css"], "imports": ["index.html", "_StatusSymbol-1.js"]},
		"src/public/PublicStatus.tsx": {"file": "assets/PublicStatus-1.js", "css": ["assets/PublicStatus-1.css"], "imports": ["index.html", "_StatusSymbol-1.js"]},
		"_StatusSymbol-1.js": {"file": "assets/StatusSymbol-1.js"}}`)}}
	for _, name := range []string{"favicon.svg", "ui/theme.js", "ui/logos/uptime.svg", "ui/logos/core.svg", "assets/index-1.js", "assets/index-1.css", "assets/App-1.js", "assets/App-1.css", "assets/PublicStatus-1.js", "assets/PublicStatus-1.css", "assets/StatusSymbol-1.js"} {
		web[name] = &fstest.MapFile{Data: []byte("/* " + name + " */")}
	}
	web["index.html"] = &fstest.MapFile{Data: []byte(`<!doctype html><div id="root"></div>`)}
	return web
}

func withWeb(o *app.Options) { o.Web = build() }

const root = `<div id="root">`

// raw sends a request line as it is, which the HTTP client of Go would clean up.
func raw(t *testing.T, base, target string) (status int, body string) {
	t.Helper()
	conn, err := net.Dial("tcp", strings.TrimPrefix(base, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := io.WriteString(conn, "GET "+target+" HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	res, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	content, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return res.StatusCode, string(content)
}

func TestInterface(t *testing.T) {
	s := start(t, setting{idle: true, options: withWeb})
	c := s.client()
	for _, path := range []string{"/", "/monitors/123", "/status", "/account"} {
		if r := c.call("GET", path, nil).want(200).contains(root); r.header.Get("Cache-Control") != "no-cache" || r.header.Get("Content-Type") != "text/html; charset=utf-8" {
			t.Errorf("%s: %v", path, r.header)
		}
	}
	if r := c.call("GET", "/assets/App-1.js", nil).want(200); !strings.Contains(r.header.Get("Cache-Control"), "immutable") || !strings.HasPrefix(r.header.Get("Content-Type"), "text/javascript") {
		t.Errorf("got %v", r.header)
	}
	c.call("GET", "/assets/fehlt.js", nil).want(404)
	for _, target := range []string{"/../../../../etc/passwd", "/..%2f..%2fetc%2fpasswd", "/assets/../../etc/passwd"} {
		if _, body := raw(t, s.url, target); strings.Contains(body, "root:") {
			t.Errorf("%s leaves the web root", target)
		}
	}
}

func TestPublicPort(t *testing.T) {
	s := start(t, setting{idle: true, options: withWeb})
	admin := s.admin()
	m := admin.create(monitor(pushConfig))
	admin.call("POST", "/api/status-pages", object{"slug": "homelab", "enabled": true, "title": "HomeLab", "description": "", "range": "24h", "monitors": []object{{"monitorId": m.ID, "publicName": "Sicherung", "group": ""}}}).want(201)
	pushPath := (*m.PushURL)[strings.Index(*m.PushURL, "/api/push/"):]

	visitor := s.client()
	visitor.base = s.publicURL
	for _, path := range []string{"/status", "/status/", "/status/homelab"} {
		visitor.call("GET", path, nil).want(200).contains(root)
	}
	visitor.call("GET", "/api/public/status", nil).want(200).contains(`"title":"HomeLab"`)
	visitor.call("GET", "/api/public/status/homelab", nil).want(200).contains("Sicherung")
	for _, path := range []string{"/favicon.svg", "/ui/theme.js", "/ui/logos/uptime.svg", "/assets/index-1.js", "/assets/index-1.css", "/assets/PublicStatus-1.js", "/assets/PublicStatus-1.css", "/assets/StatusSymbol-1.js"} {
		visitor.call("GET", path, nil).want(200)
		visitor.call("HEAD", path, nil).want(200)
	}

	// Everything else is a 404, also for someone signed in.
	admin.base = s.publicURL
	for _, c := range []*client{visitor, admin} {
		for _, path := range []string{"/", "/index.html", "/monitors", "/login", "/account", "/assets/App-1.js", "/assets/App-1.css", "/.vite/manifest.json", "/ui/logos/core.svg", "/status/homelab/extra", "/status/a_b", "/api/public/statuses", pushPath, "/login/passkey/options", "/core/health"} {
			c.call("GET", path, nil).want(404).is("Nicht gefunden")
		}
		c.cookies["uptime_csrf"] = "x" // there is no state to ask for here
		c.call("POST", "/api/public/status/homelab", nil).want(404)
		c.call("POST", pushPath, nil).want(404)
		for _, route := range s.HTTP.Routes() {
			method, path, _ := strings.Cut(route, " ")
			if strings.HasPrefix(path, "/api/public/") {
				continue
			}
			if method == "ALL" {
				method = "GET"
			}
			c.call(method, strings.NewReplacer(":id", "abc", ":token", "abc").Replace(path), nil).want(404).is("Nicht gefunden")
		}
	}
	for _, target := range []string{"/status/../api/monitors", "/status/%2e%2e/api/monitors", "/status/..%2fapi%2fmonitors", "/api/public/status/..%2f..%2fmonitors", "//api/monitors"} {
		if status, _ := raw(t, s.publicURL, target); status != 404 {
			t.Errorf("%s: %d", target, status)
		}
	}
	admin.base = s.url
	if got := admin.get(m.ID); got.LastCheckAt != nil {
		t.Error("a push signal got through")
	}
}

func TestCoreMode(t *testing.T) {
	s := start(t, setting{
		config: func(c *config.Config) {
			c.Core = &config.Core{URL: "http://pk95core:8080", Token: strings.Repeat("t", 40)}
			c.UI = &config.UIURL{Origin: "https://ui.example.com", RPID: "ui.example.com"}
		},
		options: withWeb,
	})
	bearer := []string{"Authorization", "Bearer " + strings.Repeat("t", 40)}
	c := s.client()
	c.call("GET", "/core/health", nil).want(200).contains(`"version":"1.2.3"`)
	manifest := into[map[string]any](c.call("GET", "/core/manifest", nil, bearer...).want(200))
	if manifest["id"] != "uptime" || manifest["protocol"] != 1.0 || manifest["version"] != "1.2.3" {
		t.Errorf("got %v", manifest)
	}
	c.call("POST", "/core/backup/prepare", nil, bearer...).want(204)
	for _, header := range [][]string{nil, {"Authorization", "Bearer falsch"}} {
		c.call("GET", "/core/manifest", nil, header...).want(401)
		c.call("POST", "/core/backup/prepare", nil, header...).want(401)
		c.call("GET", "/api/monitors", nil, header...).want(401)
	}
	c.call("POST", "/api/monitors", monitor(httpConfig, "name", "Über Core"), bearer...).want(201)
	c.call("GET", "/api/monitors", nil, bearer...).want(200).contains("Über Core")

	// No accounts of its own.
	if r := c.call("GET", "/api/auth/state", nil).want(200).contains(`"csrfToken":null`).contains(`"setupRequired":false`); r.header.Get("Set-Cookie") != "" {
		t.Error("sets a cookie")
	}
	for _, path := range []string{"setup", "login", "logout", "password"} {
		c.call("POST", "/api/auth/"+path, object{"username": "admin", "password": password}).want(403)
	}
	for _, path := range []string{"/login/passkey/options", "/account/passkeys"} {
		c.call("GET", path, nil).want(404)
	}

	// Of the interface only the status pages are left.
	c.call("GET", "/api/public/status", nil).want(200)
	for _, path := range []string{"/", "/login", "/monitors", "/settings"} {
		c.call("GET", path, nil).want(404).contains("über PK95 Core verwaltet")
	}
	for _, path := range []string{"/status", "/status/main", "/assets/index-1.js", "/favicon.svg", "/ui/theme.js", "/ui/logos/uptime.svg"} {
		c.call("GET", path, nil).want(200)
	}

	alone := start(t, setting{idle: true}).client()
	alone.call("GET", "/core/health", nil).want(404)
	alone.call("GET", "/core/manifest", nil, bearer...).want(404)
}

// rows is the whole database except the sessions, which logging in and out changes.
func rows(s *server) map[string][]string {
	s.t.Helper()
	all := map[string][]string{}
	s.Loop.Do(func() {
		list := func(query string) []string {
			s.t.Helper()
			values, err := store.All(s.DB, store.Value[string], query)
			if err != nil {
				s.t.Fatal(err)
			}
			return values
		}
		for _, table := range list("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'sessions'") {
			columns := list("SELECT 'quote(' || name || ')' FROM pragma_table_info('" + table + "')")
			all[table] = list("SELECT " + strings.Join(columns, " || ',' || ") + " FROM " + table)
		}
	})
	if len(all) < 6 {
		s.t.Fatalf("only %d tables", len(all))
	}
	return all
}

func TestDemo(t *testing.T) {
	volume := t.TempDir()
	s := start(t, setting{config: func(c *config.Config) { c.Demo, c.DataDir = true, volume }, idle: true, options: withWeb})
	c := s.client()
	c.call("GET", "/api/auth/state", nil).want(200).contains(`"demo":true`).contains(`"setupRequired":false`)
	c.call("POST", "/api/auth/login", object{"username": demo.Username, "password": demo.Password}).want(200).contains(`"demo":true`)
	list := into[[]model.MonitorListItem](c.call("GET", "/api/monitors", nil).want(200))
	states := map[string]int{}
	for _, m := range list {
		states[m.Status]++
		if len(m.Bars24h) != 48 {
			t.Errorf("%s: %d bars", m.Name, len(m.Bars24h))
		}
	}
	if len(list) < 10 || states["down"] != 1 || states["warn"] != 1 || states["pending"] != 0 {
		t.Errorf("got %v", states)
	}
	c.call("GET", "/api/public/status/muster-gmbh", nil).want(200).contains("Muster GmbH – Systemstatus")
	c.call("GET", "/api/public/status/it-intern", nil).want(200).is(`{"enabled":false}`)

	var pushPath string
	s.Loop.Do(func() {
		m, err := s.Monitors.Create(model.MonitorInput{Name: "Sicherung", IntervalSeconds: 60, TimeoutSeconds: 5, Config: model.MonitorConfig{Type: "push", GraceSeconds: 60}}, s.HTTP.Now())
		if err != nil {
			t.Fatal(err)
		}
		pushPath = "/api/push/" + *m.PushToken
	})
	before := rows(s)
	unchanged := func(what string) {
		t.Helper()
		if !reflect.DeepEqual(rows(s), before) {
			t.Fatalf("%s changed the database", what)
		}
	}

	allowed := map[string]bool{"POST /api/auth/login": true, "POST /api/auth/logout": true, "POST /api/monitors/test": true, "POST /api/monitors/:id/check-now": true}
	locked := 0
	const locking = `{"error":"` + demo.Locked + `"}`
	for _, route := range append(s.HTTP.Routes(), "POST /api/wartungsfenster", "PATCH /api/monitors/:id", "DELETE /status/muster-gmbh", "POST /api/monitors/test/") {
		method, path, _ := strings.Cut(route, " ")
		if method == "ALL" {
			method = "POST"
		}
		if method == "GET" || allowed[route] {
			continue
		}
		locked++
		c.call(method, strings.Replace(path, ":id", list[0].ID, 1), object{}).want(403).is(locking)
		unchanged(route)
	}
	if locked < 18 {
		t.Errorf("only %d writing routes", locked)
	}
	for _, path := range []string{pushPath, strings.Replace(pushPath, "push", "%70ush", 1), "/login/passkey/options", "/account/passkeys/options"} {
		c.call("GET", path, nil).want(403)
	}
	c.call("GET", "/account/passkeys", nil).want(200).is("[]")
	for _, config := range []object{httpConfig, {"type": "tcp", "host": "192.0.2.30", "port": 22}, {"type": "ping", "host": "192.0.2.31"}, {"type": "dns", "host": "example.com", "recordType": "A"}, {"type": "certificate", "host": "example.com", "port": 443, "warnDays": 14}} {
		c.call("POST", "/api/monitors/test", object{"timeoutSeconds": 5, "config": config}).want(200).contains(`"status":"up"`)
	}
	for _, m := range list {
		if got := into[detail](c.call("POST", "/api/monitors/"+m.ID+"/check-now", nil).want(200)); got.Status != m.Status || *got.LastMessage != *m.LastMessage {
			t.Errorf("%s: got %s %s", m.Name, got.Status, *got.LastMessage)
		}
	}
	unchanged("an allowed request")

	// The limit of failed logins stays on.
	for range 5 {
		s.client().login("falsches-passwort")
	}
	s.client().login("falsches-passwort").want(429)
	if entries, err := os.ReadDir(volume); err != nil || len(entries) != 0 {
		t.Errorf("the data volume holds %v, %v", entries, err)
	}
}

func TestPasskeys(t *testing.T) {
	const rpID, origin = "ui.example.com", "https://ui.example.com"
	s := start(t, setting{idle: true, config: func(c *config.Config) { c.UI = &config.UIURL{Origin: origin, RPID: rpID} }})
	admin := s.admin()
	type options struct {
		Options struct {
			Challenge          string
			User               struct{ ID string }
			ExcludeCredentials []struct{ ID string }
			AllowCredentials   []any
		}
	}
	register := func(key *softkey.Key) any {
		t.Helper()
		o := into[options](admin.call("GET", "/account/passkeys/options", nil).want(200)).Options
		return key.Register(o.Challenge, o.User.ID)
	}
	login := func(key *softkey.Key, remember bool) (*client, *result) {
		t.Helper()
		c := s.client()
		o := into[options](c.call("GET", "/login/passkey/options", nil).want(200)).Options
		if o.AllowCredentials == nil || len(o.AllowCredentials) != 0 {
			t.Errorf("allowCredentials %v", o.AllowCredentials)
		}
		return c, c.call("POST", "/login/passkey", object{"credential": key.Assert(o.Challenge), "remember": remember})
	}

	key := softkey.New(rpID, origin)
	credential := register(key)
	admin.call("POST", "/account/passkeys", object{"name": " MacBook ", "credential": credential}).want(201)
	admin.call("POST", "/account/passkeys", object{"name": "Zweimal", "credential": credential}).want(422)
	listed := into[[]map[string]any](admin.call("GET", "/account/passkeys", nil).want(200))
	if len(listed) != 1 || listed[0]["name"] != "MacBook" || listed[0]["authenticator"] != "iCloud-Schlüsselbund" || listed[0]["last_used_at"] != 0.0 {
		t.Fatalf("got %v", listed)
	}
	path := "/account/passkeys/" + listed[0]["id"].(string)
	if o := into[options](admin.call("GET", "/account/passkeys/options", nil)).Options; len(o.ExcludeCredentials) != 1 {
		t.Error("the passkey can be added twice")
	}
	for _, wrong := range []*softkey.Key{softkey.New("evil.example.com", origin), softkey.New(rpID, "https://evil.example.com")} {
		admin.call("POST", "/account/passkeys", object{"name": "Fremd", "credential": register(wrong)}).want(422)
	}
	admin.call("POST", "/account/passkeys", object{"name": " ", "credential": register(softkey.New(rpID, origin))}).want(422)

	c, r := login(key, true)
	if r.want(200).is(`{"redirect":"/"}`); !strings.Contains(r.header.Get("Set-Cookie"), "Max-Age=2592000") {
		t.Errorf("got %s", r.header.Get("Set-Cookie"))
	}
	c.call("GET", "/api/monitors", nil).want(200)

	// A passkey login is no password confirmation.
	c.call("GET", "/account/passkeys/options", nil).want(423)
	c.call("DELETE", path, nil).want(423)
	c.call("POST", "/account/confirm", object{"password": "falsches-passwort"}).want(422).is(`{"error":"Das Passwort ist falsch."}`)
	c.call("POST", "/account/confirm", object{"password": password}).want(204)
	c.call("GET", "/account/passkeys/options", nil).want(200)
	s.ahead.Add((16 * time.Minute).Milliseconds())
	c.call("GET", "/account/passkeys/options", nil).want(423)
	admin.call("POST", "/account/confirm", object{"password": password}).want(204)

	_, r = login(softkey.New(rpID, origin), false)
	r.want(422).contains("gilt hier nicht")
	foreign := *key
	foreign.Origin = "https://evil.example.com"
	_, r = login(&foreign, false)
	r.want(422)
	cloned := *key
	cloned.Counter = 0 // a counter that goes backwards points to a copy
	_, r = login(&cloned, false)
	r.want(422)
	// The challenge of another browser does not count.
	o := into[options](s.client().call("GET", "/login/passkey/options", nil)).Options
	s.client().call("POST", "/login/passkey", object{"credential": key.Assert(o.Challenge)}).want(422)

	admin.call("DELETE", path, nil).want(204)
	admin.call("DELETE", path, nil).want(404)
	_, r = login(key, false)
	if r.status != 422 && r.status != 429 {
		t.Errorf("a deleted passkey answers %d", r.status)
	}

	without := start(t, setting{idle: true}).admin()
	for _, path := range []string{"/login/passkey/options", "/account/passkeys", "/account/passkeys/options"} {
		without.call("GET", path, nil).want(404)
	}
	without.call("POST", "/account/confirm", object{"password": password}).want(404)
}
