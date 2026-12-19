package httpapi

import (
	"errors"
	"io"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"pk95uptime/internal/auth"
	"pk95uptime/internal/js"
	"pk95uptime/internal/validate"
	"pk95uptime/internal/weburl"
)

// bodyTimeout is how long a client may take to send its body.
const bodyTimeout = 5 * time.Minute

// request is one request on its way through the middlewares to a route. The answer is collected here
// and written once the loop lock is released.
type request struct {
	server *Server
	w      http.ResponseWriter
	r      *http.Request
	url    *weburl.URL
	// path is what routes match: decoded, except for an encoded "%".
	path   string
	params map[string]string
	// route is the pattern that matched, for the log.
	route   string
	session *auth.Session

	status int
	header http.Header
	body   []byte
	// stream takes over the connection instead of body.
	stream func()
	// limit is the largest body this request may have.
	limit int64
}

// httpError becomes an answer of the form {"error": …}.
type httpError struct {
	status       int
	message      string
	fields       map[string]string
	code         string
	retryAfterMs int64
}

func (e *httpError) Error() string { return e.message }

func fail(status int, message string) *httpError { return &httpError{status: status, message: message} }

func notFound(what string) *httpError { return fail(404, what+" wurde nicht gefunden") }

func fieldError(fields map[string]string) *httpError {
	return &httpError{status: 400, message: "Bitte die markierten Felder prüfen", fields: fields}
}

func (c *request) json(status int, value any) error {
	body, err := js.JSON(value)
	if err != nil {
		return err
	}
	c.status, c.body = status, body
	c.header.Set("Content-Type", "application/json")
	return nil
}

type okAnswer struct {
	OK     bool `json:"ok"`
	Paused bool `json:"paused,omitempty"`
}

func (c *request) ok() error { return c.json(200, okAnswer{OK: true}) }

func (c *request) text(status int, text string) error {
	c.status, c.body = status, []byte(text)
	c.header.Set("Content-Type", "text/plain; charset=UTF-8")
	return nil
}

func (c *request) noContent() error {
	c.status, c.body = 204, nil
	return nil
}

func (c *request) reading() bool {
	return c.r.Method == "GET" || c.r.Method == "HEAD" || c.r.Method == "OPTIONS"
}

var errTooLarge = fail(413, "Die Anfrage ist zu groß")

// readBody waits for the body without the loop lock.
func (c *request) readBody() (raw []byte, err error) {
	c.server.Loop.Await(func() {
		_ = http.NewResponseController(c.w).SetReadDeadline(time.Now().Add(bodyTimeout))
		raw, err = io.ReadAll(io.LimitReader(c.r.Body, c.limit+1))
	})
	if err == nil && int64(len(raw)) > c.limit {
		return nil, errTooLarge
	}
	return raw, err
}

// read decodes the body and checks it. what reads the fields it needs.
func read[T any](c *request, what func(body any, fields validate.Fields) T) (T, error) {
	var none T
	raw, err := c.readBody()
	if errors.Is(err, errTooLarge) {
		return none, err
	}
	var body any
	if err == nil {
		body, err = validate.Decode(raw)
	}
	if err != nil {
		return none, fail(400, "Die Anfrage enthält kein gültiges JSON")
	}
	fields := validate.Fields{}
	if input := what(body, fields); len(fields) == 0 {
		return input, nil
	}
	return none, fieldError(fields)
}

var percentRuns = regexp.MustCompile(`(?:%[0-9A-Fa-f]{2})+`)

// decode replaces percent encoding and leaves alone what is none.
func decode(text string) string {
	if !strings.Contains(text, "%") {
		return text
	}
	if decoded, ok := js.DecodeURIComponent(text); ok {
		return decoded
	}
	return percentRuns.ReplaceAllStringFunc(text, func(run string) string {
		if decoded, ok := js.DecodeURIComponent(run); ok {
			return decoded
		}
		return run
	})
}

