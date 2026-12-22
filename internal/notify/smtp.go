package notify

import (
	"bufio"
	"context"
	"crypto/hmac"
	"crypto/md5"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/quotedprintable"
	"net"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"golang.org/x/net/idna"

	"pk95uptime/internal/checks"
	"pk95uptime/internal/js"
)

// Mail is one message and the server that takes it. Without Secure (TLS from the first byte) the
// connection must be upgraded with STARTTLS before anything else is sent.
type Mail struct {
	Host, Username, Password string
	Port                     int
	Secure                   bool
	From, To, Subject, Text  string
}

type mailFailure string

const (
	mailAuth       mailFailure = "Anmeldung am Mailserver abgelehnt"
	mailEnvelope   mailFailure = "Absender oder Empfänger abgelehnt"
	mailMessage    mailFailure = "Nachricht abgelehnt"
	mailTLS        mailFailure = "TLS-Verbindung zum Mailserver fehlgeschlagen"
	mailProtocol   mailFailure = "Mailserver antwortet nicht wie erwartet"
	mailConnection mailFailure = "Verbindung zum Mailserver fehlgeschlagen"
)

// mailError holds the reply code of the server but not its text, which may quote the login.
type mailError struct {
	kind     mailFailure
	response int
	cause    error
}

func (e *mailError) Error() string { return string(e.kind) }
func (e *mailError) Unwrap() error { return e.cause }

func mailFailureReason(err error) string {
	var mail *mailError
	if !errors.As(err, &mail) {
		return "Versand fehlgeschlagen"
	}
	reason := string(mail.kind)
	if mail.cause != nil {
		if known := checks.ErrorText(mail.cause); known != "" {
			reason = known
		}
	}
	if mail.response > 0 {
		return fmt.Sprintf("%s (SMTP %d)", reason, mail.response)
	}
	return reason
}

type smtpSession struct {
	conn       net.Conn
	reader     *bufio.Reader
	extensions []string
}

// maxReply bounds what a server may send before its reply ends.
const maxReply = 64 * 1024

func (s *smtpSession) use(conn net.Conn) {
	s.conn = conn
	// A new reader also drops what arrived before a TLS handshake (STARTTLS response injection).
	s.reader = bufio.NewReader(conn)
}

func (s *smtpSession) lost(err error) error {
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return &mailError{kind: mailConnection}
	}
	return &mailError{kind: mailConnection, cause: err}
}

// reply reads one reply, which may have several lines.
func (s *smtpSession) reply() (code int, lines []string, err error) {
	_ = s.conn.SetReadDeadline(time.Now().Add(requestTimeout))
	for total := 0; ; {
		raw, err := s.reader.ReadSlice('\n')
		total += len(raw)
		if errors.Is(err, bufio.ErrBufferFull) || total > maxReply {
			return 0, nil, &mailError{kind: mailProtocol}
		}
		if err != nil {
			return 0, nil, s.lost(err)
		}
		line := strings.TrimRight(string(raw), "\r\n")
		if len(line) < 3 {
			return 0, nil, &mailError{kind: mailProtocol}
		}
		code, err = strconv.Atoi(line[:3])
		if err != nil {
			return 0, nil, &mailError{kind: mailProtocol}
		}
		lines = append(lines, strings.TrimSpace(line[min(4, len(line)):]))
		if len(line) == 3 || line[3] != '-' {
			return code, lines, nil
		}
	}
}

func (s *smtpSession) write(data string) error {
	_ = s.conn.SetWriteDeadline(time.Now().Add(requestTimeout))
	if _, err := io.WriteString(s.conn, data); err != nil {
		return s.lost(err)
	}
	return nil
}

// command sends a line and expects a reply starting with the digit class.
func (s *smtpSession) command(line string, class int, kind mailFailure) ([]string, error) {
	if err := s.write(line + "\r\n"); err != nil {
		return nil, err
	}
	code, lines, err := s.reply()
	if err != nil {
		return nil, err
	}
	if code/100 != class {
		return nil, &mailError{kind: kind, response: code}
	}
	return lines, nil
}

func greetingName() string {
	name, err := os.Hostname()
	if err != nil || !strings.Contains(name, ".") {
		name = "127.0.0.1"
	}
	if js.IsIP(name) == 4 {
		return "[" + name + "]"
	}
	return name
}

func (s *smtpSession) hello(requireTLS bool) error {
	name := greetingName()
	if err := s.write("EHLO " + name + "\r\n"); err != nil {
		return err
	}
	code, lines, err := s.reply()
	if err != nil {
		return err
	}
	if code/100 == 2 {
		s.extensions = lines[1:]
		return nil
	}
	if code == 421 || requireTLS {
		// HELO knows no STARTTLS.
		return &mailError{kind: mailConnection, response: code}
	}
	s.extensions = []string{"AUTH PLAIN"}
	_, err = s.command("HELO "+name, 2, mailProtocol)
	return err
}

