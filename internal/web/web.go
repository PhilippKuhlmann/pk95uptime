// Package web is the web interface of PK95 Uptime in PK95 Design (the package of ~/code/pk95design,
// copied unchanged to ui/ but for the logos and drawings of other apps; Uptime's own behaviour is
// static/uptime.js). The pages render on the server from the app's own JSON API, called in-process
// with the visitor's cookies; their actions call the API from the browser with the session cookie and
// the CSRF header. Under PK95 Core only the public status pages are served here.
package web

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"time"

	"pk95uptime/internal/log"
)

//go:embed ui static templates
var files embed.FS

// Config of the interface.
type Config struct {
	// API answers /api/*; the pages read their data from it in-process.
	API     http.Handler
	Version string
	// Demo (PK95_DEMO=1): the demo banner and the demo login.
	Demo bool
	// Core: PK95 Core manages the app. Only the public status pages remain here.
	Core bool
	Now  func() time.Time
}

// Handler serves the pages and the files under /ui/ and /static/.
type Handler struct {
	c      Config
	pages  map[string]*template.Template
	sheet  *template.Template // login, setup and error pages
	public *template.Template // the public status page
	assets http.Handler
	static http.Handler
	etags  map[string]string
}

type navItem struct{ Key, Path, Label, Icon string }

// The menu, as before in the React interface.
var nav = []navItem{
	{"monitors", "/", "Monitore", "signal"},
	{"status-pages", "/status-pages", "Statusseiten", "globe"},
	{"channels", "/channels", "Benachrichtigungen", "link"},
	{"settings", "/settings", "Einstellungen", "cog"},
}

// pageNames are the templates with a page of their own, each parsed onto layout and partials.
var pageNames = []string{"monitors", "monitor", "status-pages", "status-page", "channels", "settings", "account"}

// New parses the templates.
func New(c Config) (*Handler, error) {
	if c.Now == nil {
		c.Now = time.Now
	}
	h := &Handler{c: c, pages: map[string]*template.Template{}}
	icons, err := spriteIcons()
	if err != nil {
		return nil, err
	}
	funcs := h.funcs(icons)
	base, err := template.New("").Funcs(funcs).ParseFS(files, "templates/layout.html")
	if err != nil {
		return nil, err
	}
	for _, name := range pageNames {
		t, err := template.Must(base.Clone()).ParseFS(files, "templates/"+name+".html")
		if err != nil {
			return nil, err
		}
		h.pages[name] = t
	}
	// login, setup, error and public pages are blocks of layout.html of their own
	h.sheet, h.public = base, base
	if h.etags, err = assetTags(); err != nil {
		return nil, err
	}
	ui, _ := fs.Sub(files, "ui")
	st, _ := fs.Sub(files, "static")
	h.assets = http.StripPrefix("/ui/", http.FileServerFS(ui))
	h.static = http.StripPrefix("/static/", http.FileServerFS(st))
	return h, nil
}

// spriteIcons: the symbols of ui/icons.svg; {{icon}} refuses others, so a typo fails the page test.
func spriteIcons() (map[string]bool, error) {
	b, err := files.ReadFile("ui/icons.svg")
	if err != nil {
		return nil, err
	}
	icons := map[string]bool{}
	for _, m := range regexp.MustCompile(`<symbol[^>]* id="([a-z0-9-]+)"`).FindAllSubmatch(b, -1) {
		icons[string(m[1])] = true
	}
	if len(icons) == 0 {
		return nil, errors.New("web: no symbols in ui/icons.svg")
	}
	return icons, nil
}

// assetTags: an ETag per embedded file, so a request without the version (fonts.css loads the
// fonts, a stale tab) revalidates instead of keeping an old file.
func assetTags() (map[string]string, error) {
	tags := map[string]string{}
	err := fs.WalkDir(files, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !(strings.HasPrefix(p, "ui/") || strings.HasPrefix(p, "static/")) {
			return err
		}
		b, err := files.ReadFile(p)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(b)
		tags["/"+p] = `"` + hex.EncodeToString(sum[:8]) + `"`
		return nil
	})
	return tags, err
}

