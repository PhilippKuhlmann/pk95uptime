package checks

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"pk95uptime/internal/format"
	"pk95uptime/internal/js"
	"pk95uptime/internal/log"
	"pk95uptime/internal/model"
)

// testRoots replaces the trusted certificate authorities in tests.
var testRoots *x509.CertPool

// extraRoots adds the file named by NODE_EXTRA_CA_CERTS. Installations from before version 1.9 may
// use it to trust an internal certificate authority.
var extraRoots = sync.OnceValue(func() *x509.CertPool {
	file := os.Getenv("NODE_EXTRA_CA_CERTS")
	if file == "" {
		return nil
	}
	pem, err := os.ReadFile(file)
	if err != nil {
		log.Error("NODE_EXTRA_CA_CERTS nicht lesbar", err)
		return nil
	}
	pool, err := x509.SystemCertPool()
	if err != nil {
		pool = x509.NewCertPool()
	}
	pool.AppendCertsFromPEM(pem)
	return pool
})

// Roots are the trusted certificate authorities, nil for those of the system.
func Roots() *x509.CertPool {
	if testRoots != nil {
		return testRoots
	}
	return extraRoots()
}

// cipherSuites keeps the AES suites without forward secrecy, which Go leaves out by default: older
// devices in a home network know nothing else, and a monitor should reach them.
var cipherSuites = sync.OnceValue(func() []uint16 {
	var ids []uint16
	for _, suite := range tls.CipherSuites() {
		ids = append(ids, suite.ID)
	}
	for _, suite := range tls.InsecureCipherSuites() {
		if strings.Contains(suite.Name, "_AES_") {
			ids = append(ids, suite.ID)
		}
	}
	return ids
})

// handshake never rejects a certificate: that would make it unreadable, and the expiry date is
// reported either way. inspect judges it.
func handshake(ctx context.Context, conn net.Conn, host string, protocols ...string) (*tls.Conn, error) {
	config := &tls.Config{
		InsecureSkipVerify: true, //nolint:gosec // verified by inspect
		MinVersion:         tls.VersionTLS12,
		CipherSuites:       cipherSuites(),
		NextProtos:         protocols,
	}
	// SNI must not carry an IP address.
	if js.IsIP(host) == 0 {
		config.ServerName = host
	}
	secure := tls.Client(conn, config)
	if err := secure.HandshakeContext(ctx); err != nil {
		if ErrorText(err) != "" || errors.Is(err, io.EOF) {
			return nil, err
		}
		return nil, fmt.Errorf("%w: %w", errTLS, err)
	}
	return secure, nil
}

// inspect judges the certificate of an established connection. problem is the German reason why it
// is not acceptable, or "". The order matters: "abgelaufen" or "falscher Host" tell the operator more
// than "nicht vertrauenswürdig".
func inspect(conn *tls.Conn, host string, now time.Time) (expiresAt *int64, problem string) {
	chain := conn.ConnectionState().PeerCertificates
	if len(chain) == 0 {
		return nil, "Server hat kein Zertifikat geliefert"
	}
	cert := chain[0]
	expiresAt = model.Ptr(cert.NotAfter.UnixMilli())
	switch {
	case !cert.NotAfter.After(now):
		return expiresAt, "Zertifikat ist abgelaufen"
	case cert.NotBefore.After(now):
		return expiresAt, "Zertifikat ist noch nicht gültig"
	case !coversHost(cert, host):
		return expiresAt, "Zertifikat ist nicht für " + format.Clean(host, 100) + " ausgestellt"
	}
	intermediates := x509.NewCertPool()
	for _, other := range chain[1:] {
		intermediates.AddCert(other)
	}
	if _, err := cert.Verify(x509.VerifyOptions{Roots: Roots(), Intermediates: intermediates, CurrentTime: now}); err != nil {
		return expiresAt, "Zertifikat ist nicht vertrauenswürdig" + trustDetail(err, now)
	}
	return expiresAt, ""
}