func (s *smtpSession) supports(name string) bool {
	return slices.ContainsFunc(s.extensions, func(line string) bool {
		first, _, _ := strings.Cut(line, " ")
		return strings.EqualFold(first, name)
	})
}

var authSeparators = regexp.MustCompile(`[\s=]+`)

func (s *smtpSession) login(username, password string) error {
	offered, methods := false, map[string]bool{}
	for _, line := range s.extensions {
		if words := authSeparators.Split(strings.ToUpper(line), -1); words[0] == "AUTH" {
			offered = true
			for _, word := range words[1:] {
				methods[word] = true
			}
		}
	}
	if !offered {
		return nil
	}
	if password == "" {
		return &mailError{kind: mailAuth}
	}
	encode := func(text string) string { return base64.StdEncoding.EncodeToString([]byte(text)) }
	switch {
	case methods["LOGIN"] && !methods["PLAIN"]:
		if _, err := s.command("AUTH LOGIN", 3, mailAuth); err != nil {
			return err
		}
		if _, err := s.command(encode(username), 3, mailAuth); err != nil {
			return err
		}
		_, err := s.command(encode(password), 2, mailAuth)
		return err
	case methods["CRAM-MD5"] && !methods["PLAIN"]:
		lines, err := s.command("AUTH CRAM-MD5", 3, mailAuth)
		if err != nil {
			return err
		}
		challenge, err := base64.StdEncoding.DecodeString(lines[0])
		if err != nil {
			return &mailError{kind: mailAuth}
		}
		mac := hmac.New(md5.New, []byte(password))
		mac.Write(challenge)
		_, err = s.command(encode(username+" "+hex.EncodeToString(mac.Sum(nil))), 2, mailAuth)
		return err
	}
	_, err := s.command("AUTH PLAIN "+encode("\x00"+username+"\x00"+password), 2, mailAuth)
	return err
}

type address struct{ name, address string }

func ascii(text string) bool {
	for i := range len(text) {
		if text[i] >= 0x80 {
			return false
		}
	}
	return true
}

func (a address) String() string {
	switch {
	case a.name == "":
		return a.address
	case !ascii(a.name):
		return mime.QEncoding.Encode("UTF-8", a.name) + " <" + a.address + ">"
	}
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(a.name) + `" <` + a.address + ">"
}

// parseAddresses is forgiving: it takes "a@example.com", "Name <a@example.com>" and lists of both
// separated by commas or semicolons, and skips what holds no address.
func parseAddresses(text string) []address {
	var list []address
	var plain, angle strings.Builder
	quoted, inAngle, hasAngle, comment := false, false, false, 0
	finish := func() {
		words := strings.Fields(plain.String())
		found := strings.TrimSpace(angle.String())
		if !hasAngle {
			if i := slices.IndexFunc(words, func(word string) bool { return strings.Contains(word, "@") }); i >= 0 {
				found = words[i]
				words = slices.Delete(words, i, i+1)
			}
		}
		if at := strings.LastIndexByte(found, '@'); at > 0 && !strings.ContainsAny(found, " \t<>") {
			if domain, err := idna.ToASCII(found[at+1:]); err == nil {
				found = found[:at+1] + domain
			}
			list = append(list, address{strings.Join(words, " "), found})
		}
		plain.Reset()
		angle.Reset()
		inAngle, hasAngle = false, false
	}
	escaped := false
	for _, r := range text {
		switch {
		case escaped:
			escaped = false
			plain.WriteRune(r)
		case quoted && r == '\\':
			escaped = true
		case r == '"' && !inAngle && comment == 0:
			quoted = !quoted
		case quoted:
			plain.WriteRune(r)
		case r == '(' && !inAngle:
			comment++
		case comment > 0:
			if r == ')' {
				comment--
			}
		case r == '<':
			inAngle, hasAngle = true, true
		case r == '>':
			inAngle = false
		case inAngle:
			angle.WriteRune(r)
		case r == ',' || r == ';':
			finish()
		case r == ':':
			plain.Reset() // the name of a group
		default:
			plain.WriteRune(r)
		}
	}
	finish()
	return list
}

func joinAddresses(list []address) string {
	parts := make([]string, len(list))
	for i, a := range list {
		parts[i] = a.String()
	}
	return strings.Join(parts, ",\r\n ")
}