// IsAsset is a file under /ui/ or /static/.
func IsAsset(path string) bool {
	return strings.HasPrefix(path, "/ui/") || strings.HasPrefix(path, "/static/")
}

// IsPublic is what the public port (PUBLIC_PORT) may serve: the status pages and their files.
func IsPublic(path string) bool {
	return path == "/status" || path == "/status/" || publicPage.MatchString(path) || IsAsset(path) || path == "/favicon.svg"
}

var (
	publicPage  = regexp.MustCompile(`^/status/([^/]+)/?$`)
	monitorPage = regexp.MustCompile(`^/monitors/([^/]+)/?$`)
	statusEdit  = regexp.MustCompile(`^/status-pages/([^/]+)/?$`)
)

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	get := r.Method == http.MethodGet || r.Method == http.MethodHead
	switch {
	case IsAsset(p):
		h.serveAsset(w, r)
	case p == "/favicon.svg" && get:
		r.URL.Path = "/ui/logos/uptime.svg"
		h.serveAsset(w, r)
	case !get:
		h.errorPage(w, r, http.StatusNotFound)
	case p == "/status" || p == "/status/" || publicPage.MatchString(p):
		h.publicStatus(w, r)
	case h.c.Core:
		// The admin interface lives in PK95 Core. The public status pages and their files stay.
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte("PK95 Uptime wird über PK95 Core verwaltet."))
	case p == "/login":
		h.login(w, r)
	case p == "/status-page" || p == "/status-page/":
		// The single page of before lived here.
		http.Redirect(w, r, "/status-pages", http.StatusMovedPermanently)
	default:
		h.servePage(w, r)
	}
}

func (h *Handler) serveAsset(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	if strings.HasSuffix(p, "/") || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		http.NotFound(w, r)
		return
	}
	// The pages link ?v=<version>: kept a week. Anything else (the fonts of fonts.css)
	// revalidates by its ETag, so an update never shows an old file.
	if r.URL.Query().Get("v") == h.c.Version {
		w.Header().Set("Cache-Control", "public, max-age=604800, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	if tag := h.etags[p]; tag != "" {
		w.Header().Set("ETag", tag)
	}
	if strings.HasPrefix(p, "/ui/") {
		h.assets.ServeHTTP(w, r)
	} else {
		h.static.ServeHTTP(w, r)
	}
}

// ---------------------------------------------------------------- the API, in-process

// apiError is an answer of the API other than 2xx.
type apiError struct {
	Status  int
	Message string
}

func (e *apiError) Error() string { return e.Message }

// call asks the API in-process with the visitor's cookies; cookies it sets (a renewed session, the
// CSRF token) go on to the visitor. The answer lands in v.
func (h *Handler) call(w http.ResponseWriter, r *http.Request, path string, v any) error {
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, path, nil)
	if err != nil {
		return &apiError{500, "Interner Fehler."}
	}
	req.Host = r.Host
	req.RequestURI = path // as on the wire, which the API reads
	req.RemoteAddr = r.RemoteAddr
	req.Header.Set("Cookie", r.Header.Get("Cookie"))
	req.Header.Set("Accept", "application/json")
	for _, name := range []string{"X-Forwarded-For", "X-Forwarded-Proto", "X-Forwarded-Host"} {
		if value := r.Header.Get(name); value != "" {
			req.Header.Set(name, value)
		}
	}
	rec := httptest.NewRecorder()
	h.c.API.ServeHTTP(rec, req)
	for _, cookie := range rec.Result().Header.Values("Set-Cookie") {
		w.Header().Add("Set-Cookie", cookie)
	}
	if rec.Code < 200 || rec.Code > 299 {
		var e struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(rec.Body.Bytes(), &e) != nil || e.Error == "" {
			e.Error = fmt.Sprintf("Fehler %d.", rec.Code)
		}
		return &apiError{rec.Code, e.Error}
	}
	if v == nil {
		return nil
	}
	if err := json.Unmarshal(rec.Body.Bytes(), v); err != nil {
		log.Error("Antwort von "+path+" nicht lesbar", err)
		return &apiError{500, "Die Antwort von PK95 Uptime ist nicht lesbar."}
	}
	return nil
}

