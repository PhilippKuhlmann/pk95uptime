package web

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"pk95uptime/internal/model"
)

// fakeAPI answers the API paths the pages read, from canned data.
type fakeAPI struct {
	signedIn bool
	setup    bool
	monitors []model.MonitorListItem
	public   map[string]any
}

func (f *fakeAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	answer := func(v any) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(v)
	}
	if r.RequestURI == "" {
		http.Error(w, "no request target", http.StatusBadRequest)
		return
	}
	switch p := r.URL.Path; {
	case p == "/api/auth/state":
		name := "admin"
		state := authState{Authenticated: f.signedIn, SetupRequired: f.setup, CSRFToken: &name, Version: "9.9.9"}
		if f.signedIn {
			state.Username = &name
		}
		answer(state)
	case strings.HasPrefix(p, "/api/public/status"):
		slug := strings.TrimPrefix(strings.TrimPrefix(p, "/api/public/status"), "/")
		page, ok := f.public[slug]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			answer(map[string]string{"error": "Keine Statusseite"})
			return
		}
		answer(page)
	case !f.signedIn:
		w.WriteHeader(http.StatusUnauthorized)
		answer(map[string]string{"error": "Bitte zuerst anmelden"})
	case p == "/api/monitors":
		answer(f.monitors)
	case p == "/api/channels", p == "/api/status-pages":
		answer([]any{})
	default:
		w.WriteHeader(http.StatusNotFound)
		answer(map[string]string{"error": "Nicht gefunden"})
	}
}

var testNow = time.Date(2026, 11, 8, 14, 20, 0, 0, time.Local)

