package main

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestVersion(t *testing.T) {
	var manifest struct{ Version string }
	if err := json.Unmarshal(packageJSON, &manifest); err != nil || manifest.Version == "" {
		t.Fatalf("got %q, %v", manifest.Version, err)
	}
	for _, c := range []struct{ env, build, want string }{
		{"1.2.3", "4.5.6", "1.2.3"},
		{" v1.2.3 ", "", "1.2.3"},
		{"", "v4.5.6", "4.5.6"},
		{"", "", manifest.Version},
	} {
		t.Setenv("APP_VERSION", c.env)
		version = c.build
		if got, err := appVersion(); err != nil || got != c.want {
			t.Errorf("%+v: got %q, %v", c, got, err)
		}
	}
	version = ""
}

func TestHealthcheck(t *testing.T) {
	status := http.StatusOK
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/health" {
			t.Errorf("asked %s", r.URL.Path)
		}
		w.WriteHeader(status)
	}))
	_, port, err := net.SplitHostPort(server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PORT", port)
	if healthcheck() != 0 {
		t.Error("healthy, but failed")
	}
	status = http.StatusServiceUnavailable
	if healthcheck() == 0 {
		t.Error("unhealthy, but passed")
	}
	server.Close()
	if healthcheck() == 0 {
		t.Error("nobody there, but passed")
	}
}