func statusOf(err error) int {
	var e *apiError
	if errors.As(err, &e) {
		return e.Status
	}
	return http.StatusInternalServerError
}

// authState is GET /api/auth/state.
type authState struct {
	SetupRequired bool    `json:"setupRequired"`
	Authenticated bool    `json:"authenticated"`
	Username      *string `json:"username"`
	CSRFToken     *string `json:"csrfToken"`
	Version       string  `json:"version"`
	Demo          bool    `json:"demo"`
}

// ---------------------------------------------------------------- pages

// view is what the layout needs; Data is the page's own.
type view struct {
	Title, Active, User, Initials, CSRF, Version string
	Nav                                          []navItem
	Data                                         any
	Demo                                         bool
	Now                                          int64
}

// page is one page of the signed-in interface: the template, the menu entry, the title and its data.
type page struct {
	Name, Active, Title string
	Data                any
}

// errNotFound makes a page answer with the 404 page.
var errNotFound = &apiError{http.StatusNotFound, "Nicht gefunden"}

func (h *Handler) servePage(w http.ResponseWriter, r *http.Request) {
	var state authState
	if err := h.call(w, r, "/api/auth/state", &state); err != nil {
		h.errorPage(w, r, http.StatusInternalServerError)
		return
	}
	if !state.Authenticated || state.Username == nil {
		h.toLogin(w, r)
		return
	}
	p, err := h.route(w, r)
	if err != nil {
		code := statusOf(err)
		if code == http.StatusUnauthorized {
			h.toLogin(w, r)
			return
		}
		if code != http.StatusNotFound && code != http.StatusForbidden {
			log.Error("Seite "+r.URL.Path+" nicht aufgebaut", err)
			code = http.StatusInternalServerError
		}
		h.errorPage(w, r, code)
		return
	}
	user := *state.Username
	initials := []rune(user)
	if len(initials) > 2 {
		initials = initials[:2]
	}
	csrf := ""
	if state.CSRFToken != nil {
		csrf = *state.CSRFToken
	}
	h.render(w, r, h.pages[p.Name], "layout", http.StatusOK, view{Title: p.Title, Active: p.Active, User: user,
		Initials: strings.ToUpper(string(initials)), CSRF: csrf, Version: h.c.Version, Nav: nav, Data: p.Data,
		Demo: h.c.Demo, Now: h.c.Now().UnixMilli()})
}

// toLogin: signed out, to the login, and back here afterwards.
func (h *Handler) toLogin(w http.ResponseWriter, r *http.Request) {
	target := "/login"
	if next := r.URL.RequestURI(); next != "/" {
		target += "?next=" + url.QueryEscape(next)
	}
	http.Redirect(w, r, target, http.StatusSeeOther)
}

// route finds the page of the address.
func (h *Handler) route(w http.ResponseWriter, r *http.Request) (page, error) {
	switch strings.TrimSuffix(r.URL.Path, "/") {
	case "":
		return h.monitorsPage(w, r)
	case "/status-pages":
		return h.statusPagesPage(w, r)
	case "/channels":
		return h.channelsPage(w, r)
	case "/settings":
		return page{"settings", "settings", "Einstellungen", nil}, nil
	case "/account":
		return page{"account", "", "Passkeys", nil}, nil
	}
	// The id in its escaped form, decoded once by the page, so "%" in an id stays what it is.
	if m := monitorPage.FindStringSubmatch(r.URL.EscapedPath()); m != nil {
		return h.monitorPage(w, r, m[1])
	}
	if m := statusEdit.FindStringSubmatch(r.URL.EscapedPath()); m != nil {
		return h.statusPageEditor(w, r, m[1])
	}
	return page{}, errNotFound
}

