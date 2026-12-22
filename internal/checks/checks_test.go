package checks

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"pk95uptime/internal/format"
	"pk95uptime/internal/model"
)

func run(t *testing.T, config model.MonitorConfig, timeout time.Duration) model.CheckResult {
	t.Helper()
	return Run(context.Background(), config, timeout)
}

// expect checks the status and, unless empty, the whole message.
func expect(t *testing.T, config model.MonitorConfig, status, message string) model.CheckResult {
	t.Helper()
	got := run(t, config, 3*time.Second)
	if got.Status != status || message != "" && got.Message != message {
		t.Errorf("got %s %q, want %s %q", got.Status, got.Message, status, message)
	}
	return got
}

func httpTo(address string, changes ...func(*model.MonitorConfig)) model.MonitorConfig {
	config := model.MonitorConfig{Type: "http", URL: address, Method: "GET", AcceptedStatus: "200-299", FollowRedirects: true, CertWarnDays: 14}
	for _, change := range changes {
		change(&config)
	}
	return config
}

func tcpTo(host string, port int64) model.MonitorConfig {
	return model.MonitorConfig{Type: "tcp", Host: host, Port: port}
}

// closedPort was just free and has nothing listening.
func closedPort(t *testing.T) int64 {
	t.Helper()
	listener := listen(t, "127.0.0.1:0", nil)
	_ = listener.Close()
	return portOf(listener.Addr())
}

func portOf(address net.Addr) int64 { return int64(address.(*net.TCPAddr).Port) }

func listen(t *testing.T, address string, serve func(net.Conn)) net.Listener {
	t.Helper()
	listener, err := net.Listen("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			if serve != nil {
				go serve(conn)
			}
		}
	}()
	return listener
}

func TestHTTP(t *testing.T) {
	var last atomic.Pointer[http.Request]
	release := make(chan struct{})
	mux := http.NewServeMux()
	redirect := func(code int, to string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) { w.Header().Set("Location", to); w.WriteHeader(code) }
	}
	mux.HandleFunc("/ok", func(w http.ResponseWriter, r *http.Request) {
		last.Store(r)
		_, _ = io.WriteString(w, "Hallo Welt, alles gut")
	})
	mux.HandleFunc("/503", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(503) })
	mux.HandleFunc("/301", redirect(301, "/ok"))
	mux.HandleFunc("/redirect-503", redirect(302, "/503"))
	mux.HandleFunc("/no-location", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(302) })
	mux.HandleFunc("/bad-scheme", redirect(302, "ftp://localhost/file"))
	mux.HandleFunc("/loop", redirect(302, "/loop"))
	mux.HandleFunc("/hop/{left}", func(w http.ResponseWriter, r *http.Request) {
		to := "/ok"
		if left, _ := strconv.Atoi(r.PathValue("left")); left > 1 {
			to = fmt.Sprintf("/hop/%d", left-1)
		}
		redirect(302, to)(w, r)
	})
	mux.HandleFunc("/big", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(strings.Repeat("x", 2*1024*1024+1024))) // past the limit of 2 MB
		_, _ = io.WriteString(w, "NADEL")
	})
	mux.HandleFunc("/slow", func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	defer close(release)

	keyword := func(text string, inverted bool) func(*model.MonitorConfig) {
		return func(c *model.MonitorConfig) { c.Keyword, c.KeywordInverted = text, &inverted }
	}
	accepted := func(spec string) func(*model.MonitorConfig) {
		return func(c *model.MonitorConfig) { c.AcceptedStatus = spec }
	}
	stay := func(c *model.MonitorConfig) { c.FollowRedirects = false }

	got := expect(t, httpTo(server.URL+"/ok"), "up", "Statuscode 200")
	if got.LatencyMs == nil || got.CertExpiresAt != nil {
		t.Errorf("got %+v", got)
	}
	if !last.Load().Close {
		t.Error("a check keeps no connection open")
	}
	if got := expect(t, httpTo(server.URL+"/503"), "down", "Statuscode 503, erwartet 200-299"); got.LatencyMs == nil {
		t.Error("an answer has a latency, whatever it says")
	}
	expect(t, httpTo(server.URL+"/503", accepted("200-299,503")), "up", "")
	expect(t, httpTo(server.URL+"/ok", keyword("Welt", false)), "up", "")
	expect(t, httpTo(server.URL+"/ok", keyword("Mond", false)), "down", "Stichwort „Mond“ nicht gefunden")
	expect(t, httpTo(server.URL+"/ok", keyword("Welt", true)), "down", "Stichwort „Welt“ gefunden")
	expect(t, httpTo(server.URL+"/ok", keyword("Mond", true)), "up", "")
	expect(t, httpTo(server.URL+"/ok", keyword("Mond", false), func(c *model.MonitorConfig) { c.Method = "HEAD" }), "up", "")
	if last.Load().Method != "HEAD" {
		t.Error("not sent as HEAD")
	}
	expect(t, httpTo(server.URL+"/big", keyword("NADEL", false)), "down", "Stichwort „NADEL“ nicht gefunden")
	expect(t, httpTo(server.URL+"/301"), "up", "Statuscode 200")
	expect(t, httpTo(server.URL+"/redirect-503"), "down", "Statuscode 503, erwartet 200-299")
	expect(t, httpTo(server.URL+"/301", stay), "down", "Statuscode 301, erwartet 200-299")
	expect(t, httpTo(server.URL+"/301", stay, accepted("301")), "up", "")
	expect(t, httpTo(server.URL+"/hop/5"), "up", "")
	for path, part := range map[string]string{"/hop/6": "Zu viele Weiterleitungen", "/loop": "Zu viele Weiterleitungen", "/no-location": "ohne Weiterleitungsziel", "/bad-scheme": "nicht unterstütztes Protokoll"} {
		if got := expect(t, httpTo(server.URL+path), "down", ""); !strings.Contains(got.Message, part) {
			t.Errorf("%s: %q", path, got.Message)
		}
	}
	expect(t, httpTo(fmt.Sprintf("http://127.0.0.1:%d/", closedPort(t))), "down", "Verbindung abgelehnt")
	expect(t, httpTo("kein url"), "down", "")
	if got := run(t, httpTo(server.URL+"/slow"), 100*time.Millisecond); got.Status != "down" || got.Message != "Zeitüberschreitung nach 0.1 s" {
		t.Errorf("got %+v", got)
	}

	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(20*time.Millisecond, cancel)
	started := time.Now()
	if got := Run(ctx, httpTo(server.URL+"/slow"), 10*time.Second); got.Status != "down" || time.Since(started) > 2*time.Second {
		t.Errorf("got %+v after %v", got, time.Since(started))
	}
}

