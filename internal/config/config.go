// Package config reads the environment variables.
package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"pk95uptime/internal/js"
	"pk95uptime/internal/weburl"
)

type Config struct {
	Port int
	// PublicPort is a second port that serves only the public status pages (PUBLIC_PORT). 0: off.
	// Everything else, admin, API, push and PK95 Core's endpoints, stays on Port only.
	PublicPort int
	Host       string
	DataDir    string
	// PublicURL has no trailing slash. Empty when PUBLIC_URL is not set.
	PublicURL string
	// UI is the HTTPS address of the own interface (PK95_UI_URL), for passkeys. Nil when unset or not
	// https; then every passkey path answers 404.
	UI            *UIURL
	SecureCookies bool
	TrustProxy    bool
	RetentionDays int
	// Core is set when PK95 Core runs this instance (PK95_CORE_MODE=1): PK95 Core, docs/app-protocol.md.
	Core *Core
	// Demo mode (PK95_DEMO=1): sample data in a temporary directory, fake checks, no notification
	// leaves the app. Always false under PK95 Core.
	Demo bool
	// UIURLIgnored is set when PK95_UI_URL has a value that is not https.
	UIURLIgnored bool
}

// UIURL gives the expected origin and the relying party id (the host) of passkeys.
type UIURL struct{ Origin, RPID string }

type Core struct {
	// URL is the base URL of PK95 Core inside the Docker network, without trailing slash.
	URL string
	// Token is the service token Core sends as "Authorization: Bearer …" and expects on events.
	Token string
}

func Load() (*Config, error) { return Parse(os.Getenv) }

func Parse(env func(string) string) (*Config, error) {
	publicURL, err := baseURL("PUBLIC_URL", env("PUBLIC_URL"), true)
	if err != nil {
		return nil, err
	}
	port, err := intInRange("PORT", env("PORT"), 3001, 0, 65535)
	if err != nil {
		return nil, err
	}
	publicPort, err := intInRange("PUBLIC_PORT", env("PUBLIC_PORT"), 0, 1, 65535)
	if err != nil {
		return nil, err
	}
	if publicPort != 0 && publicPort == port {
		return nil, errors.New("PUBLIC_PORT must differ from PORT")
	}
	dataDir, err := filepath.Abs(or(env("DATA_DIR"), "./data"))
	if err != nil {
		return nil, err
	}
	ui, err := uiURL(env("PK95_UI_URL"))
	if err != nil {
		return nil, err
	}
	retention, err := intInRange("RETENTION_DAYS", env("RETENTION_DAYS"), 30, 1, 3650)
	if err != nil {
		return nil, err
	}
	core, err := parseCore(env)
	if err != nil {
		return nil, err
	}
	demo := false
	switch strings.ToLower(js.Trim(env("PK95_DEMO"))) {
	case "1", "true", "yes", "on":
		demo = core == nil
	}
	return &Config{
		Port:          port,
		PublicPort:    publicPort,
		Host:          or(env("HOST"), "0.0.0.0"),
		DataDir:       dataDir,
		PublicURL:     publicURL,
		UI:            ui,
		SecureCookies: strings.HasPrefix(publicURL, "https://"),
		TrustProxy:    env("TRUST_PROXY") == "1",
		RetentionDays: retention,
		Core:          core,
		Demo:          demo,
		UIURLIgnored:  env("PK95_UI_URL") != "" && ui == nil,
	}, nil
}

func or(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func parseCore(env func(string) string) (*Core, error) {
	if env("PK95_CORE_MODE") != "1" {
		return nil, nil
	}
	token := env("PK95_CORE_TOKEN")
	if js.Len(token) < 32 {
		return nil, errors.New("PK95_CORE_TOKEN must be set (at least 32 characters) when PK95_CORE_MODE=1")
	}
	url, err := baseURL("PK95_CORE_URL", env("PK95_CORE_URL"), false)
	if err != nil {
		return nil, err
	}
	return &Core{URL: url, Token: token}, nil
}

func intInRange(name, raw string, fallback, min, max int) (int, error) {
	if raw == "" {
		return fallback, nil
	}
	value := js.Number(raw)
	if !js.IsInteger(value) || value < float64(min) || value > float64(max) {
		return 0, fmt.Errorf("%s must be an integer between %d and %d", name, min, max)
	}
	return int(value), nil
}

func baseURL(name, raw string, optional bool) (string, error) {
	if raw == "" && optional {
		return "", nil
	}
	u, err := weburl.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("%s is not a valid URL", name)
	}
	if !u.IsHTTP() {
		return "", fmt.Errorf("%s must start with http:// or https://", name)
	}
	return strings.TrimRight(u.Origin()+u.Pathname(), "/"), nil
}

func uiURL(raw string) (*UIURL, error) {
	if raw == "" {
		return nil, nil
	}
	u, err := weburl.Parse(raw)
	if err != nil {
		return nil, errors.New("PK95_UI_URL is not a valid URL")
	}
	if u.Protocol() != "https:" {
		return nil, nil
	}
	return &UIURL{Origin: u.Origin(), RPID: u.Hostname()}, nil
}
