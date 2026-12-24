// Package httpapi answers the HTTP requests: the API, PK95 Core's endpoints, the passkey paths, the
// interface and the public status pages.
package httpapi

import (
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"pk95uptime/internal/auth"
	"pk95uptime/internal/channels"
	"pk95uptime/internal/checks"
	"pk95uptime/internal/config"
	"pk95uptime/internal/core"
	"pk95uptime/internal/demo"
	"pk95uptime/internal/events"
	"pk95uptime/internal/js"
	"pk95uptime/internal/log"
	"pk95uptime/internal/loop"
	"pk95uptime/internal/monitors"
	"pk95uptime/internal/notify"
	"pk95uptime/internal/passkeys"
	"pk95uptime/internal/ratelimit"
	"pk95uptime/internal/scheduler"
	"pk95uptime/internal/statuspage"
	"pk95uptime/internal/store"
	"pk95uptime/internal/weburl"
)

const (
	maxBody          = 256 * 1024
	maxPasskeyBody   = 64 * 1024
	sseKeepalive     = 25 * time.Second
	pushesPerMinute  = 60
	attemptsPerIP    = 5
	maxTrackedPushes = 10_000
	maxDrained       = 4 * 1024 * 1024
	drainTimeout     = 5 * time.Second
)

const contentSecurityPolicy = "default-src 'self'; " +
	// Motion writes inline style attributes while animating.
	"style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"

// Server holds the services behind the API. All of them belong to the holder of the loop lock.
type Server struct {
	Loop      *loop.Loop
	Config    *config.Config
	Version   string
	DB        *store.DB
	Monitors  *monitors.Store
	Channels  *channels.Store
	Notifier  *notify.Notifier
	Scheduler *scheduler.Scheduler
	Bus       *events.Bus
	Auth      *auth.Service
	Pages     *statuspage.Service
	Passkeys  *passkeys.Service
	Now       func() int64
	// Interface serves the pages and their files (package web); nil answers them with 404.
	Interface Interface

	// The rest has defaults; tests replace it.
	Check        checks.Checker
	Attempts     *ratelimit.AttemptGuard
	PushLimiter  *ratelimit.Limiter
	SSEKeepalive time.Duration

	challenges   *passkeys.Challenges
	publicOrigin string
	routes       []route
}

// Interface is the web interface (package web): the pages, read from this API in-process.
type Interface interface {
	http.Handler
	ErrorPage(w http.ResponseWriter, r *http.Request, code int)
}

// Init fills in the defaults. Call it once before serving.
func (s *Server) Init() error {
	if s.Check == nil {
		s.Check = checks.Run
	}
	if s.Attempts == nil {
		s.Attempts = ratelimit.NewAttemptGuard(attemptsPerIP, s.Now)
	}
	if s.PushLimiter == nil {
		s.PushLimiter = ratelimit.New(pushesPerMinute, time.Minute, maxTrackedPushes, s.Now)
	}
	if s.SSEKeepalive == 0 {
		s.SSEKeepalive = sseKeepalive
	}
	s.challenges = passkeys.NewChallenges(s.Now)
	if s.Config.PublicURL != "" {
		u, err := weburl.Parse(s.Config.PublicURL)
		if err != nil {
			return err
		}
		s.publicOrigin = u.Origin()
	}
	s.routes = append(s.apiRoutes(), s.passkeyRoutes()...)
	return nil
}

type handler func(c *request) error

type route struct {
	method, pattern string
	segments        []string
	handle          handler
}

func on(method, pattern string, handle handler) route {
	return route{method, pattern, strings.Split(pattern, "/"), handle}
}

// match compares segment by segment. ":id" stands for one that is not empty.
func (r *route) match(method string, segments []string) (map[string]string, bool) {
	if r.method != method || len(r.segments) != len(segments) {
		return nil, false
	}
	var params map[string]string
	for i, want := range r.segments {
		if name, isParam := strings.CutPrefix(want, ":"); isParam {
			if segments[i] == "" {
				return nil, false
			}
			if params == nil {
				params = map[string]string{}
			}
			params[name] = decode(segments[i])
		} else if want != segments[i] {
			return nil, false
		}
	}
	return params, true
}