func TestAcceptedStatus(t *testing.T) {
	accepts := ParseAcceptedStatus("200-204, 301")
	for code, want := range map[int]bool{199: false, 200: true, 204: true, 205: false, 301: true} {
		if accepts(code) != want {
			t.Errorf("%d: want %v", code, want)
		}
	}
	for _, spec := range []string{"abc", "299-200", "", "99", "200-"} {
		if ParseAcceptedStatus(spec) != nil {
			t.Errorf("%q is not valid", spec)
		}
	}
}

type authority struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
}

func newKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func newAuthority(t *testing.T, name string) authority {
	t.Helper()
	key := newKey(t)
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: name}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().AddDate(10, 0, 0),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	raw, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(raw)
	if err != nil {
		t.Fatal(err)
	}
	return authority{cert, key}
}

// serveTLS answers over HTTPS with a certificate of this authority, or a self-signed one without it.
func serveTLS(t *testing.T, ca *authority, from, until time.Time, names ...string) int64 {
	t.Helper()
	key := newKey(t)
	template := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "test"}, NotBefore: from, NotAfter: until, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	for _, name := range names {
		if ip := net.ParseIP(name); ip != nil {
			template.IPAddresses = append(template.IPAddresses, ip)
		} else {
			template.DNSNames = append(template.DNSNames, name)
		}
	}
	parent, signer := template, key
	if ca != nil {
		parent, signer = ca.cert, ca.key
	}
	raw, err := x509.CreateCertificate(rand.Reader, template, parent, &key.PublicKey, signer)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "sicher") }))
	server.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{raw}, PrivateKey: key}}}
	server.StartTLS()
	t.Cleanup(server.Close)
	return portOf(server.Listener.Addr())
}

