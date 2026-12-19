package httpapi_test

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"pk95uptime/internal/auth"
	"pk95uptime/internal/config"
	"pk95uptime/internal/httpapi"
)

func TestSetup(t *testing.T) {
	s := start(t, setting{idle: true})
	token := s.setupToken()
	input := func(token string) object {
		return object{"setupToken": token, "username": "admin", "password": password}
	}
	c := s.client()
	c.call("GET", "/api/auth/state", nil).want(200).contains(`"setupRequired":true`)
	c.call("POST", "/api/auth/setup", input("falsch")).want(401)
	c.call("POST", "/api/auth/setup", object{"setupToken": token, "username": "admin", "password": "kurz"}).want(400).contains(`"password"`)

	// Only one of several requests with the valid token may win.
	var wait sync.WaitGroup
	statuses := make([]int, 5)
	for i := range statuses {
		c := s.client()
		c.call("GET", "/api/auth/state", nil)
		wait.Go(func() { statuses[i] = c.call("POST", "/api/auth/setup", input(token)).status })
	}
	wait.Wait()
	won := 0
	for _, status := range statuses {
		if status == 200 {
			won++
		}
	}
	if won != 1 || count(s, "SELECT COUNT(*) FROM users") != 1 {
		t.Errorf("got %v", statuses)
	}
	c.call("POST", "/api/auth/setup", input(token)).want(403)
	if s.setupToken() != "" {
		t.Error("a new token although there is an admin")
	}
}

func TestSessions(t *testing.T) {
	s := start(t, setting{idle: true})
	admin := s.admin()
	const day = 24 * 60 * 60_000

	// The answers for a wrong password and an unknown user must not differ.
	wrong := s.client().login("falsches-passwort").want(401)
	s.client().call("POST", "/api/auth/login", object{"username": "niemand", "password": password}).want(401).is(strings.TrimSpace(wrong.body))

	// A stray space in the username is no failure.
	c := s.client()
	cookie := c.call("POST", "/api/auth/login", object{"username": " admin ", "password": password}).want(200).header.Get("Set-Cookie")
	if !strings.Contains(cookie, "HttpOnly") || !strings.Contains(cookie, "SameSite=Strict") || strings.Contains(cookie, "Max-Age") || strings.Contains(cookie, "Secure") {
		t.Errorf("got %s", cookie)
	}
	c.call("GET", "/api/monitors", nil).want(200)
	if n := count(s, "SELECT COUNT(*) FROM sessions WHERE token_hash = '"+c.cookies[auth.SessionCookie]+"'"); n != 0 {
		t.Error("the database holds the token itself")
	}

	// Logging out ends the session in the database, not only the cookie.
	old := c.cookies[auth.SessionCookie]
	c.call("POST", "/api/auth/logout", nil).want(200)
	c.cookies[auth.SessionCookie] = old
	c.call("GET", "/api/monitors", nil).want(401)

	// Without "remember" 12 hours without use end the session, use extends it.
	short, long := s.client(), s.client()
	short.login(password).want(200)
	cookie = long.call("POST", "/api/auth/login", object{"username": "admin", "password": password, "remember": true}).want(200).header.Get("Set-Cookie")
	if !strings.Contains(cookie, "Max-Age=2592000") {
		t.Errorf("got %s", cookie)
	}
	s.ahead.Add(11 * 60 * 60_000)
	short.call("GET", "/api/monitors", nil).want(200)
	s.ahead.Add(11 * 60 * 60_000)
	short.call("GET", "/api/monitors", nil).want(200)
	s.ahead.Add(13 * 60 * 60_000)
	short.call("GET", "/api/monitors", nil).want(401)
	s.ahead.Add(27 * day)
	if cookie := long.call("GET", "/api/monitors", nil).want(200).header.Get("Set-Cookie"); !strings.Contains(cookie, "Max-Age=2592000") {
		t.Errorf("not extended: %s", cookie)
	}
	s.ahead.Add(31 * day)
	long.call("GET", "/api/monitors", nil).want(401)

	// Changing the password ends every other session.
	admin, other := s.client(), s.client()
	admin.login(password).want(200)
	other.login(password).want(200)
	admin.call("POST", "/api/auth/password", object{"currentPassword": "falsch", "newPassword": "ganz-neues-passwort"}).want(400).contains("currentPassword")
	admin.call("POST", "/api/auth/password", object{"currentPassword": password, "newPassword": "ganz-neues-passwort"}).want(200)
	admin.call("GET", "/api/monitors", nil).want(200)
	other.call("GET", "/api/monitors", nil).want(401)
	s.client().login(password).want(401)
	s.client().login("ganz-neues-passwort").want(200)
}

func TestSecureCookies(t *testing.T) {
	s := start(t, setting{idle: true, config: func(c *config.Config) { c.SecureCookies = true }})
	if cookie := s.client().call("GET", "/api/auth/state", nil).header.Get("Set-Cookie"); !strings.Contains(cookie, "Secure") || !strings.Contains(cookie, "HttpOnly") || !strings.Contains(cookie, "SameSite=Strict") {
		t.Errorf("got %s", cookie)
	}
}

