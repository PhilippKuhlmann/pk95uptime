package validate

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"pk95uptime/internal/model"
)

type fieldMap = map[string]any

func decode(t *testing.T, value any) any {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	body, err := Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func monitor(t *testing.T, change fieldMap) (model.MonitorInput, Fields) {
	t.Helper()
	body := fieldMap{"name": "Test", "intervalSeconds": 60, "timeoutSeconds": 5, "retries": 0, "retryIntervalSeconds": 5, "channelIds": []string{}, "config": fieldMap{"type": "tcp", "host": "example.com", "port": 22}}
	for key, value := range change {
		body[key] = value
	}
	fields := Fields{}
	return Monitor(decode(t, body), fields), fields
}

func TestMonitor(t *testing.T) {
	_, fields := monitor(t, fieldMap{
		"name": " ", "intervalSeconds": 5, "timeoutSeconds": 100, "retries": 11, "retryIntervalSeconds": 1.5,
		"config": fieldMap{"type": "http", "url": "ftp://x", "method": "PUT", "acceptedStatus": "abc", "followRedirects": true, "ignoreTlsErrors": false, "certWarnDays": 14},
	})
	for field, part := range map[string]string{
		"name": "Bitte einen Namen angeben", "intervalSeconds": "zwischen 20 und 86400", "timeoutSeconds": "zwischen 1 und 60", "retries": "zwischen 0 und 10",
		"retryIntervalSeconds": "", "config.url": "http- oder https-URL", "config.method": "", "config.acceptedStatus": "200-299,301",
	} {
		if text, found := fields[field]; !found || !strings.Contains(text, part) {
			t.Errorf("%s: got %q", field, text)
		}
	}
	if _, fields := monitor(t, fieldMap{"config": fieldMap{"type": "quantum"}}); len(fields) != 1 {
		t.Errorf("got %v", fields)
	}
	if input, fields := monitor(t, fieldMap{"id": "eigene", "config": fieldMap{"type": "dns", "host": "example.org", "recordType": "MX", "expected": "", "resolver": "", "evil": 1}}); len(fields) != 0 || !reflect.DeepEqual(input.Config, model.MonitorConfig{Type: "dns", Host: "example.org", RecordType: "MX"}) {
		t.Errorf("got %+v, %v", input.Config, fields)
	}
	for host, want := range map[string]bool{
		"_dmarc.example.com": true, "::1": true, "192.0.2.1": true, "a.example": true,
		// What ping could read as an option, or a shell as a command.
		"-f": false, "--flood": false, "-_dmarc.example.com": false, "a b": false, "a;b": false, "$(id)": false, "": false,
	} {
		_, fields := monitor(t, fieldMap{"config": fieldMap{"type": "ping", "host": host}})
		if (fields["config.host"] == "") != want {
			t.Errorf("%q: got %v", host, fields)
		}
	}
}

func TestGroup(t *testing.T) {
	for _, good := range []string{"", "🏠 HomeLab", "👩\u200D💻 Dev", "❤\uFE0F Webseiten", "1\uFE0F\u20E3 Erste", "Müller & Söhne · 2. OG", strings.Repeat("y", 60)} {
		if input, fields := monitor(t, fieldMap{"group": "\t " + good + " \n"}); len(fields) != 0 || input.Group == nil || *input.Group != good {
			t.Errorf("%q: got %v, %v", good, input.Group, fields)
		}
	}
	for _, bad := range []any{
		strings.Repeat("x", 61), "Home\nLab", "Home\x00Lab", "Home\u0085Lab",
		// Nothing to see, or text that reads as something else.
		"Home\u200BLab", "\u202EetaZ", "\u2066Zeta\u2069", "Home\u00ADLab", "\u200D", "Home\u200DLab", "Zeta\uFE0F", "\u3164", "\u2800 \u2800", "\u0301",
		5, nil,
	} {
		if _, fields := monitor(t, fieldMap{"group": bad}); fields["group"] == "" {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestStatusPage(t *testing.T) {
	page := func(slug, publicName string) Fields {
		fields := Fields{}
		StatusPage(decode(t, fieldMap{"slug": slug, "enabled": true, "title": "T", "description": "", "range": "90d", "monitors": []fieldMap{{"monitorId": "m", "publicName": publicName, "group": ""}}}), fields)
		return fields
	}
	if fields := page("status", " "); len(fields) != 1 || fields["monitors.0.publicName"] != "Bitte einen Anzeigenamen angeben" {
		t.Errorf("got %v", fields)
	}
	for slug, want := range map[string]bool{"home-lab": true, "a1": true, "-a": false, "a--b": false, "a_b": false, "ä": false, "": false, strings.Repeat("a", 61): false} {
		if got := page(slug, "Website")["slug"] == ""; got != want {
			t.Errorf("%q: got %v", slug, got)
		}
	}
}

func TestAccounts(t *testing.T) {
	fields := Fields{}
	Setup(decode(t, fieldMap{"setupToken": "x", "username": "", "password": "kurz"}), fields)
	if fields["username"] == "" || fields["password"] == "" || len(fields) != 2 {
		t.Errorf("got %v", fields)
	}
	fields = Fields{}
	if input := Login(decode(t, fieldMap{"username": " admin ", "password": " mit Rand "}), fields); len(fields) != 0 || input.Username != "admin" || input.Password != " mit Rand " || input.Remember {
		t.Errorf("got %+v, %v", input, fields)
	}
	for _, body := range []any{nil, "text", []any{}, 1} {
		fields := Fields{}
		Login(decode(t, body), fields)
		if len(fields) == 0 {
			t.Errorf("accepted %v", body)
		}
	}
}