func TestCertificates(t *testing.T) {
	ca, other := newAuthority(t, "Test"), newAuthority(t, "Fremd")
	testRoots = x509.NewCertPool()
	testRoots.AddCert(ca.cert)
	defer func() { testRoots = nil }()

	now := time.Now()
	in := func(days int) time.Time { return now.AddDate(0, 0, days) }
	valid := serveTLS(t, &ca, in(-1), in(90), "localhost")
	expiring := serveTLS(t, &ca, in(-1), in(5), "localhost")
	expired := serveTLS(t, &ca, time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC), time.Date(2001, 1, 1, 0, 0, 0, 0, time.UTC), "localhost")
	wrongHost := serveTLS(t, &ca, in(-1), in(90), "example.org")
	selfSigned := serveTLS(t, nil, in(-1), in(90), "localhost")
	unknown := serveTLS(t, &other, in(-1), in(90), "localhost")

	certificate := func(port, warnDays int64) model.MonitorConfig {
		return model.MonitorConfig{Type: "certificate", Host: "localhost", Port: port, WarnDays: warnDays}
	}
	web := func(port, warnDays int64, ignore bool) model.MonitorConfig {
		return httpTo(fmt.Sprintf("https://localhost:%d/", port), func(c *model.MonitorConfig) { c.CertWarnDays, c.IgnoreTLSErrors = warnDays, ignore })
	}
	const untrusted = "Zertifikat ist nicht vertrauenswürdig"

	if got := expect(t, certificate(valid, 14), "up", ""); !strings.Contains(got.Message, "Zertifikat gültig, noch 89 Tage") || got.CertExpiresAt == nil || *got.CertExpiresAt < in(80).UnixMilli() {
		t.Errorf("got %+v", got)
	}
	expect(t, certificate(expiring, 14), "warn", "Zertifikat läuft in 4 Tagen ab")
	expect(t, certificate(expiring, 0), "up", "")
	expect(t, certificate(expiring, 3), "up", "")
	if got := expect(t, certificate(expired, 14), "down", "Zertifikat ist abgelaufen"); got.CertExpiresAt == nil || *got.CertExpiresAt != time.Date(2001, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli() {
		t.Errorf("got %+v", got)
	}
	expect(t, certificate(wrongHost, 14), "down", "Zertifikat ist nicht für localhost ausgestellt")
	if got := expect(t, certificate(selfSigned, 14), "down", untrusted); got.CertExpiresAt == nil {
		t.Error("the date is known all the same")
	}
	expect(t, certificate(unknown, 14), "down", untrusted)
	expect(t, certificate(closedPort(t), 14), "down", "Verbindung abgelehnt")
	silent := listen(t, "127.0.0.1:0", nil)
	if got := run(t, certificate(portOf(silent.Addr()), 14), 100*time.Millisecond); got.Status != "down" || !strings.Contains(got.Message, "Zeitüberschreitung") {
		t.Errorf("got %+v", got)
	}

	if got := expect(t, web(valid, 14, false), "up", "Statuscode 200"); got.CertExpiresAt == nil {
		t.Error("no expiry date")
	}
	if got := expect(t, web(expiring, 14, false), "warn", ""); !strings.Contains(got.Message, "Statuscode 200, Zertifikat läuft in 4 Tagen ab") {
		t.Errorf("got %q", got.Message)
	}
	expect(t, web(expiring, 0, false), "up", "")
	for port, message := range map[int64]string{selfSigned: untrusted, expired: "Zertifikat ist abgelaufen", wrongHost: "Zertifikat ist nicht für localhost ausgestellt"} {
		if got := expect(t, web(port, 14, false), "down", message); got.CertExpiresAt == nil {
			t.Errorf("%s: no expiry date", message)
		}
	}
	if got := expect(t, web(selfSigned, 0, true), "up", ""); got.CertExpiresAt == nil {
		t.Error("ignored errors still leave the date")
	}
	if got := expect(t, web(expired, 14, true), "warn", ""); !strings.Contains(got.Message, "abgelaufen") {
		t.Errorf("got %q", got.Message)
	}
}

