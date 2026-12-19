// Package compare sends the same requests to version 1.8.0, which ran on Node.js, and to this
// version, each with a copy of the same database, and compares status, headers and body. Afterwards
// 1.8.0 opens the database this version has written, as after going back.
//
// It runs when UPTIME_NODE names a checkout of v1.8.0, see compare.sh.
package compare

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	_ "time/tzdata"

	"pk95uptime/internal/app"
	"pk95uptime/internal/config"
	"pk95uptime/internal/demo"
	"pk95uptime/internal/passkeys/softkey"
	"pk95uptime/internal/scheduler"
)

const (
	coreToken = "core-token-0123456789-abcdefghijklmnopqrstuvwxyz"
	uiURL     = "https://uptime.example.com"
)

var start = time.Date(2026, 6, 15, 10, 30, 0, 0, time.UTC)

func TestMain(m *testing.M) {
	zone, err := time.LoadLocation("Europe/Berlin")
	if err != nil {
		panic(err)
	}
	time.Local = zone
	os.Exit(m.Run())
}

func nodeRoot(t *testing.T) string {
	root := os.Getenv("UPTIME_NODE")
	if root == "" {
		t.Skip("UPTIME_NODE is not set")
	}
	return root
}

// clock is the time both servers see.
type clock struct {
	file string
	now  atomic.Int64
}

func newClock(t *testing.T) *clock {
	c := &clock{file: filepath.Join(t.TempDir(), "clock")}
	c.set(t, start)
	return c
}