// dispatch runs the route for this request, or returns none.
func (c *request) dispatch(none error) error {
	method := c.r.Method
	if method == "HEAD" {
		method = "GET"
	}
	segments := strings.Split(c.path, "/")
	for i := range c.server.routes {
		route := &c.server.routes[i]
		if params, ok := route.match(method, segments); ok {
			c.params, c.route = params, route.pattern
			return route.handle(c)
		}
	}
	return none
}

func under(path, prefix string) bool {
	return path == prefix || strings.HasPrefix(path, prefix+"/")
}

// requestURL resolves "..", "%2e%2e" and the like the way a browser does.
func requestURL(r *http.Request) (*weburl.URL, error) {
	target := r.RequestURI
	if strings.HasPrefix(target, "/") {
		target = "http://" + r.Host + target
	}
	u, err := weburl.Parse(target)
	if err == nil && !u.IsHTTP() {
		err = errors.New("not an http URL")
	}
	return u, err
}

// keptEncoded are characters with a meaning of their own in an address, and "%": decoding them would
// change which path it is.
var keptEncoded = regexp.MustCompile(`(?i)%(?:2[3-6BCF]|3[ABDF]|40)`)

// routePath decodes the path for matching. Parameters are decoded once more on their own.
func routePath(u *weburl.URL) string {
	path := u.Pathname()
	var b strings.Builder
	at := 0
	for _, kept := range keptEncoded.FindAllStringIndex(path, -1) {
		b.WriteString(decode(path[at:kept[0]]) + path[kept[0]:kept[1]])
		at = kept[1]
	}
	return b.String() + decode(path[at:])
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	u, err := requestURL(r)
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	c := &request{server: s, w: w, r: r, url: u, path: routePath(u), header: http.Header{}, limit: maxBody, route: "*"}
	if s.Interface != nil && isInterface(c.path) && (r.Method == "GET" || r.Method == "HEAD") {
		// The pages ask this API themselves, each call under the loop lock: not under it here.
		securityHeaders(w.Header())
		s.Interface.ServeHTTP(w, r)
		return
	}
	s.Loop.Do(func() { c.run() })
	for name, values := range c.header {
		w.Header()[name] = values
	}
	if c.stream != nil {
		c.stream()
		return
	}
	if c.status == errTooLarge.status {
		// Closing the connection on a client that is still sending would cost it the answer.
		_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(drainTimeout))
		_, _ = io.CopyN(io.Discard, r.Body, maxDrained)
	}
	if c.status != http.StatusNoContent {
		w.Header().Set("Content-Length", strconv.Itoa(len(c.body)))
	}
	w.WriteHeader(c.status)
	if r.Method != "HEAD" {
		_, _ = w.Write(c.body) // a client that went away needs no answer
	}
}

// securityHeaders are on every answer, the pages' included.
func securityHeaders(h http.Header) {
	h.Set("Content-Security-Policy", contentSecurityPolicy)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "same-origin")
	h.Set("X-Frame-Options", "DENY")
}

// isInterface: a page or a file of the web interface, not the API, PK95 Core or the passkey API.
func isInterface(path string) bool {
	return !under(path, "/api") && !under(path, "/core") && !isPasskeyPath(path)
}

// run collects the answer. The headers set here are on every answer, whatever happened before.
func (c *request) run() {
	defer func() {
		if problem := recover(); problem != nil {
			c.answerError(fmt.Errorf("panic: %v", problem))
		}
		securityHeaders(c.header)
		if under(c.path, "/api") && c.header.Get("Cache-Control") == "" {
			c.header.Set("Cache-Control", "no-store")
		}
	}()
	if err := c.serve(); err != nil {
		c.answerError(err)
	}
}

type errorBody struct {
	Error  string            `json:"error"`
	Fields map[string]string `json:"fields,omitempty"`
	Code   string            `json:"code,omitempty"`
}

func (c *request) answerError(err error) {
	var expected *httpError
	var busy *ratelimit.BusyError
	var invalid *channels.ValidationError
	switch {
	case errors.As(err, &expected):
	case errors.As(err, &busy):
		expected = &httpError{status: 429, message: "Der Server ist gerade ausgelastet. Bitte in ein paar Sekunden erneut versuchen.", retryAfterMs: busy.RetryAfterMs}
	case errors.As(err, &invalid):
		expected = fieldError(invalid.Fields)
	default:
		log.Error(c.r.Method+" "+c.route+" fehlgeschlagen", err)
		expected = fail(500, "Interner Serverfehler")
	}
	if expected.retryAfterMs > 0 {
		c.header.Set("Retry-After", strconv.FormatInt((expected.retryAfterMs+999)/1000, 10))
	}
	c.stream = nil
	_ = c.json(expected.status, errorBody{expected.message, expected.fields, expected.code}) // strings always encode
}

