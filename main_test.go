package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"regexp"
	"testing"
)

func TestVersion(t *testing.T) {
	if !regexp.MustCompile(`^\d+\.\d+\.\d+$`).MatchString(release) {
		t.Fatalf("release %q", release)
	}
	for _, c := range []struct{ env, build, want string }{
		{"1.2.3", "4.5.6", "1.2.3"},
		{" v1.2.3 ", "", "1.2.3"},
		{"", "v4.5.6", "4.5.6"},
		{"", "", release},
	} {
		t.Setenv("APP_VERSION", c.env)
		version = c.build
		if got := appVersion(); got != c.want {
			t.Errorf("%+v: got %q", c, got)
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