// trustDetail names the reason when it is not simply an unknown issuer.
func trustDetail(err error, now time.Time) string {
	var invalid x509.CertificateInvalidError
	if errors.As(err, &invalid) {
		switch invalid.Reason {
		case x509.Expired:
			if invalid.Cert != nil && invalid.Cert.NotBefore.After(now) {
				return " (CERT_NOT_YET_VALID)"
			}
			return " (CERT_HAS_EXPIRED)"
		case x509.IncompatibleUsage:
			return " (INVALID_PURPOSE)"
		}
	}
	return ""
}

// coversHost follows RFC 6125 as Node.js does, which still accepts the common name of a certificate
// without any DNS names. crypto/x509 does not, and old devices have such certificates.
func coversHost(cert *x509.Certificate, host string) bool {
	host = strings.TrimSuffix(host, ".")
	if addr, err := netip.ParseAddr(host); err == nil {
		for _, ip := range cert.IPAddresses {
			if have, ok := netip.AddrFromSlice(ip); ok && have == addr.WithZone("") {
				return true
			}
		}
		return false
	}
	names := cert.DNSNames
	if len(names) == 0 {
		for _, attribute := range cert.Subject.Names {
			if name, ok := attribute.Value.(string); ok && attribute.Type.String() == "2.5.4.3" {
				names = append(names, name)
			}
		}
	}
	parts := hostParts(host)
	for _, name := range names {
		if matchesPattern(parts, name) {
			return true
		}
	}
	return false
}

func hostParts(host string) []string {
	return strings.Split(strings.ToLower(strings.TrimSuffix(host, ".")), ".")
}

func matchesPattern(host []string, pattern string) bool {
	if pattern == "" {
		return false
	}
	for i := range len(pattern) {
		if pattern[i] <= 0x20 || pattern[i] > 0x7f {
			return false
		}
	}
	parts := hostParts(pattern)
	if len(host) != len(parts) {
		return false
	}
	for i, part := range parts {
		if part == "" || i > 0 && part != host[i] {
			return false
		}
	}
	pieces := strings.Split(parts[0], "*")
	if len(pieces) == 1 || strings.Contains(parts[0], "xn--") {
		return host[0] == parts[0]
	}
	// One wildcard at most, and never directly below a top-level domain.
	if len(pieces) > 2 || len(parts) <= 2 {
		return false
	}
	return len(pieces[0])+len(pieces[1]) <= len(host[0]) &&
		strings.HasPrefix(host[0], pieces[0]) && strings.HasSuffix(host[0], pieces[1])
}

func ExpiryMessage(daysLeft int64) string {
	switch {
	case daysLeft < 0:
		return "Zertifikat ist abgelaufen"
	case daysLeft == 0:
		return "Zertifikat läuft heute ab"
	case daysLeft == 1:
		return "Zertifikat läuft in 1 Tag ab"
	}
	return fmt.Sprintf("Zertifikat läuft in %d Tagen ab", daysLeft)
}

func ShouldWarn(expiresAt *int64, warnDays, now int64) bool {
	return warnDays > 0 && expiresAt != nil && format.DaysUntil(*expiresAt, now) <= warnDays
}

func checkCertificate(ctx context.Context, config model.MonitorConfig, timeout time.Duration) model.CheckResult {
	start := time.Now()
	return withDeadline(ctx, timeout, func(ctx context.Context) model.CheckResult {
		raw, err := dial(ctx, config.Host, strconv.FormatInt(config.Port, 10))
		if err != nil {
			return failure(describe(err), nil, nil)
		}
		defer raw.Close()
		conn, err := handshake(ctx, raw, config.Host)
		if err != nil {
			return failure(describe(err), nil, nil)
		}
		now := time.Now()
		latency := elapsed(start)
		expiresAt, problem := inspect(conn, config.Host, now)
		if problem != "" {
			return failure(problem, latency, expiresAt)
		}
		daysLeft := format.DaysUntil(*expiresAt, now.UnixMilli())
		if ShouldWarn(expiresAt, config.WarnDays, now.UnixMilli()) {
			return model.CheckResult{Status: "warn", LatencyMs: latency, Message: ExpiryMessage(daysLeft), CertExpiresAt: expiresAt}
		}
		unit := "Tage"
		if daysLeft == 1 {
			unit = "Tag"
		}
		return up(fmt.Sprintf("Zertifikat gültig, noch %d %s", daysLeft, unit), latency, expiresAt)
	})
}