// serve decides which part of the app answers. Anything not listed needs a session.
func (c *request) serve() error {
	config := c.server.Config
	// Demo mode is read-only. Before every route, so that a new one is locked by default. What stays
	// open is listed in package demo.
	if config.Demo && demo.Refuses(c.r.Method, c.path) {
		return fail(403, demo.Locked)
	}
	switch {
	case under(c.path, "/api"):
		if err := c.guardAPI(); err != nil {
			return err
		}
		return c.dispatch(fail(404, "Diese API-Route gibt es nicht"))
	case under(c.path, "/core"):
		c.header.Set("Cache-Control", "no-store")
		return c.dispatch(fail(404, "Diese Route gibt es nicht"))
	case isPasskeyPath(c.path):
		done, err := c.guardPasskeys()
		if err != nil || done {
			return err
		}
		c.header.Set("Cache-Control", "no-store")
		return c.dispatch(fail(404, "Diese Route gibt es nicht"))
	}
	return c.text(404, "Nicht gefunden")
}

const (
	csrfExpired   = "Die Sitzung ist abgelaufen. Bitte die Seite neu laden."
	managedByCore = "Diese Instanz wird über PK95 Core verwaltet"
	signInFirst   = "Bitte zuerst anmelden"
)

// coreSession is what requests with Core's service token act as.
var coreSession = &auth.Session{TokenHash: "pk95-core", UserID: "pk95-core", Username: "PK95 Core"}

func (c *request) guardAPI() error {
	s := c.server
	isPush := strings.HasPrefix(c.path, "/api/push/")
	writing := !c.reading() && !isPush
	if writing {
		if err := c.assertJSONSameOrigin(true); err != nil {
			return err
		}
	}

	// Deny by default: only the listed paths work without a session, so a route added later cannot end
	// up public by accident.
	if s.Config.Core != nil {
		switch c.path {
		case "/api/auth/setup", "/api/auth/login", "/api/auth/logout", "/api/auth/password":
			return fail(403, managedByCore)
		}
	}
	open := isPush || strings.HasPrefix(c.path, "/api/public/status/")
	switch c.path {
	case "/api/health", "/api/public/status", "/api/auth/state", "/api/auth/setup", "/api/auth/login":
		open = true
	}
	switch {
	case open:
	case s.Config.Core != nil:
		// Only PK95 Core's service token, no cookie sessions.
		if !core.BearerMatches(c.r.Header.Get("Authorization"), s.Config.Core.Token) {
			return fail(401, managedByCore)
		}
		c.session = coreSession
	default:
		if err := c.requireCookieSession(); err != nil {
			return err
		}
	}

	// Own accounts only; Core's service token is no browser session.
	if writing && s.Config.Core == nil {
		if err := c.assertCSRF(); err != nil {
			return err
		}
	}
	if c.r.ContentLength > c.limit {
		return errTooLarge
	}
	return nil
}

// assertJSONSameOrigin: a cross-site form can only send a few content types, and a browser always
// names the origin of a cross-site fetch.
func (c *request) assertJSONSameOrigin(requireJSON bool) error {
	contentType, _, _ := strings.Cut(c.r.Header.Get("Content-Type"), ";")
	if requireJSON && strings.ToLower(js.Trim(contentType)) != "application/json" {
		return fail(415, "Die Anfrage muss als application/json gesendet werden")
	}
	if len(c.r.Header.Values("Origin")) == 0 {
		return nil
	}
	u, err := weburl.Parse(c.r.Header.Get("Origin"))
	if err == nil {
		origin, ui := u.Origin(), c.server.Config.UI
		if origin == c.server.publicOrigin && origin != "" || ui != nil && origin == ui.Origin || u.Host() == strings.ToLower(c.r.Host) {
			return nil
		}
	}
	return fail(403, "Anfrage von fremder Herkunft abgelehnt")
}

func (c *request) assertCSRF() error {
	if auth.CSRFMatches(c.r.Header.Get(auth.CSRFHeader), c.cookie(auth.CSRFCookie)) {
		return nil
	}
	return &httpError{status: 403, message: csrfExpired, code: "csrf"}
}

