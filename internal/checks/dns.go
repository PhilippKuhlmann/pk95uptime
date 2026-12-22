package checks

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/netip"
	"os"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"pk95uptime/internal/format"
	"pk95uptime/internal/js"
	"pk95uptime/internal/model"
)

// dnsError is the reason a lookup gave no records. Other values than these appear as they are.
type dnsError string

func (e dnsError) Error() string { return string(e) }

const (
	errNotFound    dnsError = "ENOTFOUND"
	errNoData      dnsError = "ENODATA"
	errTimeout     dnsError = "ETIMEOUT"
	errServFail    dnsError = "ESERVFAIL"
	errRefused     dnsError = "EREFUSED"
	errUnreachable dnsError = "ECONNREFUSED"
	errBadName     dnsError = "EBADNAME"
	errBadResp     dnsError = "EBADRESP"
)

var recordTypes = map[string]dnsmessage.Type{
	"A": dnsmessage.TypeA, "AAAA": dnsmessage.TypeAAAA, "CNAME": dnsmessage.TypeCNAME,
	"MX": dnsmessage.TypeMX, "TXT": dnsmessage.TypeTXT, "NS": dnsmessage.TypeNS,
}

// resolvConf is a variable for tests.
var resolvConf = "/etc/resolv.conf"

// systemServers reads the name servers in their order. Search domains do not apply to a check.
func systemServers() []string {
	var servers []string
	data, _ := os.ReadFile(resolvConf)
	for line := range strings.Lines(string(data)) {
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[0] == "nameserver" && js.IsIP(fields[1]) != 0 {
			servers = append(servers, net.JoinHostPort(fields[1], "53"))
		}
	}
	if len(servers) == 0 {
		servers = []string{"127.0.0.1:53"}
	}
	return servers
}

// resolverAddress accepts an IP, optionally with a port ("192.0.2.1:5353", "[2001:db8::1]:5353").
func resolverAddress(value string) (string, error) {
	if js.IsIP(value) != 0 {
		return net.JoinHostPort(value, "53"), nil
	}
	if addr, err := netip.ParseAddrPort(value); err == nil {
		if addr.Port() == 0 {
			addr = netip.AddrPortFrom(addr.Addr(), 53)
		}
		return addr.String(), nil
	}
	return "", errors.New("Invalid IP address: " + value)
}

// lookup asks the servers in turn until one answers. An answer that the name or the record does not
// exist is final. A server that says nothing, or a lost packet, costs one share of the time and not all
// of it: every server is asked twice (a single one three times), and each try waits for its share of
// the time that is left.
func lookup(ctx context.Context, servers []string, host, recordType string) ([]string, error) {
	name, err := dnsmessage.NewName(strings.TrimSuffix(host, ".") + ".")
	if err != nil {
		return nil, errBadName
	}
	question := dnsmessage.Question{Name: name, Type: recordTypes[recordType], Class: dnsmessage.ClassINET}
	tries := 2 * len(servers)
	if len(servers) == 1 {
		tries = 3
	}
	var last error
	for i := 0; i < tries && ctx.Err() == nil; i++ {
		try, cancel := ctx, context.CancelFunc(func() {})
		if deadline, ok := ctx.Deadline(); ok {
			try, cancel = context.WithTimeout(ctx, time.Until(deadline)/time.Duration(tries-i))
		}
		records, err := askServer(try, servers[i%len(servers)], question)
		cancel()
		if err == nil || errors.Is(err, errNotFound) || errors.Is(err, errNoData) || errors.Is(err, errBadName) {
			return records, err
		}
		if last == nil || !errors.Is(err, errTimeout) {
			last = err // a server that answered says more than one that kept silent
		}
	}
	if last == nil {
		last = errTimeout
	}
	return nil, last
}

func askServer(ctx context.Context, server string, question dnsmessage.Question) ([]string, error) {
	records, err := ask(ctx, server, question, true)
	if errors.Is(err, dnsError("EFORMERR")) {
		// An old server that does not know EDNS.
		records, err = ask(ctx, server, question, false)
	}
	return records, err
}