func newHandler(t *testing.T, api http.Handler) *Handler {
	t.Helper()
	h, err := New(Config{API: api, Version: "9.9.9", Now: func() time.Time { return testNow }})
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func get(t *testing.T, h http.Handler, path string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec
}

func item(name, group, status, target string) model.MonitorListItem {
	return model.MonitorListItem{MonitorSummary: model.MonitorSummary{ID: "id-" + name, Name: name, Group: group, Status: status, Type: "http", Target: target, Beats: []model.Beat{}}}
}

func TestFormats(t *testing.T) {
	p := func(v float64) *float64 { return &v }
	for _, c := range []struct {
		in   *float64
		want string
	}{{p(81.85), "81,85\u00a0%"}, {p(99.995), "99,99\u00a0%"}, {p(100), "100\u00a0%"}, {p(0), "0,00\u00a0%"}, {nil, "–"}} {
		if got := percent(c.in); got != c.want {
			t.Errorf("percent %v: got %q", c.in, got)
		}
	}
	ms := func(v int64) *int64 { return &v }
	for in, want := range map[int64]string{72: "72\u00a0ms", 1250: "1,25\u00a0s", 12_400: "12\u00a0s"} {
		if got := latency(ms(in)); got != want {
			t.Errorf("latency %d: got %q", in, got)
		}
	}
	if got := shortDateTime(time.Date(2026, 11, 7, 13, 4, 0, 0, time.Local).UnixMilli()); got != "07.11., 13:04" {
		t.Errorf("got %q", got)
	}
	start := time.Date(2026, 11, 3, 0, 0, 0, 0, time.Local).UnixMilli()
	if got := span(start, start+day); got != "3. Nov. 2026" {
		t.Errorf("day: got %q", got)
	}
	hours := time.Date(2026, 11, 8, 14, 0, 0, 0, time.Local).UnixMilli()
	if got := span(hours, hours+hour); got != "8. Nov., 14–15\u00a0Uhr" {
		t.Errorf("hour: got %q", got)
	}
	late := time.Date(2026, 11, 8, 23, 0, 0, 0, time.Local).UnixMilli()
	if got := span(late, late+hour); got != "8. Nov., 23–24\u00a0Uhr" {
		t.Errorf("midnight: got %q", got)
	}
	now := testNow.UnixMilli()
	for in, want := range map[int64]string{now - 10*second: "gerade eben", now - 5*minute: "vor 5\u00a0Min.", now - 2*hour: "vor 2\u00a0Std.", now - 3*day: "vor 3\u00a0Tagen", now + 2*day: "in 2\u00a0Tagen"} {
		if got := relative(in, now); got != want {
			t.Errorf("relative %d: got %q", now-in, got)
		}
	}
	for in, want := range map[int64]string{45 * second: "45\u00a0Sek.", 12 * minute: "12\u00a0Min.", 3*hour + 5*minute: "3\u00a0Std. 5\u00a0Min.", 2*day + 4*hour: "2\u00a0Tage 4\u00a0Std."} {
		if got := duration(in); got != want {
			t.Errorf("duration %d: got %q", in, got)
		}
	}
}

func matchAll(body, pattern string) string {
	var out []string
	for _, m := range regexp.MustCompile(pattern).FindAllStringSubmatch(body, -1) {
		out = append(out, m[1])
	}
	return strings.Join(out, "|")
}

// The list: groups in German order with the ungrouped last (a group named like it stays its own),
// inside down before warn before up, the search over name, target and group, the counts per group.
func TestMonitorList(t *testing.T) {
	api := &fakeAPI{signedIn: true, monitors: []model.MonitorListItem{
		item("Zeta", "Webseiten", "up", "https://zeta.example"),
		item("alpha", "Webseiten", "down", "https://alpha.example"),
		item("Beta", "Webseiten", "warn", "https://beta.example"),
		item("Ohne", "", "up", "192.0.2.1"),
		item("Ölheizung", "Ärztehaus", "up", "198.51.100.7"),
		item("Fake", "Ohne Gruppe", "paused", "203.0.113.9"),
	}}
	h := newHandler(t, api)
	body := get(t, h, "/").Body.String()
	if got := matchAll(body, `data-group="([^"]*)"`); got != "Ärztehaus|Ohne Gruppe|Webseiten|" {
		t.Errorf("groups: %q", got)
	}
	if got := matchAll(body, `data-monitor="id-([^"]+)"`); got != "Ölheizung|Fake|alpha|Beta|Zeta|Ohne" {
		t.Errorf("rows: %q", got)
	}
	for _, want := range []string{"1 Ausfall", "1 Warnung", "6 Monitore · 3 online · 1 offline · 1 mit Warnung · 1 pausiert", "1 Monitor ist offline"} {
		if !strings.Contains(body, want) {
			t.Errorf("no %q", want)
		}
	}
	for query, want := range map[string]string{"?suche=ZETA": "Zeta", "?suche=198.51": "Ölheizung", "?suche=webseiten": "alpha|Beta|Zeta", "?status=down": "alpha"} {
		if got := matchAll(get(t, h, "/"+query).Body.String(), `data-monitor="id-([^"]+)"`); got != want {
			t.Errorf("%s: %q", query, got)
		}
	}
	if got := get(t, h, "/?suche=nichts").Body.String(); !strings.Contains(got, "Kein Monitor passt dazu") {
		t.Error("no empty state for the search")
	}
	if got := get(t, newHandler(t, &fakeAPI{signedIn: true}), "/").Body.String(); !strings.Contains(got, "Noch keine Monitore") {
		t.Error("no empty state")
	}
}

func TestAddresses(t *testing.T) {
	h := newHandler(t, &fakeAPI{signedIn: true})
	for _, path := range []string{"/monitors/%25zz", "/monitors/unbekannt", "/status-pages/unbekannt"} {
		if rec := get(t, h, path); rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), `data-error-page="404"`) {
			t.Errorf("%s: %d", path, rec.Code)
		}
	}
	if rec := get(t, h, "/status-page"); rec.Code != http.StatusMovedPermanently || rec.Header().Get("Location") != "/status-pages" {
		t.Errorf("old address: %d %v", rec.Code, rec.Header())
	}
	out := newHandler(t, &fakeAPI{})
	if rec := get(t, out, "/monitors/abc?zeitraum=7d"); rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != "/login?next=%2Fmonitors%2Fabc%3Fzeitraum%3D7d" {
		t.Errorf("signed out: %d %v", rec.Code, rec.Header())
	}
	if rec := get(t, out, "/login?next=//evil.example"); !strings.Contains(rec.Body.String(), `data-next="/"`) {
		t.Error("an address of another site is taken as next")
	}
	if rec := get(t, newHandler(t, &fakeAPI{setup: true}), "/login"); !strings.Contains(rec.Body.String(), "data-setup-form") {
		t.Error("no setup form")
	}
}

// The login page: the passkey only by the button below the form, never offered in the user name
// field; both drawings, one per theme; the demo hint in the card; only this app's logo and drawing.
func TestLoginPage(t *testing.T) {
	body := get(t, newHandler(t, &fakeAPI{}), "/login").Body.String()
	if strings.Contains(body, "webauthn") {
		t.Error("conditional UI in the user name field")
	}
	for _, want := range []string{`autocomplete="username"`, "data-passkey-login", "Mit Passkey anmelden", "/ui/plans/uptime.svg", "/ui/plans/uptime-dark.svg", "Angemeldet bleiben"} {
		if !strings.Contains(body, want) {
			t.Errorf("no %q", want)
		}
	}
	demo, err := New(Config{API: &fakeAPI{}, Version: "9.9.9", Demo: true})
	if err != nil {
		t.Fatal(err)
	}
	page := get(t, demo, "/login").Body.String()
	if i, j := strings.Index(page, "data-demo-login"), strings.Index(page, "pk-sheetpage__plan"); i < 0 || j < i {
		t.Error("the demo hint is not in the card before the drawing")
	}
	for _, dir := range []string{"ui/logos", "ui/plans"} {
		entries, err := fs.ReadDir(files, dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if !strings.HasPrefix(e.Name(), "uptime") {
				t.Errorf("%s/%s of another app ships", dir, e.Name())
			}
		}
	}
}