func TestTCP(t *testing.T) {
	open := listen(t, "127.0.0.1:0", func(conn net.Conn) { _ = conn.Close() })
	if got := expect(t, tcpTo("127.0.0.1", portOf(open.Addr())), "up", ""); got.LatencyMs == nil {
		t.Error("no latency")
	}
	if got := expect(t, tcpTo("127.0.0.1", closedPort(t)), "down", "Verbindung abgelehnt"); got.LatencyMs != nil {
		t.Error("a latency without a connection")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if got := Run(ctx, tcpTo("127.0.0.1", 1), 2*time.Second); got.Status != "down" {
		t.Errorf("got %+v", got)
	}
}

// nameServer answers A queries. A name missing in the zone does not exist.
func nameServer(t *testing.T, zone map[string]dnsmessage.Message) string {
	t.Helper()
	conn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	go func() {
		buffer := make([]byte, 4096)
		lost := map[string]bool{}
		for {
			n, from, err := conn.ReadFrom(buffer)
			if err != nil {
				return
			}
			var query dnsmessage.Message
			if query.Unpack(buffer[:n]) != nil || len(query.Questions) != 1 {
				continue
			}
			name := query.Questions[0].Name
			answer, known := zone[name.String()]
			if !known {
				answer.RCode = dnsmessage.RCodeNameError
			}
			if answer.Truncated {
				continue // stands for a server that says nothing
			}
			if strings.HasPrefix(name.String(), "lossy") && !lost[name.String()] {
				lost[name.String()] = true
				continue // the first query of these is lost on the way
			}
			answer.ID, answer.Response, answer.Questions = query.ID, true, query.Questions
			for i := range answer.Answers {
				answer.Answers[i].Header = dnsmessage.ResourceHeader{Name: name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60}
			}
			if packet, err := answer.Pack(); err == nil {
				_, _ = conn.WriteTo(packet, from)
			}
		}
	}()
	return conn.LocalAddr().String()
}

func TestDNS(t *testing.T) {
	resolver := nameServer(t, map[string]dnsmessage.Message{
		"ok.test.":     {Answers: []dnsmessage.Resource{{Body: &dnsmessage.AResource{A: [4]byte{192, 0, 2, 7}}}, {Body: &dnsmessage.AResource{A: [4]byte{192, 0, 2, 8}}}}},
		"fail.test.":   {Header: dnsmessage.Header{RCode: dnsmessage.RCodeServerFailure}},
		"silent.test.": {Header: dnsmessage.Header{Truncated: true}},
		"empty.test.":  {},
		"lossy.test.":  {Answers: []dnsmessage.Resource{{Body: &dnsmessage.AResource{A: [4]byte{192, 0, 2, 7}}}}},
	})
	query := func(host, expected string) model.MonitorConfig {
		return model.MonitorConfig{Type: "dns", Host: host, RecordType: "A", Resolver: resolver, Expected: expected}
	}
	expect(t, query("ok.test", ""), "up", "A-Eintrag: 192.0.2.7, 192.0.2.8")
	expect(t, query("ok.test", "192.0.2.8"), "up", "")
	if got := expect(t, query("ok.test", "192.0.2.9"), "down", ""); !strings.Contains(got.Message, "Erwartet „192.0.2.9“, erhalten „192.0.2.7, 192.0.2.8“") {
		t.Errorf("got %q", got.Message)
	}
	expect(t, query("nx.test", ""), "down", "Domain nx.test nicht gefunden")
	if got := expect(t, query("fail.test", ""), "down", ""); !strings.Contains(got.Message, "SERVFAIL") {
		t.Errorf("got %q", got.Message)
	}
	expect(t, query("empty.test", ""), "down", "Kein A-Eintrag für empty.test")
	if got := run(t, query("silent.test", ""), 150*time.Millisecond); got.Status != "down" || !strings.Contains(got.Message, "Zeitüberschreitung") {
		t.Errorf("got %+v", got)
	}
	broken := query("ok.test", "")
	broken.Resolver = "nicht-gueltig"
	expect(t, broken, "down", "")
	// A lost packet is asked again in time.
	expect(t, query("lossy.test", ""), "up", "A-Eintrag: 192.0.2.7")
}

func TestDNSServerThatSaysNothing(t *testing.T) {
	silent, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	working := nameServer(t, map[string]dnsmessage.Message{"ok.test.": {Answers: []dnsmessage.Resource{{Body: &dnsmessage.AResource{A: [4]byte{192, 0, 2, 7}}}}}})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	start := time.Now()
	records, err := lookup(ctx, []string{silent.LocalAddr().String(), working}, "ok.test", "A")
	if err != nil || len(records) != 1 || time.Since(start) > 4*time.Second {
		t.Errorf("got %v, %v after %v", records, err, time.Since(start))
	}
	// With only silent servers it is still a timeout, within the time given.
	ctx, cancel = context.WithTimeout(context.Background(), 600*time.Millisecond)
	defer cancel()
	if _, err := lookup(ctx, []string{silent.LocalAddr().String()}, "ok.test", "A"); !errors.Is(err, errTimeout) {
		t.Errorf("got %v", err)
	}
}

func TestPing(t *testing.T) {
	for _, c := range []struct {
		host string
		ms   int64
		goos string
		want []string
	}{
		{"h", 10_000, "darwin", []string{"-n", "-c", "1", "-W", "10000", "h"}},
		{"h", 10_000, "linux", []string{"-n", "-c", "1", "-W", "10", "h"}},
		{"h", 1500, "linux", []string{"-n", "-c", "1", "-W", "2", "h"}},
		{"::1", 10_000, "linux", []string{"-n", "-c", "1", "-W", "10", "::1"}},
		{"::1", 10_000, "darwin", []string{"-n", "-c", "1", "::1"}},
	} {
		if got := pingArgs(c.host, c.ms, c.goos); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s on %s: %v", c.host, c.goos, got)
		}
	}
	if pingCommand("::1", "linux") != "ping" || pingCommand("::1", "darwin") != "ping6" || pingCommand("example.com", "darwin") != "ping" || pingCommand("127.0.0.1", "darwin") != "ping" {
		t.Error("wrong program")
	}
	if got := pingLatency("64 bytes from 127.0.0.1: icmp_seq=0 ttl=64 time=12.6 ms"); got == nil || *got != 13 {
		t.Errorf("got %v", got)
	}
	if got := pingLatency("time<1 ms"); got == nil || *got != 1 {
		t.Errorf("got %v", got)
	}
	if pingLatency("keine Zeit") != nil {
		t.Error("no time in there")
	}
	if got := expect(t, model.MonitorConfig{Type: "ping", Host: "127.0.0.1"}, "up", ""); got.LatencyMs == nil {
		t.Errorf("got %+v", got)
	}
}

