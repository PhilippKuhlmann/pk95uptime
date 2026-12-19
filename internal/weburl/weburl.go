// Package weburl parses URLs by the WHATWG rules, the ones browsers use. Stored URLs, origins and
// redirects were judged by these rules from the start, and net/url differs in many details.
package weburl

import (
	"net/url"
	"strings"

	whatwg "github.com/nlnwa/whatwg-url/url"
)

type URL struct{ u *whatwg.Url }

var parser = whatwg.NewParser()

func Parse(raw string) (*URL, error) {
	u, err := parser.Parse(raw)
	if err != nil {
		return nil, err
	}
	return &URL{u}, nil
}

// ParseRef resolves ref against base.
func ParseRef(base *URL, ref string) (*URL, error) {
	u, err := base.u.Parse(ref)
	if err != nil {
		return nil, err
	}
	return &URL{u}, nil
}

// Protocol includes the colon: "https:".
func (u *URL) Protocol() string { return u.u.Protocol() }
func (u *URL) Hostname() string { return u.u.Hostname() }
func (u *URL) Port() string     { return u.u.Port() }
func (u *URL) Pathname() string { return u.u.Pathname() }
func (u *URL) Search() string   { return u.u.Search() }
func (u *URL) Username() string { return u.u.Username() }
func (u *URL) Password() string { return u.u.Password() }
func (u *URL) Href() string     { return u.u.Href(false) }

// Host is the host name with the port, unless it is the default one.
func (u *URL) Host() string { return u.u.Host() }

// IsHTTP reports http and https.
func (u *URL) IsHTTP() bool { return u.Protocol() == "http:" || u.Protocol() == "https:" }

// Origin is "null" for schemes without one.
func (u *URL) Origin() string {
	switch u.Protocol() {
	case "http:", "https:", "ftp:", "ws:", "wss:":
		return u.Protocol() + "//" + u.Host()
	}
	return "null"
}

// WithoutCredentials is the address without user name and password.
func (u *URL) WithoutCredentials() string {
	c := u.u.Clone()
	c.SetUsername("")
	c.SetPassword("")
	return c.Href(false)
}

// Credentials returns the decoded user name and password.
func (u *URL) Credentials() (user, password string, ok bool) {
	if u.Username() == "" && u.Password() == "" {
		return "", "", false
	}
	return unescape(u.Username()), unescape(u.Password()), true
}

func unescape(s string) string {
	if v, err := url.PathUnescape(s); err == nil {
		return v
	}
	return s
}

// BareHost is the host name without the brackets of an IPv6 address.
func (u *URL) BareHost() string {
	return strings.TrimSuffix(strings.TrimPrefix(u.Hostname(), "["), "]")
}
