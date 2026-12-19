package checks

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"pk95uptime/internal/format"
	"pk95uptime/internal/model"
	"pk95uptime/internal/weburl"
)

const (
	maxRedirects   = 5
	maxBodyBytes   = 2 * 1024 * 1024
	maxHeaderBytes = 1024 * 1024
)

var statusPart = regexp.MustCompile(`^\s*(\d{3})(?:\s*-\s*(\d{3}))?\s*$`)

// ParseAcceptedStatus reads "200-299,301". It returns nil when the expression is invalid.
func ParseAcceptedStatus(spec string) func(code int) bool {
	var ranges [][2]int
	for part := range strings.SplitSeq(spec, ",") {
		match := statusPart.FindStringSubmatch(part)
		if match == nil {
			return nil
		}
		from, _ := strconv.Atoi(match[1])
		to := from
		if match[2] != "" {
			to, _ = strconv.Atoi(match[2])
		}
		if from > to {
			return nil
		}
		ranges = append(ranges, [2]int{from, to})
	}
	return func(code int) bool {
		for _, r := range ranges {
			if code >= r[0] && code <= r[1] {
				return true
			}
		}
		return false
	}
}

func isRedirect(code int) bool {
	switch code {
	case 301, 302, 303, 307, 308:
		return true
	}
	return false
}

type hop struct {
	status        int
	location      string
	latencyMs     *int64
	body          []byte
	certExpiresAt *int64
}

// rejected is a certificate that does not pass.
type rejected struct {
	problem       string
	certExpiresAt *int64
}

func (r *rejected) Error() string { return r.problem }

// request sends one request on its own connection. net/http's client is not used: it would follow
// redirects, reuse connections, switch to HTTP/2 and hide the certificate of a failed handshake.
func request(ctx context.Context, u *weburl.URL, config model.MonitorConfig, start time.Time) (*hop, error) {
	secure := u.Protocol() == "https:"
	port := u.Port()
	if port == "" {
		port = map[bool]string{true: "443", false: "80"}[secure]
	}
	raw, err := dial(ctx, u.BareHost(), port)
	if err != nil {
		return nil, err
	}
	defer raw.Close()

	result := &hop{}
	var conn net.Conn = raw
	if secure {
		upgraded, err := handshake(ctx, raw, u.BareHost(), "http/1.1")
		if err != nil {
			return nil, err
		}
		expiresAt, problem := inspect(upgraded, u.BareHost(), time.Now())
		if problem != "" && !config.IgnoreTLSErrors {
			return nil, &rejected{problem, expiresAt}
		}
		result.certExpiresAt = expiresAt
		conn = upgraded
	}

	if _, err := io.WriteString(conn, requestHead(u, config.Method)); err != nil {
		return nil, err
	}
	limited := &io.LimitedReader{R: conn, N: maxHeaderBytes}
	reader := bufio.NewReader(limited)
	response, err := readResponse(reader, config.Method)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	result.latencyMs = elapsed(start)
	result.status = response.StatusCode
	result.location = latin1(response.Header.Get("Location"))

	wantBody := config.Method == http.MethodGet && config.Keyword != ""
	if wantBody && !(config.FollowRedirects && isRedirect(result.status)) {
		limited.N = 2 * maxBodyBytes
		// A truncated body is still searched: the keyword may well be in what arrived.
		result.body, _ = io.ReadAll(io.LimitReader(response.Body, maxBodyBytes))
	}
	return result, nil
}

func requestHead(u *weburl.URL, method string) string {
	path := u.Pathname() + u.Search()
	var auth string
	if user, password, ok := u.Credentials(); ok {
		auth = "Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+password)) + "\r\n"
	}
	return method + " " + path + " HTTP/1.1\r\n" +
		"User-Agent: Uptime-Monitor/1.0\r\nAccept: */*\r\nAccept-Encoding: identity\r\nConnection: close\r\n" +
		"Host: " + u.Host() + "\r\n" + auth + "\r\n"
}

