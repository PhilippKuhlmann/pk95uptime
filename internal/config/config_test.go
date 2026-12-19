package config

import (
	"strings"
	"testing"
)

func parse(env map[string]string) (*Config, error) {
	return Parse(func(name string) string { return env[name] })
}

func TestDefaults(t *testing.T) {
	c, err := parse(nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.Port != 3001 || c.PublicPort != 0 || c.Host != "0.0.0.0" || c.RetentionDays != 30 || c.PublicURL != "" || c.UI != nil || c.SecureCookies || c.TrustProxy || c.Core != nil || c.Demo {
		t.Errorf("got %+v", c)
	}
}

func TestValues(t *testing.T) {
	c, err := parse(map[string]string{"PORT": "8080", "PUBLIC_PORT": "8081", "PUBLIC_URL": "https://uptime.example.com/", "PK95_UI_URL": "https://uptime.example.com/", "TRUST_PROXY": "1"})
	if err != nil {
		t.Fatal(err)
	}
	if c.Port != 8080 || c.PublicPort != 8081 || c.PublicURL != "https://uptime.example.com" || !c.SecureCookies || !c.TrustProxy || c.UI == nil || *c.UI != (UIURL{"https://uptime.example.com", "uptime.example.com"}) {
		t.Errorf("got %+v", c)
	}
	// An http address counts as none.
	if c, err := parse(map[string]string{"PK95_UI_URL": "http://uptime.example.com"}); err != nil || c.UI != nil || !c.UIURLIgnored {
		t.Errorf("got %+v, %v", c, err)
	}
}

func TestInvalid(t *testing.T) {
	token := strings.Repeat("x", 40)
	for part, env := range map[string]map[string]string{
		"PORT":            {"PORT": "abc"},
		"PUBLIC_PORT":     {"PUBLIC_PORT": "0"},
		"differ":          {"PUBLIC_PORT": "3001"},
		"PUBLIC_URL":      {"PUBLIC_URL": "kein url"},
		"PK95_UI_URL":     {"PK95_UI_URL": "kein url"},
		"PK95_CORE_TOKEN": {"PK95_CORE_MODE": "1", "PK95_CORE_URL": "http://pk95core:8080"},
		"PK95_CORE_URL":   {"PK95_CORE_MODE": "1", "PK95_CORE_TOKEN": token, "PK95_CORE_URL": "ftp://x"},
	} {
		if _, err := parse(env); err == nil || !strings.Contains(err.Error(), part) {
			t.Errorf("%v: got %v", env, err)
		}
	}
}

func TestCoreAndDemo(t *testing.T) {
	token := strings.Repeat("x", 40)
	c, err := parse(map[string]string{"PK95_DEMO": "1", "PK95_CORE_MODE": "1", "PK95_CORE_URL": "http://pk95core:8080/", "PK95_CORE_TOKEN": token})
	if err != nil || c.Core == nil || *c.Core != (Core{"http://pk95core:8080", token}) || c.Demo {
		t.Errorf("got %+v, %v", c, err)
	}
	for value, want := range map[string]bool{"1": true, "true": true, "yes": true, "on": true, "TRUE": true, " On ": true, "": false, "0": false, "false": false, "off": false, "demo": false} {
		if c, err := parse(map[string]string{"PK95_DEMO": value}); err != nil || c.Demo != want {
			t.Errorf("%q: got %+v, %v", value, c, err)
		}
	}
}