func TestLoginLimit(t *testing.T) {
	for _, proxy := range []bool{false, true} {
		t.Run(fmt.Sprintf("behind a proxy %v", proxy), func(t *testing.T) {
			s := start(t, setting{idle: true, config: func(c *config.Config) { c.TrustProxy = proxy }})
			s.admin()
			const header, attacker, other = "X-Forwarded-For", "198.51.100.7", "203.0.113.7"

			// Parallel guesses must not slip past the limit.
			var wait sync.WaitGroup
			var mu sync.Mutex
			statuses := map[int]int{}
			for range 12 {
				c := s.client()
				c.call("GET", "/api/auth/state", nil)
				wait.Go(func() {
					status := c.login("falsches-passwort", header, "192.0.2.99, "+attacker).status
					mu.Lock()
					statuses[status]++
					mu.Unlock()
				})
			}
			wait.Wait()
			if statuses[401] != 5 || statuses[429] != 7 {
				t.Errorf("got %v", statuses)
			}
			blocked := s.client().login(password, header, attacker).want(429)
			if blocked.header.Get("Retry-After") == "" {
				t.Error("no Retry-After")
			}
			// Without a trusted proxy the header proves nothing.
			want := 429
			if proxy {
				want = 200
			}
			s.client().login(password, header, attacker+", "+other).want(want)
			s.ahead.Add((15 * time.Minute).Milliseconds())
			s.client().login(password, header, attacker).want(200)
		})
	}
}

// A flood of wrong passwords from ever new addresses must not keep the owner out.
func TestLoginDuringAFlood(t *testing.T) {
	s := start(t, setting{idle: true, config: func(c *config.Config) { c.TrustProxy = true }})
	s.admin()
	done := make(chan struct{})
	var wait sync.WaitGroup
	var mu sync.Mutex
	statuses := map[int]int{}
	for attacker := range 40 {
		c := s.client()
		c.call("GET", "/api/auth/state", nil)
		wait.Go(func() {
			for i := 0; ; i++ {
				select {
				case <-done:
					return
				default:
				}
				status := c.login("falsches-passwort", "X-Forwarded-For", fmt.Sprintf("2001:db8:%x:%x::1", attacker, i)).status
				mu.Lock()
				statuses[status]++
				mu.Unlock()
			}
		})
	}
	eventually(t, "the flood", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return statuses[401] > 0 && statuses[429] > 0
	})
	s.client().login(password, "X-Forwarded-For", "203.0.113.7").want(200)
	close(done)
	wait.Wait()
}

func TestAddresses(t *testing.T) {
	for address, want := range map[string]string{
		"203.0.113.7":          "203.0.113.7",
		"::ffff:203.0.113.7":   "203.0.113.7",
		"2001:db8:1:2:3:4:5:6": "2001:db8:1:2::/64",
		"2001:DB8:1:2::1":      "2001:db8:1:2::/64",
		"2001:db8:1:3::1":      "2001:db8:1:3::/64",
	} {
		if got := httpapi.NormalizeIP(address); got != want {
			t.Errorf("%s: got %s", address, got)
		}
	}
	for address, want := range map[string]string{"203.0.113.7": "203.0.0.0/16", "2001:db8:1:2::1": "2001:db8::/32"} {
		if got := httpapi.NetworkOf(httpapi.NormalizeIP(address)); got != want {
			t.Errorf("%s: got %s", address, got)
		}
	}
}

// What works without a session. Every other route of the API must refuse.
var open = map[string]bool{
	"GET /api/health": true, "GET /api/public/status": true, "GET /api/public/status/:slug": true,
	"GET /api/auth/state": true, "POST /api/auth/setup": true, "POST /api/auth/login": true,
	"GET /login/passkey/options": true, "POST /login/passkey": true,
	"GET /core/health": true, // 404 outside PK95 Core
}

func TestGuards(t *testing.T) {
	s := start(t, setting{idle: true, config: func(c *config.Config) {
		c.PublicURL = "https://uptime.example.com"
		c.UI = &config.UIURL{Origin: "https://ui.example.com", RPID: "ui.example.com"}
	}})
	admin := s.admin()
	for _, route := range s.HTTP.Routes() {
		method, path, _ := strings.Cut(route, " ")
		if open[route] || strings.HasPrefix(path, "/api/push/") || strings.HasPrefix(path, "/core/") {
			continue
		}
		if method == "ALL" {
			method = "POST"
		}
		path = strings.NewReplacer(":id", "abc", ":slug", "abc").Replace(path)
		s.client().call(method, path, nil).want(401)
		if method == "GET" {
			continue
		}
		admin.call(method, path, nil, auth.CSRFHeader, "").want(403).contains("neu laden")
		admin.call(method, path, nil, auth.CSRFHeader, strings.Repeat("x", 43)).want(403)
		admin.call(method, path, nil, "Origin", "https://evil.example").want(403).contains("fremder Herkunft")
		if method != "DELETE" || strings.HasPrefix(path, "/api/") {
			admin.call(method, path, nil, "Content-Type", "text/plain").want(415)
		}
	}
	s.client().call("GET", "/api/gibt-es-nicht", nil).want(401)
	admin.call("GET", "/api/gibt-es-nicht", nil).want(404)
	s.client().login(password, "Origin", "https://evil.example").want(403)

	// Every address the interface has is fine.
	for _, origin := range []string{"https://uptime.example.com", "https://ui.example.com", s.url} {
		s.client().login(password, "Origin", origin, "Content-Type", "application/json; charset=utf-8").want(200)
	}

	for _, path := range []string{"/", "/api/health", "/api/monitors"} {
		header := s.client().call("GET", path, nil).header
		if header.Get("X-Content-Type-Options") != "nosniff" || header.Get("X-Frame-Options") != "DENY" || !strings.Contains(header.Get("Content-Security-Policy"), "frame-ancestors 'none'") {
			t.Errorf("%s: got %v", path, header)
		}
	}
	admin.call("POST", "/api/monitors", monitor(httpConfig, "name", strings.Repeat("x", 256*1024))).want(413)
	admin.call("GET", "/api/monitors", nil).want(200)
}
