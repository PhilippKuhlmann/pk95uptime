// Package checks runs one check of a monitor. A check never fails with an error: whatever goes wrong
// becomes a result with status "down" and a German message.
package checks

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"regexp"
	"syscall"
	"time"

	"pk95uptime/internal/format"
	"pk95uptime/internal/js"
	"pk95uptime/internal/loop"
	"pk95uptime/internal/model"
)

// Checker runs one check. Cancelling ctx stops it mid-flight.
type Checker func(ctx context.Context, config model.MonitorConfig, timeout time.Duration) model.CheckResult

// Run dispatches on the monitor type. Push monitors are passive and are never checked.
func Run(ctx context.Context, config model.MonitorConfig, timeout time.Duration) model.CheckResult {
	switch config.Type {
	case "http":
		return checkHTTP(ctx, config, timeout)
	case "tcp":
		return checkTCP(ctx, config, timeout)
	case "ping":
		return checkPing(ctx, config, timeout)
	case "dns":
		return checkDNS(ctx, config, timeout)
	case "certificate":
		return checkCertificate(ctx, config, timeout)
	}
	return failure("Push-Monitore werden nicht aktiv geprüft", nil, nil)
}

func failure(message string, latencyMs, certExpiresAt *int64) model.CheckResult {
	return model.CheckResult{Status: "down", LatencyMs: latencyMs, Message: format.Clean(message, 300), CertExpiresAt: certExpiresAt}
}

func up(message string, latencyMs, certExpiresAt *int64) model.CheckResult {
	return model.CheckResult{Status: "up", LatencyMs: latencyMs, Message: message, CertExpiresAt: certExpiresAt}
}

func elapsed(since time.Time) *int64 {
	return model.Ptr(js.Round(float64(time.Since(since)) / float64(time.Millisecond)))
}

// errTLS marks a handshake that failed for another reason than the network.
var errTLS = errors.New("TLS handshake failed")

// errBadResponse marks an answer that is not HTTP.
var errBadResponse = errors.New("malformed HTTP response")

// ErrorText is the German text for a network error, or "" if it is not a familiar one.
func ErrorText(err error) string {
	var dns *net.DNSError
	if errors.As(err, &dns) {
		if dns.IsNotFound {
			return "Host nicht gefunden"
		}
		return "Namensauflösung vorübergehend fehlgeschlagen"
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		switch errno {
		case syscall.ECONNREFUSED:
			return "Verbindung abgelehnt"
		case syscall.ECONNRESET:
			return "Verbindung vom Gegenüber zurückgesetzt"
		case syscall.EHOSTUNREACH, syscall.ENETUNREACH, syscall.ENETDOWN:
			return "Host nicht erreichbar"
		case syscall.ETIMEDOUT:
			return "Zeitüberschreitung beim Verbindungsaufbau"
		case syscall.EPIPE, syscall.ECONNABORTED:
			return "Verbindung unerwartet geschlossen"
		}
	}
	var invalid x509.CertificateInvalidError
	var host x509.HostnameError
	var unknown x509.UnknownAuthorityError
	var timeout net.Error
	switch {
	case errors.As(err, &invalid) && invalid.Reason == x509.Expired:
		return "Zertifikat ist abgelaufen"
	case errors.As(err, &host):
		return "Zertifikat passt nicht zum Host"
	case errors.As(err, &unknown):
		return "Zertifikat ist nicht vertrauenswürdig"
	case errors.Is(err, errBadResponse):
		return "Ungültige HTTP-Antwort"
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		// The other side closed before it answered.
		return "Verbindung vom Gegenüber zurückgesetzt"
	case errors.Is(err, errTLS), isTLSError(err):
		return "TLS-Verbindung fehlgeschlagen"
	case errors.As(err, &timeout) && timeout.Timeout():
		return "Zeitüberschreitung beim Verbindungsaufbau"
	}
	return ""
}

func isTLSError(err error) bool {
	var record tls.RecordHeaderError
	var alert tls.AlertError
	var verify *tls.CertificateVerificationError
	return errors.As(err, &record) || errors.As(err, &alert) || errors.As(err, &verify)
}

func describe(err error) string {
	if known := ErrorText(err); known != "" {
		return known
	}
	return "Verbindungsfehler: " + format.Clean(err.Error(), 150)
}

// withDeadline runs a check until it ends, the timeout passes or ctx is cancelled, whichever comes
// first. It does not wait for an abandoned check; that one sees its context end.
func withDeadline(ctx context.Context, timeout time.Duration, check func(context.Context) model.CheckResult) model.CheckResult {
	if ctx.Err() != nil {
		return failure("Prüfung abgebrochen", nil, nil)
	}
	inner, cancel := context.WithCancel(ctx)
	defer cancel()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	var result model.CheckResult
	done := make(chan error, 1)
	go func() { done <- loop.Protect(func() { result = check(inner) }) }()
	select {
	case crash := <-done:
		if crash != nil {
			panic(crash) // for the caller, who can handle it
		}
		return result
	case <-timer.C:
		return failure("Zeitüberschreitung nach "+format.Seconds(timeout.Milliseconds()), nil, nil)
	case <-ctx.Done():
		return failure("Prüfung abgebrochen", nil, nil)
	}
}

// dial connects and makes the connection end with ctx.
func dial(ctx context.Context, host, port string) (net.Conn, error) {
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, err
	}
	context.AfterFunc(ctx, func() { _ = conn.Close() })
	return conn, nil
}

// A leading underscore is normal in DNS (_dmarc.example.com). A leading "-" is what must stay out,
// because a command line could read it as an option.
var hostname = regexp.MustCompile(`^[A-Za-z0-9_](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9.])?$`)

// IsValidHost accepts a hostname or an IP. An IP literal starts with a hex digit or ":", so never
// with "-".
func IsValidHost(host string) bool { return js.IsIP(host) != 0 || hostname.MatchString(host) }
