package demo

import "pk95uptime/internal/model"

// Durations in seconds.
const (
	minute = 60
	hour   = 3600
	day    = 86_400

	// ongoing marks a period that has no end yet.
	ongoing = -1
)

// period is an outage, in seconds before now.
type period struct {
	from, to int64
	cause    string
}

// past is an incident that began ago seconds before now and lasted duration seconds.
type past struct {
	ago, duration int64
	cause         string
}

type sample struct {
	key, name, group string
	config           model.MonitorConfig
	// interval is 60 seconds when 0.
	interval int64
	// latency is the usual one in ms.
	latency int64
	// certIn is the time until the certificate expires, 0 without one.
	certIn  int64
	created int64
	down    []period
	// warnSince is how long the certificate warning has held, 0 without one.
	warnSince          int64
	up7d, up30d, up90d float64
	incidents          []past
}

func httpConfig(host, path, acceptedStatus string) model.MonitorConfig {
	return model.MonitorConfig{
		Type: "http", URL: "https://" + host + path, Method: "GET", AcceptedStatus: acceptedStatus,
		KeywordInverted: model.Ptr(false), FollowRedirects: true, CertWarnDays: 14,
	}
}

// samples are the monitors of Muster GmbH, 1:1 as in Core's demo (app/Demo/Apps/UptimeDemo.php):
// public apps behind PK95 Proxy, servers and network. The addresses are the sample network, an
// example range (RFC 5737) and a well-known public resolver that is only shown, never contacted.
var samples = []sample{
	{key: "nextcloud", name: "Nextcloud (nextcloud.muster.example)", group: "Apps", config: httpConfig("nextcloud.muster.example", "/", "200-399"),
		latency: 212, certIn: 89*day - 14*hour, created: 45 * day, up7d: 99.95, up30d: 99.91, up90d: 99.94, incidents: []past{{12*day + 3*hour, 7 * minute, "Statuscode 503, erwartet 200-399"}}},
	{key: "vault", name: "Vaultwarden (vault.muster.example)", group: "Apps", config: httpConfig("vault.muster.example", "/alive", "200-399"),
		latency: 38, certIn: 61 * day, created: 44 * day, up7d: 100, up30d: 100, up90d: 99.99},
	{key: "git", name: "Gitea (git.muster.example)", group: "Apps", config: httpConfig("git.muster.example", "/api/healthz", "200-399"),
		latency: 57, certIn: 47 * day, created: 38 * day, up7d: 100, up30d: 99.98, up90d: 99.98, incidents: []past{{23*day + 2*hour, 3 * minute, "Statuscode 502, erwartet 200-399"}}},
	{key: "wiki", name: "BookStack (wiki.muster.example)", group: "Apps", config: httpConfig("wiki.muster.example", "/status", "200-399"),
		latency: 94, certIn: 8*day + 5*hour, created: 31 * day, warnSince: 4*day + 2*hour, up7d: 100, up30d: 99.99, up90d: 99.99},
	{key: "paperless", name: "Paperless-ngx (paperless.muster.example)", group: "Apps", config: httpConfig("paperless.muster.example", "/", "200-399"),
		latency: 148, certIn: 88*day + 20*hour, created: 26 * hour, up7d: 99.72, up30d: 99.72, up90d: 99.72, down: []period{{6*hour + 4*minute, 6 * hour, "Statuscode 502, erwartet 200-399"}}},
	{key: "status", name: "Statusseiten (status.muster.example)", group: "Apps", config: httpConfig("status.muster.example", "/api/public/status", "200-299"),
		latency: 29, certIn: 72 * day, created: 52 * day, up7d: 100, up30d: 100, up90d: 99.99},
	{key: "dc01", name: "srv-dc01 (LDAP)", group: "Server", config: model.MonitorConfig{Type: "tcp", Host: "192.168.10.10", Port: 389},
		latency: 1, created: 58 * day, up7d: 100, up30d: 100, up90d: 99.98},
	{key: "file01", name: "srv-file01 (SMB)", group: "Server", config: model.MonitorConfig{Type: "tcp", Host: "192.168.10.12", Port: 445},
		latency: 1, created: 58 * day, up7d: 100, up30d: 99.99, up90d: 99.97},
	{key: "nas01", name: "nas01", group: "Server", config: model.MonitorConfig{Type: "ping", Host: "192.168.10.20"},
		latency: 1, created: 58 * day, up7d: 99.97, up30d: 99.96, up90d: 99.95, down: []period{{19*hour + 7*minute, 19*hour + 4*minute, "Keine Antwort von 192.168.10.20"}}},
	{key: "router", name: "Router (FRITZ!Box)", group: "Netzwerk", config: model.MonitorConfig{Type: "ping", Host: "192.168.10.1"},
		latency: 1, created: 58 * day, up7d: 100, up30d: 100, up90d: 99.99},
	{key: "dns", name: "Interner DNS (192.168.10.5)", group: "Netzwerk", config: model.MonitorConfig{Type: "dns", Host: "nextcloud.muster.example", RecordType: "A", Expected: "192.168.10.5", Resolver: "192.168.10.5"},
		latency: 3, created: 57 * day, up7d: 100, up30d: 100, up90d: 100},
	{key: "dyndns", name: "DynDNS home.muster.example", group: "Netzwerk", config: model.MonitorConfig{Type: "dns", Host: "home.muster.example", RecordType: "A", Expected: "198.51.100.24", Resolver: "1.1.1.1"},
		interval: 300, latency: 14, created: 50 * day, up7d: 100, up30d: 99.93, up90d: 99.96},
	{key: "drucker-eg", name: "drucker-eg", group: "Netzwerk", config: model.MonitorConfig{Type: "ping", Host: "192.168.10.40"},
		latency: 2, created: 56 * day, up7d: 99.21, up30d: 98.87, up90d: 99.12, down: []period{{12 * minute, ongoing, "Keine Antwort von 192.168.10.40"}},
		incidents: []past{
			{3*day + 5*hour, 41 * minute, "Keine Antwort von 192.168.10.40"},
			{9*day + 7*hour, 2*hour + 15*minute, "Keine Antwort von 192.168.10.40"},
		}},
}