func (c *clock) set(t *testing.T, at time.Time) {
	t.Helper()
	c.now.Store(at.UnixMilli())
	// Renamed into place, because the server reads it at any time.
	if err := os.WriteFile(c.file+".new", []byte(fmt.Sprint(at.UnixMilli())), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(c.file+".new", c.file); err != nil {
		t.Fatal(err)
	}
}

func (c *clock) advance(t *testing.T, by time.Duration) {
	t.Helper()
	c.set(t, time.UnixMilli(c.now.Load()).Add(by))
}

// settings are the environment variables of both servers.
type settings map[string]string

func (s settings) with(extra settings) settings {
	all := maps.Clone(s)
	maps.Copy(all, extra)
	return all
}

type instance struct {
	name string
	main string
	// public is the base of the public port.
	public string
	stop   func()
}

func startNode(t *testing.T, env settings) *instance {
	t.Helper()
	cmd := exec.Command("node", "--disable-warning=ExperimentalWarning", "launch.mts")
	cmd.Env = append(os.Environ(), "TZ=Europe/Berlin")
	for name, value := range env {
		cmd.Env = append(cmd.Env, name+"="+value)
	}
	cmd.Stderr = os.Stderr
	input, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	stopped := false
	stop := func() {
		if stopped {
			return
		}
		stopped = true
		_ = input.Close()
		if err := cmd.Wait(); err != nil {
			t.Errorf("node: %v", err)
		}
	}
	t.Cleanup(stop)
	lines := bufio.NewScanner(output)
	for lines.Scan() {
		var main, public int
		if n, _ := fmt.Sscanf(lines.Text(), "READY %d %d", &main, &public); n == 2 {
			go func() { _, _ = io.Copy(io.Discard, output) }()
			return &instance{"node", fmt.Sprintf("127.0.0.1:%d", main), fmt.Sprintf("127.0.0.1:%d", public), stop}
		}
	}
	t.Fatal("node did not start")
	return nil
}

func startGo(t *testing.T, root string, at *clock, env settings) *instance {
	t.Helper()
	cfg, err := config.Parse(func(name string) string { return env[name] })
	if err != nil {
		t.Fatal(err)
	}
	a, err := app.Open(cfg, app.Options{
		Version:   env["APP_VERSION"],
		Web:       os.DirFS(filepath.Join(root, "dist/web")),
		Now:       at.now.Load,
		Scheduler: scheduler.Options{StartJitter: func(time.Duration) time.Duration { return 24 * time.Hour }},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Start(); err != nil {
		t.Fatal(err)
	}
	main, public := httptest.NewServer(a.HTTP), httptest.NewServer(a.HTTP.PublicHandler())
	stopped := false
	stop := func() {
		if stopped {
			return
		}
		stopped = true
		a.Stop()
		main.Close()
		public.Close()
		if err := a.Close(); err != nil {
			t.Error(err)
		}
	}
	t.Cleanup(stop)
	return &instance{"go", main.Listener.Addr().String(), public.Listener.Addr().String(), stop}
}

// answer is what one server said, with everything random replaced.
type answer struct {
	status  int
	headers string
	body    string
	raw     []byte
}

// client talks to one server and keeps its cookies, like a browser.
type client struct {
	*instance
	cookies map[string]string
	// names maps random values this server made up to names both servers share.
	names map[string]string
}

func newClient(i *instance) *client {
	return &client{instance: i, cookies: map[string]string{}, names: map[string]string{}}
}

// request is sent to both servers.
type request struct {
	method, path string
	body         any
	// header replaces the headers the client would send. An empty value leaves one out.
	header map[string]string
	public bool
	// live answers hold measured latencies.
	live bool
	// shape compares only which fields there are, for answers made of random sample data.
	shape bool
}

func get(path string) request { return request{method: "GET", path: path} }

func send(method, path string, body any) request {
	return request{method: method, path: path, body: body}
}

func (r request) headers(header map[string]string) request { r.header = header; return r }
func (r request) measured() request                        { r.live = true; return r }

var httpClient = &http.Client{
	Timeout:       20 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	Transport:     &http.Transport{DisableKeepAlives: true, DisableCompression: true},
}

// Headers the HTTP libraries write in their own way.
var ignoredHeaders = []string{"Connection", "Content-Length", "Date", "Keep-Alive", "Transfer-Encoding",
	// Files are part of the program now: they have no date, and net/http always offers ranges.
	"Last-Modified", "Accept-Ranges"}

var (
	randomValue = regexp.MustCompile(`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_-]{43}`)
	publicKey   = regexp.MustCompile(`"key":"[A-Za-z0-9_-]{16}"`)
	latency     = regexp.MustCompile(`"(latencyMs|lastLatencyMs|avgLatency24hMs|avgMs|minMs|maxMs)":\d+`)
)

func (c *client) do(t *testing.T, r request) answer {
	t.Helper()
	host := c.main
	if r.public {
		host = c.public
	}
	var body io.Reader
	switch content := r.body.(type) {
	case nil:
	case string:
		body = strings.NewReader(content)
	case []byte:
		body = bytes.NewReader(content)
	default:
		raw, err := json.Marshal(content)
		if err != nil {
			t.Fatal(err)
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(r.method, "http://"+host, body)
	if err != nil {
		t.Fatal(err)
	}
	// Opaque goes out exactly as written, with ".." and double slashes.
	req.URL = &url.URL{Scheme: "http", Host: host, Opaque: r.path}
	if r.method != "GET" && r.method != "HEAD" {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-CSRF-Token", c.cookies["uptime_csrf"])
	}
	var cookies []string
	for _, name := range slices.Sorted(maps.Keys(c.cookies)) {
		cookies = append(cookies, name+"="+c.cookies[name])
	}
	if cookies != nil {
		req.Header.Set("Cookie", strings.Join(cookies, "; "))
	}
	for name, value := range r.header {
		if req.Header.Del(name); value != "" {
			req.Header.Set(name, strings.ReplaceAll(value, "{host}", host))
		}
	}
	response, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("%s: %s %s: %v", c.name, r.method, r.path, err)
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("%s: %s %s: %v", c.name, r.method, r.path, err)
	}
	for _, cookie := range response.Cookies() {
		if cookie.Value == "" {
			delete(c.cookies, cookie.Name)
		} else {
			c.cookies[cookie.Name] = cookie.Value
		}
	}
	for _, name := range ignoredHeaders {
		response.Header.Del(name)
	}
	var headers bytes.Buffer
	_ = response.Header.Write(&headers) // sorted by name
	text := string(raw)
	if message := (struct {
		Error  string
		Fields map[string]string
		Code   string
	}{}); bytes.Contains(raw, []byte(`"fields":{`)) && json.Unmarshal(raw, &message) == nil {
		text = fmt.Sprintf("%+v", message) // the order of the fields means nothing
	}
	if r.live {
		text = latency.ReplaceAllString(text, `"$1":0`)
	}
	if r.shape {
		// The demo of 1.8.0 stores an empty keyword, this one none.
		text = strings.ReplaceAll(shape(t, raw), `"keyword":"text",`, "")
	}
	return answer{response.StatusCode, headers.String(), text, raw}
}

// plain replaces what differs by chance: the port, random ids and the keys of the public page.
func (c *client) plain(a answer) answer {
	replace := func(text string) string {
		text = strings.ReplaceAll(text, c.main, "{host}")
		text = publicKey.ReplaceAllString(text, `"key":"{key}"`)
		return randomValue.ReplaceAllStringFunc(text, func(value string) string {
			if c.names[value] == "" {
				c.names[value] = fmt.Sprintf("{random %d}", len(c.names)+1)
			}
			return c.names[value]
		})
	}
	a.headers, a.body = replace(a.headers), replace(a.body)
	return a
}

// shape keeps names and kinds of values only.
func shape(t *testing.T, raw []byte) string {
	var value any
	if len(raw) == 0 || json.Unmarshal(raw, &value) != nil {
		return string(raw)
	}
	var kind func(value any) any
	kind = func(value any) any {
		switch value := value.(type) {
		case map[string]any:
			out := map[string]any{}
			for name, inner := range value {
				out[name] = kind(inner)
			}
			return out
		case []any:
			if len(value) == 0 {
				return []any{}
			}
			return []any{kind(value[0])}
		case float64, nil:
			return "number or null"
		case string:
			return "text"
		}
		return value
	}
	out, err := json.Marshal(kind(value))
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

// pair sends every request to both servers.
type pair struct {
	node, goes *client
	count      int
}

func excerpt(a, b string) string {
	at := 0
	for at < len(a) && at < len(b) && a[at] == b[at] {
		at++
	}
	cut := func(s string) string { return s[max(0, min(at, len(s))-80):min(len(s), at+160)] }
	return fmt.Sprintf("\n  node: …%s…\n  go:   …%s…", cut(a), cut(b))
}

// both returns the bodies of both answers, for requests that build on them.
func (p *pair) both(t *testing.T, r request) (node, goes answer) {
	t.Helper()
	p.count++
	node, goes = p.node.plain(p.node.do(t, r)), p.goes.plain(p.goes.do(t, r))
	name := r.method + " " + r.path
	if len(name) > 120 {
		name = name[:120] + "…"
	}
	if r.public {
		name += " (public port)"
	}
	if node.status != goes.status {
		t.Errorf("%s: status %d, go %d%s", name, node.status, goes.status, excerpt(node.body, goes.body))
		return node, goes
	}
	if node.headers != goes.headers {
		t.Errorf("%s: headers differ\nnode:\n%s\ngo:\n%s", name, node.headers, goes.headers)
	}
	if node.body != goes.body {
		t.Errorf("%s: body differs%s", name, excerpt(node.body, goes.body))
	}
	return node, goes
}

func (p *pair) all(t *testing.T, requests ...request) {
	t.Helper()
	for _, r := range requests {
		p.both(t, r)
	}
}

func parse[T any](t *testing.T, a answer) (value T) {
	t.Helper()
	if err := json.Unmarshal(a.raw, &value); err != nil {
		t.Fatalf("%v in %s", err, a.raw)
	}
	return value
}

// each sends a request that differs per server, because it holds a value that server made up.
func (p *pair) each(t *testing.T, node, goes request) (a, b answer) {
	t.Helper()
	p.count++
	a, b = p.node.plain(p.node.do(t, node)), p.goes.plain(p.goes.do(t, goes))
	if a.status != b.status || a.headers != b.headers || a.body != b.body {
		t.Errorf("%s %s: node %d, go %d%s%s", node.method, node.path, a.status, b.status, excerpt(a.headers, b.headers), excerpt(a.body, b.body))
	}
	return a, b
}

// sampleDatabase lets 1.8.0 write a database with the sample data of the demo.
func sampleDatabase(t *testing.T, root string, at *clock) string {
	t.Helper()
	dir := t.TempDir()
	startNode(t, base(root, at, dir).with(settings{"SEED": "1"})).stop()
	return dir
}

func base(root string, at *clock, dir string) settings {
	return settings{"UPTIME_NODE": root, "CLOCK": at.file, "DATA_DIR": dir, "APP_VERSION": "1.8.0", "HOST": "127.0.0.1"}
}

func copyOf(t *testing.T, dir string) string {
	t.Helper()
	target := filepath.Join(t.TempDir(), "data")
	if err := os.CopyFS(target, os.DirFS(dir)); err != nil {
		t.Fatal(err)
	}
	return target
}

// startBoth runs both servers on a copy of the same database.
func startBoth(t *testing.T, root string, at *clock, dir string, extra settings) (*pair, string) {
	t.Helper()
	goDir := copyOf(t, dir)
	node := startNode(t, base(root, at, copyOf(t, dir)).with(extra))
	goes := startGo(t, root, at, base(root, at, goDir).with(extra))
	p := &pair{node: newClient(node), goes: newClient(goes)}
	t.Cleanup(func() { t.Logf("%d requests compared", p.count) })
	return p, goDir
}

func (p *pair) login(t *testing.T) {
	t.Helper()
	p.both(t, get("/api/auth/state"))
	node, _ := p.both(t, send("POST", "/api/auth/login", map[string]any{"username": demo.Username, "password": demo.Password, "remember": true}))
	if node.status != 200 {
		t.Fatalf("login: %d", node.status)
	}
}

type named struct{ ID, Name, Slug, Type, Group, PushURL string }

// reading lists every request that only reads, for all monitors and pages there are.
func reading(t *testing.T, c *client) []request {
	t.Helper()
	requests := []request{get("/api/monitors"), get("/api/channels"), get("/api/status-pages"), get("/api/public/status"), get("/api/auth/state"), get("/account/passkeys")}
	monitors := parse[[]named](t, c.do(t, get("/api/monitors")))
	if len(monitors) == 0 {
		t.Fatal("no monitors")
	}
	for _, monitor := range monitors {
		path := "/api/monitors/" + monitor.ID
		requests = append(requests, get(path), get(path+"/history"), get(path+"/incidents"))
		for _, span := range []string{"1h", "24h", "7d", "30d"} {
			requests = append(requests, get(path+"/history?range="+span))
		}
	}
	for _, page := range parse[[]named](t, c.do(t, get("/api/status-pages"))) {
		requests = append(requests, get("/api/status-pages/"+page.ID), get("/api/public/status/"+page.Slug))
	}
	return requests
}

// reading compares all of it. The ids of what was created here differ per server.
func (p *pair) reading(t *testing.T) (goes []answer) {
	t.Helper()
	node, own := reading(t, p.node), reading(t, p.goes)
	if len(node) != len(own) {
		t.Fatalf("%d requests, go %d", len(node), len(own))
	}
	for i := range node {
		_, b := p.each(t, node[i], own[i])
		goes = append(goes, b)
	}
	return goes
}

func TestReading(t *testing.T) {
	root := nodeRoot(t)
	at := newClock(t)
	p, _ := startBoth(t, root, at, sampleDatabase(t, root, at), settings{"PK95_UI_URL": uiURL})

	// Without a session
	p.all(t, get("/api/monitors"), get("/api/nothing"), get("/api"), get("/api/"), get("/api/health"), get("/api/auth/state"), get("/account/passkeys"))
	p.login(t)
	p.reading(t)

	id := parse[[]named](t, p.node.do(t, get("/api/monitors")))[0].ID
	path := "/api/monitors/" + id
	p.all(t,
		get(path+"/history?range=2h"), get(path+"/history?range="), get(path+"/history?range=1%68"), get(path+"/history?range=7d&range=1h"), get(path+"/history?x=1&range=1h"),
		get(path+"/incidents?limit=1"), get(path+"/incidents?limit=2"), get(path+"/incidents?limit=0"), get(path+"/incidents?limit=501"), get(path+"/incidents?limit=1.5"),
		get(path+"/incidents?limit="), get(path+"/incidents?limit=0x10"), get(path+"/incidents?limit=+3"), get(path+"/incidents?limit=%203%20"), get(path+"/incidents?limit=1e1"), get(path+"/incidents?limit=abc"),
		get(path+"/"), get(path+"/history/"), get(path+"//history"), get("/api/monitors/"), get("/api//monitors"), get("/api/monitors/unknown"), get("/api/monitors/unknown/history"),
		get("/api/monitors/%2e%2e"), get("/api/monitors/../health"), get("/api/monitors/./"+id), get("/api/monitors/"+strings.Replace(id, "-", "%2D", 1)),
		get("/%61pi/monitors"), get("/api%2Fmonitors"), get("/API/monitors"), get("/api/monitors?"), get("/api/monitors/%25"), get("/api/monitors/%2525"), get("/api/monitors/a%2Fb"),
		get("/api/monitors/test"), get("/api/status-pages/unknown"), get("/api/channels/unknown"), get("/api/auth/login"),
		request{method: "HEAD", path: "/api/monitors"}, request{method: "HEAD", path: "/api/nothing"}, request{method: "HEAD", path: "/api/events"},
		request{method: "OPTIONS", path: "/api/monitors"}, request{method: "PATCH", path: "/api/monitors", body: "{}"}, request{method: "PUT", path: "/api/monitors", body: "{}"},
	)
	for _, slug := range []string{"", "/", "/unknown", "/UNKNOWN", "/a_b", "/a--b", "/-a", "/%61", "/a%20b", "/%ff", "/" + strings.Repeat("a", 60), "/" + strings.Repeat("a", 61), "/a/b"} {
		p.both(t, get("/api/public/status"+slug))
		p.all(t, request{method: "GET", path: "/api/public/status" + slug, public: true}, request{method: "GET", path: "/status" + slug, public: true}, get("/status"+slug))
	}

	// Not under PK95 Core
	p.all(t, get("/core"), get("/core/"), get("/core/health"), get("/core/manifest"), get("/core/nothing"), send("POST", "/core/backup/prepare", "{}"), get("/corex"))

	// Files of the interface
	files := []string{"/", "/index.html", "/monitors/" + id, "/settings", "/assets", "/assets/", "/assets/missing.js", "/assets/../index.html", "/assets/%2e%2e/index.html", "/.vite/manifest.json", "/ui", "/ui/", "/ui/missing.js", "/missing.svg", "//", "/%2e%2e/package.json", "/..%2fpackage.json", "/..%5cpackage.json", "/index.html/", "/status", "/login", "/account"}
	web := os.DirFS(filepath.Join(root, "dist/web"))
	err := fs.WalkDir(web, ".", func(name string, entry fs.DirEntry, err error) error {
		if err == nil && !entry.IsDir() {
			files = append(files, "/"+name)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		p.all(t, get(file), request{method: "HEAD", path: file}, request{method: "GET", path: file, public: true}, request{method: "HEAD", path: file, public: true})
	}
	p.all(t,
		get("/favicon.svg").headers(map[string]string{"Range": "bytes=0-9"}), get("/favicon.svg").headers(map[string]string{"Range": "bytes=-5"}),
		send("POST", "/", "{}"), send("DELETE", "/favicon.svg", nil), request{method: "OPTIONS", path: "/"},
		request{method: "POST", path: "/status", public: true, body: "{}"}, request{method: "OPTIONS", path: "/status", public: true},
		request{method: "GET", path: "/api/health", public: true}, request{method: "GET", path: "/api/monitors", public: true}, request{method: "GET", path: "/core/health", public: true},
	)

	// A later day: other bars, other uptimes, and the clean-up has another starting point.
	for _, step := range []time.Duration{37 * time.Minute, 26 * time.Hour, 20 * 24 * time.Hour} {
		at.advance(t, step)
		p.reading(t)
	}
}

func TestGuards(t *testing.T) {
	root := nodeRoot(t)
	at := newClock(t)
	p, _ := startBoth(t, root, at, sampleDatabase(t, root, at), settings{"PK95_UI_URL": uiURL, "PUBLIC_URL": "https://public.example.com/uptime", "TRUST_PROXY": "true"})
	credentials := map[string]any{"username": demo.Username, "password": demo.Password}
	p.both(t, get("/api/auth/state"))
	post := func(header map[string]string) request {
		return send("POST", "/api/auth/login", credentials).headers(header)
	}
	for _, value := range []string{"", "text/plain", "application/json; charset=utf-8", "APPLICATION/JSON", " application/json ", "application/jsonx", "multipart/form-data"} {
		p.both(t, post(map[string]string{"Content-Type": value}))
	}
	for _, value := range []string{"http://{host}", "https://{host}", uiURL, "https://public.example.com", "http://public.example.com", "https://evil.example.org", "null", "kein url", "http://{host}/path"} {
		p.both(t, post(map[string]string{"Origin": value}))
	}
	for _, value := range []string{"", "wrong", strings.Repeat("a", 43)} {
		p.both(t, post(map[string]string{"X-CSRF-Token": value}))
	}
	p.all(t,
		request{method: "POST", path: "/api/auth/login", body: "{"}, request{method: "POST", path: "/api/auth/login", body: ""}, request{method: "POST", path: "/api/auth/login", body: "null"}, request{method: "POST", path: "/api/auth/login", body: "[]"},
		request{method: "POST", path: "/api/auth/login", body: `{"username":1}`}, request{method: "POST", path: "/api/auth/login", body: "\ufeff{}"},
		request{method: "POST", path: "/api/auth/login", body: `"` + strings.Repeat("a", 256*1024-2) + `"`}, request{method: "POST", path: "/api/auth/login", body: `"` + strings.Repeat("a", 256*1024-1) + `"`},
		send("POST", "/api/monitors", "{}"), send("POST", "/api/auth/logout", "{}"), send("POST", "/api/auth/setup", map[string]any{"setupToken": "a", "username": "b", "password": "c"}),
	)
	// Failed attempts, until the address is blocked; another address is not.
	wrong := map[string]any{"username": demo.Username, "password": "falsch"}
	from := func(address string, body any) request {
		return send("POST", "/api/auth/login", body).headers(map[string]string{"X-Forwarded-For": address})
	}
	for range 6 {
		p.both(t, from("198.51.100.1", wrong))
	}
	at.advance(t, 4*time.Minute+time.Second)
	p.all(t, from("203.0.113.9, 198.51.100.1", credentials), from("::ffff:198.51.100.1", credentials), from("198.51.100.1, 203.0.113.9", credentials))
	for i := range 6 {
		p.both(t, from(fmt.Sprintf("2001:DB8:0:1::%d", i), wrong))
	}
	p.all(t, from("2001:db8:0:1:ffff::1", credentials), from("2001:db8:0:2::1", credentials))
	at.advance(t, 11*time.Minute)
	p.both(t, from("198.51.100.1", credentials))

	p.all(t, get("/api/monitors"), send("POST", "/api/auth/password", map[string]any{"currentPassword": "falsch", "newPassword": "ein-neues-passwort"}),
		send("POST", "/api/auth/password", map[string]any{"currentPassword": demo.Password, "newPassword": "kurz"}),
		send("POST", "/api/auth/password", map[string]any{"currentPassword": demo.Password, "newPassword": "ein-neues-passwort"}), get("/api/monitors"),
		send("POST", "/api/auth/logout", "{}"), get("/api/monitors"), get("/api/auth/state"), from("203.0.113.1", credentials),
		from("203.0.113.1", map[string]any{"username": " demo ", "password": "ein-neues-passwort", "remember": true}), get("/api/auth/state"))
	// The session and its cookie are extended while it is used, and end without use.
	for _, step := range []time.Duration{time.Hour, 25 * time.Hour, 29 * 24 * time.Hour, 31 * 24 * time.Hour} {
		at.advance(t, step)
		p.all(t, get("/api/monitors"), get("/api/auth/state"))
	}
}

func monitor(name string, config map[string]any, extra map[string]any) map[string]any {
	input := map[string]any{"name": name, "intervalSeconds": 60, "timeoutSeconds": 2, "retries": 1, "retryIntervalSeconds": 30, "config": config, "channelIds": []string{}}
	maps.Copy(input, extra)
	return input
}

func httpConfig(address string, extra map[string]any) map[string]any {
	config := map[string]any{"type": "http", "url": address, "method": "GET", "acceptedStatus": "200-299", "followRedirects": true, "ignoreTlsErrors": false, "certWarnDays": 14}
	maps.Copy(config, extra)
	return config
}

// checked waits until both servers have checked the monitor once.
func (p *pair) checked(t *testing.T, id string) {
	t.Helper()
	for _, c := range []*client{p.node, p.goes} {
		own := id
		for value, name := range c.names {
			if name == id {
				own = value
			}
		}
		deadline := time.Now().Add(10 * time.Second)
		for parse[struct{ LastCheckAt *int64 }](t, c.do(t, get("/api/monitors/"+own))).LastCheckAt == nil {
			if time.Now().After(deadline) {
				t.Fatalf("%s did not check", c.name)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}

func TestWriting(t *testing.T) {
	root := nodeRoot(t)
	at := newClock(t)
	p, goDir := startBoth(t, root, at, sampleDatabase(t, root, at), settings{"PK95_UI_URL": uiURL})
	p.login(t)

	web := http.NewServeMux()
	web.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "Alles in Ordnung") })
	web.HandleFunc("/broken", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(500) })
	web.Handle("/moved", http.RedirectHandler("/", http.StatusFound))
	web.Handle("/circle", http.RedirectHandler("/circle", http.StatusFound))
	target := httptest.NewServer(web)
	defer target.Close()
	secure := httptest.NewTLSServer(web)
	defer secure.Close()
	_, port, _ := strings.Cut(target.Listener.Addr().String(), ":")
	_, securePort, _ := strings.Cut(secure.Listener.Addr().String(), ":")
	number := func(port string) (n int) { _, _ = fmt.Sscan(port, &n); return n }

	configs := []map[string]any{
		httpConfig(target.URL, nil), httpConfig(target.URL+"/broken", nil), httpConfig(target.URL+"/broken", map[string]any{"acceptedStatus": "500"}), httpConfig(target.URL+"/moved", nil),
		httpConfig(target.URL+"/moved", map[string]any{"followRedirects": false}), httpConfig(target.URL+"/circle", nil), httpConfig(target.URL, map[string]any{"method": "HEAD"}),
		httpConfig(target.URL, map[string]any{"keyword": "Ordnung"}), httpConfig(target.URL, map[string]any{"keyword": "Störung"}), httpConfig(target.URL, map[string]any{"keyword": "Ordnung", "keywordInverted": true}),
		httpConfig(secure.URL, nil), httpConfig(secure.URL, map[string]any{"ignoreTlsErrors": true}), httpConfig("http://127.0.0.1:1/", nil), httpConfig("https://127.0.0.1:"+port, nil), httpConfig("http://gibt-es-nicht.invalid/", nil),
		{"type": "tcp", "host": "127.0.0.1", "port": number(port)}, {"type": "tcp", "host": "127.0.0.1", "port": 1}, {"type": "tcp", "host": "gibt-es-nicht.invalid", "port": 80},
		{"type": "ping", "host": "127.0.0.1"}, {"type": "ping", "host": "gibt-es-nicht.invalid"},
		{"type": "certificate", "host": "127.0.0.1", "port": number(securePort), "warnDays": 14}, {"type": "certificate", "host": "127.0.0.1", "port": number(port), "warnDays": 14}, {"type": "certificate", "host": "127.0.0.1", "port": 1, "warnDays": 14},
		{"type": "dns", "host": "gibt-es-nicht.invalid", "recordType": "A", "resolver": "127.0.0.1:1"},
		{"type": "push", "graceSeconds": 30}, {"type": "unbekannt"},
	}
	for _, config := range configs {
		p.both(t, send("POST", "/api/monitors/test", map[string]any{"timeoutSeconds": 2, "config": config}).measured())
	}

	// Monitors
	channelID := parse[[]named](t, p.node.do(t, get("/api/channels")))[0].ID
	p.all(t, send("POST", "/api/monitors", "{}"), send("POST", "/api/monitors", monitor("", configs[0], map[string]any{"retries": 11})),
		send("POST", "/api/monitors", monitor("Kanal fehlt", configs[0], map[string]any{"channelIds": []string{channelID, "fehlt"}})))
	for _, config := range []map[string]any{configs[0], configs[1], configs[15], configs[20]} {
		node, goes := p.both(t, send("POST", "/api/monitors", monitor(" Neu ", config, map[string]any{"group": "Büro", "retries": 0})))
		a, b := "/api/monitors/"+parse[named](t, node).ID, "/api/monitors/"+parse[named](t, goes).ID
		p.checked(t, p.node.names[parse[named](t, node).ID])
		same := func(method, suffix string, body any) {
			t.Helper()
			p.each(t, send(method, a+suffix, body).measured(), send(method, b+suffix, body).measured())
		}
		same("GET", "", nil)
		same("GET", "/incidents", nil)
		at.advance(t, 20*time.Second)
		same("POST", "/check-now", "{}")
		same("GET", "/history?range=1h", nil)
		same("POST", "/pause", "{}")
		same("POST", "/pause", "{}")
		same("POST", "/check-now", "{}")
		same("PUT", "", monitor("Umbenannt", config, map[string]any{"group": " Labor ", "channelIds": []string{channelID}}))
		same("GET", "", nil)
		same("PUT", "", "{}")
		same("DELETE", "", "{}")
		same("DELETE", "", "{}")
		same("GET", "", nil)
	}
	p.all(t, send("POST", "/api/monitors/unknown/pause", "{}"), send("DELETE", "/api/monitors/unknown", nil), send("PUT", "/api/monitors/unknown", "{}"))

	// Push, with a monitor that stays
	node, goes := p.both(t, send("POST", "/api/monitors", monitor("Sicherung", map[string]any{"type": "push", "graceSeconds": 60}, nil)))
	push := func(query string) {
		t.Helper()
		path := func(a answer) string {
			u, err := url.Parse(parse[named](t, a).PushURL)
			if err != nil {
				t.Fatal(err)
			}
			return u.Path + query
		}
		p.each(t, get(path(node)), get(path(goes)))
		p.each(t, request{method: "POST", path: path(node), header: map[string]string{"Content-Type": ""}}, request{method: "POST", path: path(goes), header: map[string]string{"Content-Type": ""}})
		p.each(t, get("/api/monitors/"+parse[named](t, node).ID), get("/api/monitors/"+parse[named](t, goes).ID))
	}
	for _, query := range []string{"", "?status=up&msg=OK&ping=12", "?status=down", "?status=down&msg=Platte%20voll+heute", "?status=up&ping=1.5", "?ping=-1", "?ping=abc", "?ping=", "?ping=99999999999", "?ping=Infinity", "?status=warn", "?status=", "?msg=" + strings.Repeat("%C3%A4", 300), "?msg=a%0Ab%00c", "?msg=%", "?msg=%zz%41"} {
		at.advance(t, 21*time.Second)
		push(query)
	}
	p.each(t, send("POST", "/api/monitors/"+parse[named](t, node).ID+"/check-now", "{}"), send("POST", "/api/monitors/"+parse[named](t, goes).ID+"/check-now", "{}"))
	p.each(t, get("/api/monitors/"+parse[named](t, node).ID+"/incidents"), get("/api/monitors/"+parse[named](t, goes).ID+"/incidents"))
	p.all(t, get("/api/push/"), get("/api/push/kurz"), get("/api/push/"+strings.Repeat("a", 43)))

	// Groups
	groups := map[string]bool{}
	for _, entry := range parse[[]named](t, p.node.do(t, get("/api/monitors"))) {
		groups[entry.Group] = true
	}
	delete(groups, "")
	for i, group := range slices.Sorted(maps.Keys(groups)) {
		p.both(t, send("POST", "/api/monitors/groups/rename", map[string]any{"from": group, "to": []string{"Zentrale 🏢", "", "zentrale 🏢"}[i%3]}))
	}
	p.all(t, send("POST", "/api/monitors/groups/rename", map[string]any{"from": "fehlt", "to": "x"}), send("POST", "/api/monitors/groups/rename", "{}"), get("/api/monitors"))

	// Channels; nothing is sent
	channels := []map[string]any{
		{"type": "telegram", "botToken": "123456789:" + strings.Repeat("A", 35), "chatId": "4711"}, {"type": "telegram", "chatId": "4711"},
		{"type": "discord", "webhookUrl": "https://discord.com/api/webhooks/1/beispiel"}, {"type": "discord", "webhookUrl": "https://example.com/"}, {"type": "slack", "webhookUrl": "https://hooks.slack.com/services/beispiel"}, {"type": "slack"},
		{"type": "email", "host": "127.0.0.1", "port": 1, "secure": false, "username": "absender", "password": " geheim ", "from": "uptime@example.com", "to": "admin@example.com"},
		{"type": "email", "host": "127.0.0.1", "port": 1, "secure": false, "from": "Uptime <uptime@example.com>", "to": "admin@example.com, zwei@example.com"}, {"type": "sms"},
	}
	for i, config := range channels {
		input := map[string]any{"name": fmt.Sprint("Kanal ", i), "enabled": true, "defaultForNewMonitors": false, "config": config}
		node, goes := p.both(t, send("POST", "/api/channels", input))
		if node.status != 201 || goes.status != 201 {
			continue
		}
		a, b := "/api/channels/"+parse[named](t, node).ID, "/api/channels/"+parse[named](t, goes).ID
		for _, next := range channels {
			input["config"], input["enabled"] = next, false
			p.each(t, send("PUT", a, input), send("PUT", b, input))
		}
		input["config"] = config
		p.each(t, send("PUT", a, input), send("PUT", b, input))
		if config["type"] == "email" {
			p.each(t, send("POST", a+"/test", "{}"), send("POST", b+"/test", "{}"))
		}
		p.both(t, get("/api/channels"))
		if config["type"] != "slack" {
			p.each(t, send("DELETE", a, "{}"), send("DELETE", b, "{}"))
		}
	}
	p.all(t, send("PUT", "/api/channels/unknown", map[string]any{"name": "Kanal", "enabled": true, "defaultForNewMonitors": false, "config": channels[0]}), send("DELETE", "/api/channels/unknown", "{}"), send("POST", "/api/channels/unknown/test", "{}"),
		send("POST", "/api/channels/telegram/chats", "{}"), send("POST", "/api/channels/telegram/chats", map[string]any{"channelId": "unknown"}), send("POST", "/api/channels/telegram/chats", map[string]any{"botToken": "ungültig"}))

	// Status pages
	first := parse[[]named](t, p.node.do(t, get("/api/monitors")))[0].ID
	page := func(slug string, monitors ...string) map[string]any {
		entries := []map[string]any{}
		for i, id := range monitors {
			entries = append(entries, map[string]any{"monitorId": id, "publicName": fmt.Sprint("Dienst ", i), "group": "Dienste"})
		}
		return map[string]any{"slug": slug, "enabled": true, "range": "7d", "title": "Beispiel", "description": "", "monitors": entries}
	}
	taken := parse[[]named](t, p.node.do(t, get("/api/status-pages")))[0].Slug
	p.all(t, send("POST", "/api/status-pages", "{}"), send("POST", "/api/status-pages", page(taken)), send("POST", "/api/status-pages", page("doppelt", first, "fehlt", first)))
	node, goes = p.both(t, send("POST", "/api/status-pages", page(" Beispiel ", first)))
	p.all(t, get("/api/public/status/beispiel"), get("/api/public/status/BEISPIEL"))
	a, b := "/api/status-pages/"+parse[named](t, node).ID, "/api/status-pages/"+parse[named](t, goes).ID
	p.each(t, send("PUT", a, page("neu", first)), send("PUT", b, page("neu", first)))
	p.each(t, send("PUT", a, page(taken, first)), send("PUT", b, page(taken, first)))
	p.all(t, get("/api/public/status/neu"), get("/api/public/status/beispiel"), send("DELETE", "/api/monitors/"+first, "{}"), get("/api/public/status/neu"), get("/api/status-pages"))
	p.each(t, send("DELETE", a, "{}"), send("DELETE", b, "{}"))
	p.each(t, send("DELETE", a, "{}"), send("DELETE", b, "{}"))

	keys := p.passkeys(t, at)

	// Back to 1.8.0: it opens what this version wrote and says the same as about its own database.
	requests := reading(t, p.goes)
	before := p.reading(t)
	p.goes.stop()
	back := newClient(startNode(t, base(root, at, goDir).with(settings{"PK95_UI_URL": uiURL})))
	back.cookies, back.names = p.goes.cookies, p.goes.names
	for i, r := range requests {
		if after := back.plain(back.do(t, r)); after.status != before[i].status || after.body != before[i].body {
			t.Errorf("back on 1.8.0: %s: status %d, before %d%s", r.path, after.status, before[i].status, excerpt(after.body, before[i].body))
		}
	}
	fresh := newClient(back.instance)
	if got := passkeyLogin(t, fresh, keys[1]); got.status != 200 {
		t.Errorf("back on 1.8.0: passkey login %d %s", got.status, got.body)
	}
	fresh = newClient(back.instance)
	fresh.do(t, get("/api/auth/state"))
	if got := fresh.do(t, send("POST", "/api/auth/login", map[string]any{"username": demo.Username, "password": "noch-ein-passwort"})); got.status != 200 {
		t.Errorf("back on 1.8.0: login %d %s", got.status, got.body)
	}
}

type options struct {
	Options struct {
		Challenge string
		User      struct{ ID string }
	}
}

func passkeyLogin(t *testing.T, c *client, key *softkey.Key) answer {
	t.Helper()
	challenge := parse[options](t, c.do(t, get("/login/passkey/options"))).Options.Challenge
	return c.do(t, send("POST", "/login/passkey", map[string]any{"credential": key.Assert(challenge), "remember": true}))
}

// passkeys adds, uses and removes passkeys and returns the one left for each server.
func (p *pair) passkeys(t *testing.T, at *clock) [2]*softkey.Key {
	t.Helper()
	p.all(t, send("POST", "/account/confirm", "{}"), send("POST", "/account/confirm", map[string]any{"password": "falsch"}), get("/account/nothing"), get("/account"), get("/login/passkey"), get("/login/passkey/nothing"), send("DELETE", "/account/passkeys/unknown", nil))
	at.advance(t, 16*time.Minute)
	p.all(t, get("/account/passkeys/options"), send("POST", "/account/passkeys", "{}"), send("DELETE", "/account/passkeys/unknown", nil), send("POST", "/account/confirm", map[string]any{"password": demo.Password}))
	var keys [2]*softkey.Key
	for i, name := range []string{"MacBook", "", strings.Repeat("ä", 60), strings.Repeat("ä", 61), "Telefon"} {
		at.advance(t, time.Second) // or the order is up to chance
		node, goes := p.both(t, get("/account/passkeys/options"))
		create := func(a answer) (*softkey.Key, request) {
			o := parse[options](t, a).Options
			key := softkey.New("uptime.example.com", uiURL)
			key.ID = fmt.Appendf(nil, "passkey-nummer-%d", i)
			return key, send("POST", "/account/passkeys", map[string]any{"name": name, "credential": key.Register(o.Challenge, o.User.ID)})
		}
		nodeKey, nodeRequest := create(node)
		goKey, goRequest := create(goes)
		if a, _ := p.each(t, nodeRequest, goRequest); a.status == 201 {
			keys = [2]*softkey.Key{nodeKey, goKey}
		}
		// A challenge counts once.
		p.each(t, nodeRequest, goRequest)
	}
	node, goes := p.both(t, get("/account/passkeys"))
	a, b := parse[[]named](t, node), parse[[]named](t, goes)
	if len(a) != 3 || len(b) != 3 {
		t.Fatalf("%d and %d passkeys", len(a), len(b))
	}
	p.each(t, send("DELETE", "/account/passkeys/"+a[0].ID, nil), send("DELETE", "/account/passkeys/"+b[0].ID, nil))
	p.all(t, get("/account/passkeys"), send("POST", "/account/passkeys", "{}"), send("POST", "/account/passkeys", "{"), send("POST", "/account/passkeys", map[string]any{"name": "x", "credential": map[string]any{"id": "a"}}),
		send("POST", "/account/passkeys", `"`+strings.Repeat("a", 64*1024)+`"`))

	// Login, right and wrong
	p.all(t, send("POST", "/login/passkey", "{}"), send("POST", "/login/passkey", map[string]any{"credential": map[string]any{"id": "a"}}))
	changes := map[string]func(*softkey.Key){
		"fine":           func(*softkey.Key) {},
		"other origin":   func(k *softkey.Key) { k.Origin = "https://evil.example.org" },
		"other rp":       func(k *softkey.Key) { k.RPID = "evil.example.org" },
		"old counter":    func(k *softkey.Key) { k.Counter = 0 },
		"unknown key":    func(k *softkey.Key) { k.ID = []byte("unbekannt-unbeka") },
		"other user":     func(k *softkey.Key) { k.UserHandle = "YW5kZXJl" },
		"cross origin":   func(k *softkey.Key) { k.ClientData = func(d map[string]any) { d["crossOrigin"] = true } },
		"top origin":     func(k *softkey.Key) { k.ClientData = func(d map[string]any) { d["topOrigin"] = uiURL } },
		"wrong type":     func(k *softkey.Key) { k.ClientData = func(d map[string]any) { d["type"] = "webauthn.create" } },
		"no crossOrigin": func(k *softkey.Key) { k.ClientData = func(d map[string]any) { delete(d, "crossOrigin") } },
	}
	for _, name := range slices.Sorted(maps.Keys(changes)) {
		var got [2]answer
		for i, c := range []*client{newClient(p.node.instance), newClient(p.goes.instance)} {
			used := *keys[i]
			changes[name](&used)
			got[i] = c.plain(passkeyLogin(t, c, &used))
			if name != "old counter" {
				keys[i].Counter = used.Counter
			}
		}
		p.count++
		if got[0].status != got[1].status || got[0].headers != got[1].headers || got[0].body != got[1].body {
			t.Errorf("passkey login, %s: node %d, go %d%s%s", name, got[0].status, got[1].status, excerpt(got[0].headers, got[1].headers), excerpt(got[0].body, got[1].body))
		}
		at.advance(t, 5*time.Minute)
	}
	p.all(t, get("/account/passkeys"), send("POST", "/api/auth/password", map[string]any{"currentPassword": demo.Password, "newPassword": "noch-ein-passwort"}))
	return keys
}

func TestFirstSetup(t *testing.T) {
	root := nodeRoot(t)
	p, _ := startBoth(t, root, newClock(t), t.TempDir(), nil)
	credentials := map[string]any{"setupToken": "falsch", "username": "admin", "password": "ein-langes-passwort"}
	p.all(t, get("/api/auth/state"), send("POST", "/api/auth/setup", "{}"), send("POST", "/api/auth/setup", credentials), send("POST", "/api/auth/login", map[string]any{"username": "a", "password": "b"}),
		get("/api/public/status"), get("/login/passkey/options"), get("/account/passkeys"), send("POST", "/login/passkey", "{}"))
}

func TestCoreMode(t *testing.T) {
	root := nodeRoot(t)
	at := newClock(t)
	p, _ := startBoth(t, root, at, sampleDatabase(t, root, at), settings{"PK95_CORE_MODE": "1", "PK95_CORE_URL": "http://127.0.0.1:1", "PK95_CORE_TOKEN": coreToken, "PK95_UI_URL": uiURL})
	bearer := map[string]string{"Authorization": "Bearer " + coreToken}
	paths := []string{"/api/monitors", "/api/channels", "/api/status-pages", "/api/auth/state", "/api/health", "/api/public/status", "/core/health", "/core/manifest", "/core/nothing", "/core", "/api/nothing", "/account/passkeys", "/login/passkey/options",
		"/", "/login", "/status", "/status/", "/status/a", "/status/a/b", "/favicon.svg", "/ui/theme.js", "/ui/", "/index.html", "/assets/missing.js"}
	for _, path := range paths {
		p.all(t, get(path), get(path).headers(bearer), get(path).headers(map[string]string{"Authorization": "Bearer falsch"}), get(path).headers(map[string]string{"Authorization": "bearer " + coreToken}), request{method: "HEAD", path: path})
	}
	for _, path := range []string{"/api/auth/setup", "/api/auth/login", "/api/auth/logout", "/api/auth/password", "/core/backup/prepare", "/api/monitors", "/api/status-pages"} {
		p.all(t, send("POST", path, "{}"), send("POST", path, "{}").headers(bearer), send("POST", path, nil).headers(map[string]string{"Authorization": "Bearer " + coreToken, "Content-Type": ""}))
	}
}

func TestDemoMode(t *testing.T) {
	root := nodeRoot(t)
	at := newClock(t)
	p, _ := startBoth(t, root, at, t.TempDir(), settings{"PK95_DEMO": "1", "PK95_UI_URL": uiURL})
	p.login(t)
	list := func(a answer) string { return parse[[]named](t, a)[0].ID }
	node, goes := p.node.do(t, get("/api/monitors")), p.goes.do(t, get("/api/monitors"))
	same := func(method, path, suffix string, a, b answer) {
		t.Helper()
		body := any(nil)
		if method != "GET" {
			body = "{}"
		}
		x, y := send(method, path+list(a)+suffix, body), send(method, path+list(b)+suffix, body)
		x.shape, y.shape = true, true
		p.each(t, x, y)
	}
	for _, path := range []string{"/api/monitors", "/api/channels", "/api/status-pages", "/api/public/status", "/api/auth/state", "/account/passkeys", "/account/passkeys/options", "/login/passkey/options", "/api/health"} {
		r := get(path)
		r.shape = true
		p.both(t, r)
	}
	for _, suffix := range []string{"", "/incidents", "/history", "/history?range=30d"} {
		same("GET", "/api/monitors/", suffix, node, goes)
	}
	for _, suffix := range []string{"/check-now", "/pause", "/resume", "/test"} {
		same("POST", "/api/monitors/", suffix, node, goes)
	}
	same("PUT", "/api/monitors/", "", node, goes)
	same("DELETE", "/api/monitors/", "", node, goes)
	for _, path := range []string{"/api/monitors", "/api/monitors/test", "/api/monitors/groups/rename", "/api/channels", "/api/channels/telegram/chats", "/api/status-pages", "/api/auth/password", "/api/auth/setup", "/account/confirm", "/account/passkeys", "/login/passkey", "/core/backup/prepare", "/", "/api/push/" + strings.Repeat("a", 43), "/api/nothing"} {
		p.all(t, send("POST", path, "{}"), send("DELETE", path, "{}"))
	}
	p.all(t, send("POST", "/api/auth/logout", "{}"), get("/api/auth/state"))
}