// requireCookieSession finds the session of the cookie and sends the cookie again when its time was
// extended.
func (c *request) requireCookieSession() error {
	token := c.cookie(auth.SessionCookie)
	if token == "" {
		return fail(401, signInFirst)
	}
	session, err := c.server.Auth.Authenticate(token)
	if err != nil {
		return err
	}
	if session == nil {
		return fail(401, signInFirst)
	}
	if session.Renewed {
		c.writeSessionCookie(token, session.Persistent)
	}
	c.session = session
	return nil
}

// writeSessionCookie: "Angemeldet bleiben" lasts 30 days. Otherwise the cookie ends with the browser.
func (c *request) writeSessionCookie(token string, persistent bool) {
	if persistent {
		c.setCookie(auth.SessionCookie, token, auth.SessionTTL)
	} else {
		c.setCookie(auth.SessionCookie, token, untilBrowserCloses)
	}
}

func (c *request) startSession(userID string, options auth.SessionOptions) error {
	token, err := c.server.Auth.CreateSession(userID, options)
	if err == nil {
		c.writeSessionCookie(token, options.Persistent)
	}
	return err
}

// csrfCookie returns the CSRF token of this browser and gives it one if needed.
func (c *request) csrfCookie() string {
	token := c.cookie(auth.CSRFCookie)
	if len(token) < 32 {
		token = auth.NewCSRFToken()
		c.setCookie(auth.CSRFCookie, token, auth.CSRFTTL)
	}
	return token
}

func (c *request) reserveAttempt(scope string) (refund func(), err error) {
	decision, refund := c.server.Attempts.Reserve(scope, c.clientIP())
	if decision.Allowed {
		return refund, nil
	}
	minutes := max(1, int64(math.Ceil(float64(decision.RetryAfterMs)/60_000)))
	wait := "in 1 Minute"
	if minutes > 1 {
		wait = fmt.Sprintf("in %d Minuten", minutes)
	}
	return nil, &httpError{status: 429, message: "Zu viele Fehlversuche. Bitte " + wait + " erneut versuchen.", retryAfterMs: decision.RetryAfterMs}
}

// checkPassword reserves an attempt, then runs a password check. A check that never gave a verdict,
// because the queue was full, costs the client nothing: otherwise an attack by others would use up
// the budget of whoever tries to log in meanwhile.
func (c *request) checkPassword(scope string, verify func() error) (refund func(), err error) {
	refund, err = c.reserveAttempt(scope)
	if err != nil {
		return nil, err
	}
	if err := verify(); err != nil {
		refund()
		return nil, err
	}
	return refund, nil
}

// PublicHandler serves the public port (PUBLIC_PORT): only the public status pages, for a proxy in
// front of it, e.g. https://status.example.org/status/<slug>. The main port keeps admin, API, push
// and PK95 Core. It is an allow list in front of the full app, so a route added to the app later
// stays off this port unless it is added here.
func (s *Server) PublicHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, err := requestURL(r)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if (r.Method == "GET" || r.Method == "HEAD") && s.isPublic(u.Pathname()) {
			s.ServeHTTP(w, r)
			return
		}
		header := w.Header()
		header.Set("Content-Type", "text/plain; charset=UTF-8")
		header.Set("Cache-Control", "no-store")
		header.Set("X-Content-Type-Options", "nosniff")
		header.Set("X-Frame-Options", "DENY")
		header.Set("Referrer-Policy", "same-origin")
		w.WriteHeader(http.StatusNotFound)
		if r.Method != "HEAD" {
			_, _ = w.Write([]byte("Nicht gefunden"))
		}
	})
}

var (
	// The addresses of the public status page, limited to the characters of a slug.
	publicPage = regexp.MustCompile(`^/status(?:/[A-Za-z0-9-]{1,60})?/?$`)
	publicAPI  = regexp.MustCompile(`^/api/public/status(?:/[A-Za-z0-9-]{1,60})?$`)
)

func (s *Server) isPublic(path string) bool {
	return publicPage.MatchString(path) || publicAPI.MatchString(path) || isPublicFile(path)
}

// isPublicFile: what the public page loads, the files of PK95 Design and its own, never uptime.js.
func isPublicFile(path string) bool {
	switch {
	case path == "/favicon.svg", path == "/static/uptime.css":
		return true
	case strings.HasPrefix(path, "/ui/") && !strings.Contains(path, ".."):
		return true
	}
	return false
}