func buildQuery(id uint16, question dnsmessage.Question, edns bool) ([]byte, error) {
	builder := dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: id, RecursionDesired: true})
	if err := errors.Join(builder.StartQuestions(), builder.Question(question)); err != nil {
		return nil, errBadName
	}
	if edns {
		var header dnsmessage.ResourceHeader
		err := errors.Join(header.SetEDNS0(1232, dnsmessage.RCodeSuccess, false), builder.StartAdditionals(), builder.OPTResource(header, dnsmessage.OPTResource{}))
		if err != nil {
			return nil, err
		}
	}
	return builder.Finish()
}

func ask(ctx context.Context, server string, question dnsmessage.Question, edns bool) ([]string, error) {
	id := uint16(rand.Uint32())
	query, err := buildQuery(id, question, edns)
	if err != nil {
		return nil, err
	}
	for _, network := range []string{"udp", "tcp"} {
		records, truncated, err := exchange(ctx, network, server, query, id, question)
		if err != nil || !truncated {
			return records, networkError(err)
		}
	}
	return nil, errBadResp
}

// networkError turns a failed exchange into the reason the operator sees.
func networkError(err error) error {
	var known dnsError
	var timeout net.Error
	switch {
	case err == nil, errors.As(err, &known):
		return err
	case errors.As(err, &timeout) && timeout.Timeout(), errors.Is(err, context.Canceled):
		return errTimeout
	case errors.Is(err, syscall.ECONNREFUSED), errors.Is(err, syscall.EHOSTUNREACH), errors.Is(err, syscall.ENETUNREACH),
		errors.Is(err, syscall.ECONNRESET), errors.Is(err, io.EOF):
		return errUnreachable
	}
	return err
}

func exchange(ctx context.Context, network, server string, query []byte, id uint16, question dnsmessage.Question) (records []string, truncated bool, err error) {
	conn, err := (&net.Dialer{}).DialContext(ctx, network, server)
	if err != nil {
		return nil, false, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.SetDeadline(time.Unix(1, 0)) })
	defer stop()

	if network == "tcp" {
		query = append(binary.BigEndian.AppendUint16(nil, uint16(len(query))), query...)
	}
	if _, err := conn.Write(query); err != nil {
		return nil, false, err
	}
	buffer := make([]byte, 65535)
	for {
		var n int
		if network == "tcp" {
			var size [2]byte
			if _, err := io.ReadFull(conn, size[:]); err != nil {
				return nil, false, err
			}
			n, err = io.ReadFull(conn, buffer[:binary.BigEndian.Uint16(size[:])])
		} else {
			n, err = conn.Read(buffer)
		}
		if err != nil {
			return nil, false, err
		}
		records, truncated, ours, err := parseAnswer(buffer[:n], id, question)
		// A stray or forged packet is not an answer to this question: keep waiting.
		if ours {
			return records, truncated && network == "udp", err
		}
	}
}

func parseAnswer(packet []byte, id uint16, question dnsmessage.Question) (records []string, truncated, ours bool, err error) {
	var parser dnsmessage.Parser
	header, err := parser.Start(packet)
	if err != nil || header.ID != id || !header.Response {
		return nil, false, false, nil
	}
	asked, err := parser.AllQuestions()
	if err != nil || len(asked) > 0 && (asked[0].Type != question.Type || !strings.EqualFold(asked[0].Name.String(), question.Name.String())) {
		return nil, false, false, nil
	}
	switch header.RCode {
	case dnsmessage.RCodeSuccess:
	case dnsmessage.RCodeNameError:
		return nil, false, true, errNotFound
	case dnsmessage.RCodeServerFailure:
		return nil, false, true, errServFail
	case dnsmessage.RCodeRefused:
		return nil, false, true, errRefused
	case dnsmessage.RCodeFormatError:
		return nil, false, true, dnsError("EFORMERR")
	case dnsmessage.RCodeNotImplemented:
		return nil, false, true, dnsError("ENOTIMP")
	default:
		return nil, false, true, dnsError(fmt.Sprintf("RCODE %d", header.RCode))
	}
	if header.Truncated {
		return nil, true, true, nil
	}
	for {
		resource, err := parser.Answer()
		if errors.Is(err, dnsmessage.ErrSectionDone) {
			break
		}
		if err != nil {
			return nil, false, true, errBadResp
		}
		if value, ok := recordText(resource.Body, question.Type); ok {
			records = append(records, value)
		}
	}
	if len(records) == 0 {
		return nil, false, true, errNoData
	}
	return records, false, true, nil
}

