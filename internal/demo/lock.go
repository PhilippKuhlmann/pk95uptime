package demo

import (
	"regexp"
	"strings"
)

// Locked is what every refused request gets.
const Locked = "In der Demo nicht möglich."

// The demo is read-only (ui-kit README → "Demo mode"): visitors of the public demo share one login,
// and the public status pages need none, so nobody may store, change or delete anything.
//
// Deny by default: package httpapi refuses every request that is not listed here, before any route
// runs. A route added later is locked without further work. Each entry says why it changes nothing.
var allowedWrites = []struct {
	method string
	path   *regexp.Regexp
	why    string
}{
	{"POST", regexp.MustCompile(`^/api/auth/login$`), "Starts the visitor's own session. The login limit applies as always."},
	{"POST", regexp.MustCompile(`^/api/auth/logout$`), "Ends the visitor's own session, no other one."},
	{"POST", regexp.MustCompile(`^/api/monitors/test$`), "Runs the invented checker once and returns the result. Nothing is stored."},
	{"POST", regexp.MustCompile(`^/api/monitors/[^/]+/check-now$`), "In the demo it returns an invented result and records no heartbeat."},
}

// Refuses is true when the demo does not answer this request. path is the one the router sees.
func Refuses(method, path string) bool {
	// Cronjobs call push URLs with GET too.
	if strings.HasPrefix(path, "/api/push/") {
		return true
	}
	if method == "GET" || method == "HEAD" || method == "OPTIONS" {
		return false
	}
	for _, allowed := range allowedWrites {
		if allowed.method == method && allowed.path.MatchString(path) {
			return false
		}
	}
	return true
}