func pageHeaders(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
}

func (h *Handler) render(w http.ResponseWriter, r *http.Request, t *template.Template, name string, code int, data any) {
	var buf bytes.Buffer
	if err := t.ExecuteTemplate(&buf, name, data); err != nil {
		log.Error("Seite "+name+" nicht aufgebaut", err)
		if name == "error" {
			http.Error(w, "Interner Fehler", http.StatusInternalServerError)
			return
		}
		h.errorPage(w, r, http.StatusInternalServerError)
		return
	}
	pageHeaders(w)
	w.WriteHeader(code)
	if r.Method != http.MethodHead {
		_, _ = w.Write(buf.Bytes())
	}
}

// ---------------------------------------------------------------- login and setup

type loginView struct {
	Version, CSRF, Next string
	Setup, Demo         bool
}

func (h *Handler) login(w http.ResponseWriter, r *http.Request) {
	var state authState
	if err := h.call(w, r, "/api/auth/state", &state); err != nil {
		h.errorPage(w, r, http.StatusInternalServerError)
		return
	}
	next := r.URL.Query().Get("next")
	if !strings.HasPrefix(next, "/") || strings.HasPrefix(next, "//") || strings.HasPrefix(next, "/\\") || strings.HasPrefix(next, "/login") {
		next = "/"
	}
	if state.Authenticated {
		http.Redirect(w, r, next, http.StatusSeeOther)
		return
	}
	v := loginView{Version: h.c.Version, Next: next, Setup: state.SetupRequired, Demo: h.c.Demo}
	if state.CSRFToken != nil {
		v.CSRF = *state.CSRFToken
	}
	h.render(w, r, h.sheet, "login", http.StatusOK, v)
}

// ---------------------------------------------------------------- error pages

// errorView: an error page of PK95 Design (site/seiten/fehler*.html).
type errorView struct {
	Version, Title, Text, Href, Button string
	Code                               int
}

// errorPages: what each error says and the one way on.
var errorPages = map[int]errorView{
	http.StatusForbidden: {Title: "Kein Zugriff", Text: "Diese Seite ist für dein Konto gesperrt.", Href: "/", Button: "Zu den Monitoren"},
	http.StatusNotFound: {Title: "Diese Seite gibt es nicht", Text: "Vielleicht ist die Adresse falsch geschrieben, oder der Eintrag wurde gelöscht. Alle Monitore erreichst du über die Übersicht.",
		Href: "/", Button: "Zu den Monitoren"},
	419: {Title: "Formular abgelaufen", Text: "Das Formular war zu lange offen oder du bist inzwischen abgemeldet. Lade die Seite neu und versuche es noch einmal.",
		Href: "/", Button: "Neu laden"},
	http.StatusTooManyRequests: {Title: "Zu viele Anfragen", Text: "Zum Schutz vor fremden Zugriffen ist der Zugang kurz gesperrt. Versuche es in einer Minute noch einmal.",
		Href: "/login", Button: "Zur Anmeldung"},
	http.StatusInternalServerError: {Title: "Da ist etwas schiefgelaufen", Text: "Der Fehler liegt an PK95 Uptime, nicht an dir. Kommt er wieder, steht der Grund im Protokoll.",
		Href: "", Button: "Neu laden"},
}

// ErrorPage writes the error page of code, for the server around the interface.
func (h *Handler) ErrorPage(w http.ResponseWriter, r *http.Request, code int) {
	h.errorPage(w, r, code)
}

func (h *Handler) errorPage(w http.ResponseWriter, r *http.Request, code int) {
	v, ok := errorPages[code]
	if !ok {
		code = http.StatusInternalServerError
		v = errorPages[code]
	}
	v.Version, v.Code = h.c.Version, code
	if code == http.StatusInternalServerError || code == 419 {
		v.Href = r.URL.RequestURI()
	}
	h.render(w, r, h.sheet, "error", code, v)
}