// recordText is false for records of another type, such as the CNAMEs on the way to an address.
func recordText(body dnsmessage.ResourceBody, want dnsmessage.Type) (string, bool) {
	name := func(n dnsmessage.Name) string { return strings.TrimSuffix(n.String(), ".") }
	switch r := body.(type) {
	case *dnsmessage.AResource:
		return netip.AddrFrom4(r.A).String(), want == dnsmessage.TypeA
	case *dnsmessage.AAAAResource:
		return netip.AddrFrom16(r.AAAA).String(), want == dnsmessage.TypeAAAA
	case *dnsmessage.CNAMEResource:
		return name(r.CNAME), want == dnsmessage.TypeCNAME
	case *dnsmessage.NSResource:
		return name(r.NS), want == dnsmessage.TypeNS
	case *dnsmessage.MXResource:
		return name(r.MX), want == dnsmessage.TypeMX
	case *dnsmessage.TXTResource:
		return latin1(strings.Join(r.TXT, "")), want == dnsmessage.TypeTXT
	}
	return "", false
}

func normalise(value string) string {
	return strings.TrimSuffix(strings.ToLower(js.Trim(value)), ".")
}

func describeDNS(err error, config model.MonitorConfig) string {
	host := format.Clean(config.Host, 100)
	var code dnsError
	if !errors.As(err, &code) {
		return "DNS-Fehler: " + format.Clean(err.Error(), 100)
	}
	switch code {
	case errNotFound:
		return "Domain " + host + " nicht gefunden"
	case errNoData:
		return "Kein " + config.RecordType + "-Eintrag für " + host
	case errTimeout:
		return "Zeitüberschreitung bei der DNS-Abfrage"
	case errServFail:
		return "DNS-Server meldet einen Fehler (SERVFAIL)"
	case errRefused:
		return "DNS-Server verweigert die Abfrage"
	case errUnreachable:
		return "DNS-Server nicht erreichbar"
	case errBadName:
		return "Ungültiger Domainname"
	}
	return "DNS-Fehler: " + string(code)
}

func checkDNS(ctx context.Context, config model.MonitorConfig, timeout time.Duration) model.CheckResult {
	start := time.Now()
	return withDeadline(ctx, timeout, func(ctx context.Context) model.CheckResult {
		servers := systemServers()
		if config.Resolver != "" {
			server, err := resolverAddress(config.Resolver)
			if err != nil {
				return failure(describe(err), nil, nil)
			}
			servers = []string{server}
		}
		// The deadline lets lookup share the time between its tries.
		ctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		records, err := lookup(ctx, servers, config.Host, config.RecordType)
		if err != nil {
			return failure(describeDNS(err, config), nil, nil)
		}
		latency := elapsed(start)
		shown := format.Clean(strings.Join(records, ", "), 150)
		if config.Expected != "" && !containsRecord(records, config.Expected) {
			return failure("Erwartet „"+format.Clean(config.Expected, 100)+"“, erhalten „"+shown+"“", latency, nil)
		}
		return up(config.RecordType+"-Eintrag: "+shown, latency, nil)
	})
}

func containsRecord(records []string, expected string) bool {
	for _, record := range records {
		if normalise(record) == normalise(expected) {
			return true
		}
	}
	return false
}