// query returns the first value of a parameter.
func (c *request) query(name string) (value string, found bool) {
	for pair := range strings.SplitSeq(strings.TrimPrefix(c.url.Search(), "?"), "&") {
		key, value, _ := strings.Cut(pair, "=")
		if decode(strings.ReplaceAll(key, "+", " ")) == name {
			return decode(strings.ReplaceAll(value, "+", " ")), true
		}
	}
	return "", false
}

func (c *request) cookie(name string) string {
	for _, header := range c.r.Header.Values("Cookie") {
		for pair := range strings.SplitSeq(header, ";") {
			key, value, found := strings.Cut(pair, "=")
			if !found || js.Trim(key) != name {
				continue
			}
			value = js.Trim(value)
			if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
				value = value[1 : len(value)-1]
			}
			return decode(value)
		}
	}
	return ""
}

// setCookie writes a cookie no script can read. A maxAge below 0 makes it end with the browser.
func (c *request) setCookie(name, value string, maxAge time.Duration) {
	var b strings.Builder
	b.WriteString(name + "=" + js.EncodeURIComponent(value))
	if maxAge >= 0 {
		b.WriteString("; Max-Age=" + strconv.FormatInt(int64(maxAge/time.Second), 10))
	}
	b.WriteString("; Path=/; HttpOnly")
	if c.server.Config.SecureCookies {
		b.WriteString("; Secure")
	}
	b.WriteString("; SameSite=Strict")
	c.header.Add("Set-Cookie", b.String())
}

const untilBrowserCloses = -1 * time.Second

var leadingZeros = regexp.MustCompile(`^0+(.)`)

// normalizeIP counts IPv4-mapped addresses as IPv4 and groups IPv6 clients by their /64 network,
// because a single customer usually controls a whole one. Spellings of the same address (case, leading
// zeros, zone) end up in the same bucket.
func normalizeIP(raw string) string {
	address := strings.ToLower(js.Trim(raw))
	address = strings.TrimPrefix(address, "::ffff:")
	address, _, _ = strings.Cut(address, "%")
	if !strings.Contains(address, ":") {
		return address
	}
	split := func(part string) []string {
		if part == "" {
			return nil
		}
		return strings.Split(part, ":")
	}
	halves := strings.Split(address, "::")
	groups := split(halves[0])
	var right []string
	if len(halves) > 1 {
		right = split(halves[1])
	}
	for missing := 8 - len(groups) - len(right); missing > 0; missing-- {
		groups = append(groups, "0")
	}
	groups = append(groups, right...)[:4]
	for i := range groups {
		groups[i] = leadingZeros.ReplaceAllString(groups[i], "$1")
	}
	return strings.Join(groups, ":") + "::/64"
}

// networkOf is the large network behind a normalized address: IPv4 /16, IPv6 /32. Only used to share
// the login queue fairly. It is deliberately coarse, because addresses are cheap inside a block like
// that, and a client sharing one with an attacker merely waits its turn.
func networkOf(ip string) string {
	separator, suffix := ".", ".0.0/16"
	if strings.Contains(ip, ":") {
		separator, suffix = ":", "::/32"
	}
	parts := append(strings.Split(ip, separator), "")
	return parts[0] + separator + parts[1] + suffix
}

func (c *request) clientIP() string {
	if c.server.Config.TrustProxy {
		// The rightmost entry is the one our own proxy added. Everything to its left comes from the
		// client and can say anything.
		entries := strings.Split(strings.Join(c.r.Header.Values("X-Forwarded-For"), ","), ",")
		if forwarded := js.Trim(entries[len(entries)-1]); forwarded != "" {
			return normalizeIP(forwarded)
		}
	}
	host, _, err := net.SplitHostPort(c.r.RemoteAddr)
	if err != nil {
		return "unknown"
	}
	return normalizeIP(host)
}

func (c *request) baseURL() string {
	if c.server.Config.PublicURL != "" {
		return c.server.Config.PublicURL
	}
	return c.url.Origin()
}