func TestHosts(t *testing.T) {
	// Nothing that ping could read as an option ever gets there.
	for _, host := range []string{"-f", "--help", "-c 1000", "a;rm -rf", "a b", "$(id)", "", "-oProxyCommand=id", "-::1", "_a b", "::g", ":::", "a:b", "1.2.3.4:80", "[::1]"} {
		if IsValidHost(host) {
			t.Errorf("%q is not valid", host)
		}
		expect(t, model.MonitorConfig{Type: "ping", Host: host}, "down", "Ungültiger Hostname")
	}
	for _, host := range []string{"example.com", "a", "127.0.0.1", "2001:db8::1", "my-host.local", "_dmarc.example.com", "_acme-challenge.example.com", "selector._domainkey.example.com", "::1", "::", "::ffff:192.0.2.1"} {
		if !IsValidHost(host) {
			t.Errorf("%q is valid", host)
		}
	}
}

func TestIPv6(t *testing.T) {
	listener, err := net.Listen("tcp", "[::1]:0")
	if err != nil {
		t.Skip("no IPv6 here")
	}
	_ = listener.Close()
	expect(t, model.MonitorConfig{Type: "ping", Host: "::1"}, "up", "")
	open := listen(t, "[::1]:0", func(conn net.Conn) { _ = conn.Close() })
	expect(t, tcpTo("::1", portOf(open.Addr())), "up", "")
	server := httptest.NewUnstartedServer(http.NotFoundHandler())
	_ = server.Listener.Close()
	if server.Listener, err = net.Listen("tcp", "[::1]:0"); err != nil {
		t.Fatal(err)
	}
	server.StartTLS()
	defer server.Close()
	address, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, _ := strconv.ParseInt(address.Port(), 10, 64)
	// Go's test certificate is issued for ::1, so this gets past the host and stops at the trust.
	if got := expect(t, model.MonitorConfig{Type: "certificate", Host: "::1", Port: port, WarnDays: 14}, "down", "Zertifikat ist nicht vertrauenswürdig"); got.CertExpiresAt == nil {
		t.Error("no expiry date")
	}
}

func TestPushIsNeverChecked(t *testing.T) {
	expect(t, model.MonitorConfig{Type: "push", GraceSeconds: 10}, "down", "")
}

func TestWarning(t *testing.T) {
	now := time.Now().UnixMilli()
	at := now + 3*format.DayMs
	if !ShouldWarn(&at, 3, now) || ShouldWarn(&at, 2, now) || ShouldWarn(&at, 0, now) || ShouldWarn(nil, 14, now) {
		t.Error("wrong warning")
	}
}