// compose builds the message as it goes over the wire, dots not yet doubled.
func compose(m Mail, from, to []address, now time.Time) string {
	var b strings.Builder
	domain := "localhost"
	if len(from) > 0 {
		b.WriteString("From: " + joinAddresses(from) + "\r\n")
		domain = from[0].address[strings.LastIndexByte(from[0].address, '@')+1:]
	}
	b.WriteString("To: " + joinAddresses(to) + "\r\n")
	// An encoded word ends with "?="; the next one starts a new line, as long headers must.
	b.WriteString("Subject: " + strings.ReplaceAll(mime.QEncoding.Encode("UTF-8", m.Subject), "?= =?", "?=\r\n =?") + "\r\n")
	b.WriteString("Message-ID: <" + uuid.NewString() + "@" + domain + ">\r\n")
	b.WriteString("Date: " + now.UTC().Format("Mon, 02 Jan 2006 15:04:05 +0000") + "\r\n")
	b.WriteString("MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n")
	w := quotedprintable.NewWriter(&b)
	_, _ = io.WriteString(w, m.Text) // a strings.Builder takes everything
	_ = w.Close()
	return b.String()
}

// SendMail delivers one message over a connection of its own.
func SendMail(m Mail) error {
	ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", net.JoinHostPort(m.Host, strconv.Itoa(m.Port)))
	if err != nil {
		return &mailError{kind: mailConnection, cause: err}
	}
	defer conn.Close()
	var s smtpSession
	secure := func() error {
		client := tls.Client(conn, &tls.Config{ServerName: m.Host, RootCAs: checks.Roots()})
		ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
		defer cancel()
		if err := client.HandshakeContext(ctx); err != nil {
			return &mailError{kind: mailTLS, cause: err}
		}
		s.use(client)
		return nil
	}
	s.use(conn)
	if m.Secure {
		if err := secure(); err != nil {
			return err
		}
	}

	code, _, err := s.reply()
	if err != nil {
		return err
	}
	if code != 220 {
		return &mailError{kind: mailProtocol, response: code}
	}
	if err := s.hello(!m.Secure); err != nil {
		return err
	}
	if !m.Secure {
		if _, err := s.command("STARTTLS", 2, mailTLS); err != nil {
			return err
		}
		if err := secure(); err != nil {
			return err
		}
		if err := s.hello(true); err != nil {
			return err
		}
	}
	if m.Username != "" {
		if err := s.login(m.Username, m.Password); err != nil {
			return err
		}
	}
	if err := s.deliver(m); err != nil {
		return err
	}
	_ = s.write("QUIT\r\n") // the message is accepted already
	return nil
}

func (s *smtpSession) deliver(m Mail) error {
	from, to := parseAddresses(m.From), parseAddresses(m.To)
	if len(to) == 0 {
		return &mailError{kind: mailEnvelope}
	}
	sender := ""
	if len(from) > 0 {
		sender = from[0].address
	}
	option := ""
	if s.supports("SMTPUTF8") && (!ascii(sender) || slices.ContainsFunc(to, func(a address) bool { return !ascii(a.address) })) {
		option = " SMTPUTF8"
	}
	if _, err := s.command("MAIL FROM:<"+sender+">"+option, 2, mailEnvelope); err != nil {
		return err
	}
	accepted := false
	var rejected *mailError
	var refused []string
	for _, recipient := range to {
		_, err := s.command("RCPT TO:<"+recipient.address+">", 2, mailEnvelope)
		var refusal *mailError
		switch {
		case err == nil:
			accepted = true
		case errors.As(err, &refusal) && refusal.response > 0:
			refused = append(refused, recipient.address)
			// One deferred recipient makes another attempt worthwhile, so that reply counts.
			if rejected == nil || rejected.response >= 500 {
				rejected = refusal
			}
		default:
			return err
		}
	}
	if !accepted {
		return rejected
	}
	if _, err := s.command("DATA", 3, mailEnvelope); err != nil {
		return err
	}
	body := compose(m, from, to, time.Now())
	body = strings.ReplaceAll("\r\n"+body, "\r\n.", "\r\n..")[2:]
	if _, err := s.command(body+"\r\n.", 2, mailMessage); err != nil {
		return err
	}
	if len(refused) > 0 {
		return &partialDelivery{refused, rejected.response}
	}
	return nil
}

// partialDelivery: the message went out, but not to every recipient. Sending it again would reach the
// others twice.
type partialDelivery struct {
	refused  []string
	response int
}

func (e *partialDelivery) Error() string {
	return fmt.Sprintf("E-Mail an %s abgelehnt (SMTP %d), an die übrigen Empfänger zugestellt", strings.Join(e.refused, ", "), e.response)
}