func readResponse(reader *bufio.Reader, method string) (*http.Response, error) {
	for {
		// ReadResponse reports a closed connection as an unexpected end, like one in the middle.
		if _, err := reader.Peek(1); err != nil {
			return nil, err
		}
		response, err := http.ReadResponse(reader, &http.Request{Method: method})
		if err != nil {
			var network net.Error
			if errors.Is(err, io.ErrUnexpectedEOF) || errors.As(err, &network) {
				return nil, err
			}
			return nil, fmt.Errorf("%w: %w", errBadResponse, err)
		}
		// Interim answers such as 103 Early Hints come before the real one.
		if response.StatusCode >= 200 || response.StatusCode == http.StatusSwitchingProtocols {
			return response, nil
		}
	}
}

// latin1 reads header bytes one character each, as HTTP defines them.
func latin1(s string) string {
	for i := range len(s) {
		if s[i] >= 0x80 {
			runes := make([]rune, len(s))
			for j := range len(s) {
				runes[j] = rune(s[j])
			}
			return string(runes)
		}
	}
	return s
}

func evaluate(config model.MonitorConfig, h *hop, certExpiresAt *int64, now int64) model.CheckResult {
	accepted := ParseAcceptedStatus(config.AcceptedStatus)
	if accepted == nil || !accepted(h.status) {
		return failure(fmt.Sprintf("Statuscode %d, erwartet %s", h.status, format.Clean(config.AcceptedStatus, 60)), h.latencyMs, certExpiresAt)
	}
	if config.Method == http.MethodGet && config.Keyword != "" {
		found := bytes.Contains(h.body, []byte(config.Keyword))
		inverted := config.KeywordInverted != nil && *config.KeywordInverted
		shown := format.Clean(config.Keyword, 60)
		if found && inverted {
			return failure("Stichwort „"+shown+"“ gefunden", h.latencyMs, certExpiresAt)
		}
		if !found && !inverted {
			return failure("Stichwort „"+shown+"“ nicht gefunden", h.latencyMs, certExpiresAt)
		}
	}
	message := fmt.Sprintf("Statuscode %d", h.status)
	if ShouldWarn(certExpiresAt, config.CertWarnDays, now) {
		message += ", " + ExpiryMessage(format.DaysUntil(*certExpiresAt, now))
		return model.CheckResult{Status: "warn", LatencyMs: h.latencyMs, Message: message, CertExpiresAt: certExpiresAt}
	}
	return up(message, h.latencyMs, certExpiresAt)
}

func earliest(a, b *int64) *int64 {
	if a == nil || b != nil && *b < *a {
		return b
	}
	return a
}

func checkHTTP(ctx context.Context, config model.MonitorConfig, timeout time.Duration) model.CheckResult {
	start := time.Now()
	return withDeadline(ctx, timeout, func(ctx context.Context) model.CheckResult { return walk(ctx, config, start) })
}

// walk follows the redirects to the answer that counts.
func walk(ctx context.Context, config model.MonitorConfig, start time.Time) model.CheckResult {
	u, err := weburl.Parse(config.URL)
	if err != nil {
		return failure("Verbindungsfehler: Invalid URL", nil, nil)
	}
	// The earliest expiry across the chain: any certificate on the way can break the site.
	var certExpiresAt *int64
	for redirects := 0; ; redirects++ {
		h, err := request(ctx, u, config, start)
		if err != nil {
			var tls *rejected
			if errors.As(err, &tls) {
				return failure(tls.problem, nil, earliest(certExpiresAt, tls.certExpiresAt))
			}
			return failure(describe(err), nil, certExpiresAt)
		}
		certExpiresAt = earliest(certExpiresAt, h.certExpiresAt)

		if !config.FollowRedirects || !isRedirect(h.status) {
			return evaluate(config, h, certExpiresAt, time.Now().UnixMilli())
		}
		if h.location == "" {
			return failure(fmt.Sprintf("Statuscode %d ohne Weiterleitungsziel", h.status), h.latencyMs, certExpiresAt)
		}
		if redirects >= maxRedirects {
			return failure(fmt.Sprintf("Zu viele Weiterleitungen (mehr als %d)", maxRedirects), h.latencyMs, certExpiresAt)
		}
		next, err := weburl.ParseRef(u, h.location)
		if err != nil {
			return failure("Ungültiges Weiterleitungsziel", h.latencyMs, certExpiresAt)
		}
		if !next.IsHTTP() {
			return failure("Weiterleitung auf ein nicht unterstütztes Protokoll", h.latencyMs, certExpiresAt)
		}
		u = next
	}
}