func TestErrorPages(t *testing.T) {
	h := newHandler(t, &fakeAPI{signedIn: true})
	for code, title := range map[int]string{403: "Kein Zugriff", 404: "Diese Seite gibt es nicht", 419: "Formular abgelaufen", 429: "Zu viele Anfragen", 500: "Da ist etwas schiefgelaufen"} {
		rec := httptest.NewRecorder()
		h.ErrorPage(rec, httptest.NewRequest(http.MethodGet, "/x", nil), code)
		body := rec.Body.String()
		if rec.Code != code || !strings.Contains(body, title) || !strings.Contains(body, fmt.Sprintf(`data-error-page="%d"`, code)) || !strings.Contains(body, `<a class="pk-btn"`) {
			t.Errorf("%d: %d", code, rec.Code)
		}
	}
	if rec := get(t, h, "/gibt-es-nicht"); rec.Code != 404 || !strings.Contains(rec.Body.String(), "Diese Seite gibt es nicht") {
		t.Errorf("unknown page: %d", rec.Code)
	}
}

// The public page: what the API returns and nothing of the admin, without JavaScript of its own.
func TestPublicPage(t *testing.T) {
	up := 99.95
	api := &fakeAPI{public: map[string]any{"homelab": map[string]any{
		"enabled": true, "title": "HomeLab", "description": "Zeile 1\nZeile 2", "range": "24h", "overall": "degraded", "updatedAt": testNow.UnixMilli(),
		"groups":    []any{map[string]any{"name": "", "monitors": []any{map[string]any{"key": "k1", "name": "Sicherung", "status": "operational", "uptime": up, "bars": []any{map[string]any{"start": 0, "end": 3600000, "uptime": up}}}}}},
		"incidents": []any{},
	}, "aus": map[string]any{"enabled": false}}}
	h := newHandler(t, api)
	rec := get(t, h, "/status/homelab")
	body := rec.Body.String()
	if rec.Code != 200 || !strings.Contains(body, "Sicherung") || !strings.Contains(body, "Einige Dienste eingeschränkt") || strings.Contains(body, "uptime.js") || strings.Contains(body, "pk-sidebar") || strings.Contains(body, "csrf") {
		t.Errorf("got %d", rec.Code)
	}
	for _, path := range []string{"/status/aus", "/status/unbekannt", "/status"} {
		if rec := get(t, h, path); rec.Code != 404 || !strings.Contains(rec.Body.String(), "Keine öffentliche Statusseite") {
			t.Errorf("%s: %d", path, rec.Code)
		}
	}
}

// Nothing of the old kit, of Tailwind or of Alpine comes back, and colours only through var(--pk-…).
func TestNoOldKit(t *testing.T) {
	for _, name := range []string{"ui/pk95.css", "ui/pk95.js", "ui/icons.json"} {
		if _, err := fs.Stat(files, name); err == nil {
			t.Errorf("%s is back", name)
		}
	}
	tailwind := regexp.MustCompile(`class="[^"]*\b(flex|grid-cols-\d|px-\d|py-\d|mt-\d|mb-\d|text-gray-\d+|bg-\w+-\d+|dark:\w+|sm:\w+|md:\w+|lg:\w+|rounded-\w+)\b`)
	hex := regexp.MustCompile(`#[0-9a-fA-F]{3,8}\b`)
	err := fs.WalkDir(files, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || strings.HasPrefix(p, "ui/") {
			return err
		}
		b, err := files.ReadFile(p)
		if err != nil {
			return err
		}
		text := string(b)
		if m := tailwind.FindString(text); m != "" {
			t.Errorf("%s: Tailwind class in %q", p, m)
		}
		if strings.HasSuffix(p, ".css") || strings.HasSuffix(p, ".html") {
			for _, m := range hex.FindAllString(text, -1) {
				t.Errorf("%s: colour %s", p, m)
			}
		}
		if strings.Contains(text, "x-data") || strings.Contains(text, "alpinejs") {
			t.Errorf("%s: Alpine", p)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, old := range []string{"../../web", "../../package.json", "../../tsconfig.json"} {
		if _, err := os.Stat(old); err == nil {
			t.Errorf("%s is back", old)
		}
	}
}

func TestAssets(t *testing.T) {
	h := newHandler(t, &fakeAPI{})
	rec := get(t, h, "/ui/pk95-ui.js?v=9.9.9")
	if rec.Code != 200 || !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") || rec.Header().Get("ETag") == "" {
		t.Errorf("got %d %v", rec.Code, rec.Header())
	}
	if rec := get(t, h, "/ui/components.css"); rec.Header().Get("Cache-Control") != "no-cache" {
		t.Errorf("without version: %v", rec.Header())
	}
	if rec := get(t, h, "/static/"); rec.Code != 404 {
		t.Errorf("directory: %d", rec.Code)
	}
}
