package notify

import (
	"bufio"
	"crypto/tls"
	"encoding/base64"
	"encoding/pem"
	"io"
	"mime"
	"mime/quotedprintable"
	"net"
	"net/http/httptest"
	"net/mail"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

var serverTLS *tls.Config

// TestMain makes the certificate of net/http/httptest, good for 127.0.0.1, a trusted one.
func TestMain(m *testing.M) {
	server := httptest.NewTLSServer(nil)
	serverTLS = &tls.Config{Certificates: server.TLS.Certificates}
	dir, err := os.MkdirTemp("", "uptime-test-")
	if err != nil {
		panic(err)
	}
	file := filepath.Join(dir, "ca.pem")
	if err := os.WriteFile(file, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0o600); err != nil {
		panic(err)
	}
	if err := os.Setenv("NODE_EXTRA_CA_CERTS", file); err != nil {
		panic(err)
	}
	code := m.Run()
	server.Close()
	_ = os.RemoveAll(dir)
	os.Exit(code)
}

// mailServer answers every command with 250, except as scripted by the first words of a line.
type mailServer struct {
	secure   bool
	greeting string
	auth     string // the methods offered after the handshake
	noTLS    bool   // STARTTLS is refused
	replies  map[string]string
}

// run serves one connection. result gets every line the client sent, the ones before the handshake
// marked with "plain: ".
func (s mailServer) run(t *testing.T) (port int, result chan []string) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	result = make(chan []string, 1)
	go func() {
		var lines []string
		defer func() { result <- lines }()
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		encrypted := s.secure
		if s.secure {
			conn = tls.Server(conn, serverTLS)
		}
		say := func(text string) { _, _ = io.WriteString(conn, text+"\r\n") }
		say(firstOf(s.greeting, "220 mail.example ESMTP"))
		reader := bufio.NewReader(conn)
		data := false
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				return
			}
			line = strings.TrimSuffix(line, "\r\n")
			if encrypted {
				lines = append(lines, line)
			} else {
				lines = append(lines, "plain: "+line)
			}
			if data {
				if line == "." {
					data = false
					say(firstOf(s.replies["."], "250 OK"))
				}
				continue
			}
			scripted := ""
			for start, reply := range s.replies {
				if strings.HasPrefix(line, start) {
					scripted = reply
				}
			}
			switch {
			case scripted != "":
				say(scripted)
			case strings.HasPrefix(line, "EHLO"):
				say("250-mail.example")
				if s.auth != "" && encrypted {
					say("250-AUTH " + s.auth)
				}
				say("250 8BITMIME")
			case line == "STARTTLS" && !s.noTLS:
				say("220 Go ahead")
				conn = tls.Server(conn, serverTLS)
				reader = bufio.NewReader(conn)
				encrypted = true
			case line == "STARTTLS":
				say("454 TLS not available")
			case strings.HasPrefix(line, "AUTH PLAIN "):
				say("235 OK")
			case strings.HasPrefix(line, "AUTH "):
				say("334 " + base64.StdEncoding.EncodeToString([]byte("<1896.697170952@mail.example>")))
			case line == "DATA":
				data = true
				say("354 Go ahead")
			case line == "QUIT":
				say("221 Bye")
				return
			default:
				say("250 OK")
			}
		}
	}()
	return listener.Addr().(*net.TCPAddr).Port, result
}

func firstOf(text, otherwise string) string {
	if text != "" {
		return text
	}
	return otherwise
}

func letter(port int, secure bool) Mail {
	return Mail{Host: "127.0.0.1", Port: port, Secure: secure, From: "Uptime <uptime@example.org>", To: "a@example.org, Büro <b@example.org>", Subject: "🔴 Störung", Text: "Erste Zeile\n.Punkt = Anfang\n" + strings.Repeat("ä", 100)}
}

func contains(lines []string, line string) bool {
	for _, l := range lines {
		if l == line {
			return true
		}
	}
	return false
}

func TestMailOverSTARTTLS(t *testing.T) {
	port, result := mailServer{auth: "PLAIN LOGIN"}.run(t)
	m := letter(port, false)
	m.Username, m.Password = "user", mailPassword
	if err := SendMail(m); err != nil {
		t.Fatal(mailFailureReason(err))
	}
	lines := <-result
	for _, line := range lines {
		if rest, plain := strings.CutPrefix(line, "plain: "); plain && !strings.HasPrefix(rest, "EHLO ") && rest != "STARTTLS" {
			t.Errorf("not encrypted: %s", rest)
		}
	}
	for _, want := range []string{
		"AUTH PLAIN " + base64.StdEncoding.EncodeToString([]byte("\x00user\x00"+mailPassword)),
		"MAIL FROM:<uptime@example.org>", "RCPT TO:<a@example.org>", "RCPT TO:<b@example.org>", "QUIT",
	} {
		if !contains(lines, want) {
			t.Errorf("missing %s", want)
		}
	}

	start, end := 0, 0
	for i, line := range lines {
		switch line {
		case "DATA":
			start = i + 1
		case ".":
			end = i
		}
	}
	var raw strings.Builder
	for _, line := range lines[start:end] {
		if len(line) > 76+2 {
			t.Errorf("long line: %s", line)
		}
		raw.WriteString(strings.TrimPrefix(line, ".") + "\r\n")
	}
	parsed, err := mail.ReadMessage(strings.NewReader(raw.String()))
	if err != nil {
		t.Fatal(err)
	}
	subject, err := new(mime.WordDecoder).DecodeHeader(parsed.Header.Get("Subject"))
	if err != nil || subject != m.Subject {
		t.Errorf("subject %q, %v", subject, err)
	}
	if to, err := parsed.Header.AddressList("To"); err != nil || len(to) != 2 || to[1].Name != "Büro" {
		t.Errorf("to %v, %v", to, err)
	}
	text, err := io.ReadAll(quotedprintable.NewReader(parsed.Body))
	if got := strings.ReplaceAll(string(text), "\r\n", "\n"); err != nil || strings.TrimSuffix(got, "\n") != m.Text {
		t.Errorf("text %q, %v", got, err)
	}
}

func TestMailLogin(t *testing.T) {
	for methods, want := range map[string]string{
		"PLAIN":          "AUTH PLAIN ",
		"LOGIN":          "AUTH LOGIN",
		"CRAM-MD5":       "AUTH CRAM-MD5",
		"CRAM-MD5 PLAIN": "AUTH PLAIN ",
	} {
		port, result := mailServer{secure: true, auth: methods, replies: map[string]string{
			base64.StdEncoding.EncodeToString([]byte("user")):       "334 UGFzc3dvcmQ6",
			base64.StdEncoding.EncodeToString([]byte(mailPassword)): "235 OK",
		}}.run(t)
		m := letter(port, true)
		m.Username, m.Password = "user", mailPassword
		if err := SendMail(m); err != nil {
			t.Errorf("%s: %s", methods, mailFailureReason(err))
		}
		found := false
		for _, line := range <-result {
			found = found || strings.HasPrefix(line, want)
			if strings.HasPrefix(line, "plain: ") {
				t.Errorf("%s: not encrypted: %s", methods, line)
			}
		}
		if !found {
			t.Errorf("%s: no %s", methods, want)
		}
	}
}

func TestMailFailures(t *testing.T) {
	requestTimeout = 300 * time.Millisecond
	defer func() { requestTimeout = 10 * time.Second }()
	for name, c := range map[string]struct {
		server    mailServer
		login     bool
		want      string
		permanent bool
	}{
		"wrong password":     {mailServer{secure: true, auth: "PLAIN", replies: map[string]string{"AUTH": "535 Login mit " + mailPassword + " abgelehnt"}}, true, "Anmeldung am Mailserver abgelehnt (SMTP 535)", true},
		"unknown recipients": {mailServer{secure: true, replies: map[string]string{"RCPT": "550 rejected"}}, false, "Absender oder Empfänger abgelehnt (SMTP 550)", true},
		"mailbox busy":       {mailServer{secure: true, replies: map[string]string{"RCPT": "452 busy"}}, false, "Absender oder Empfänger abgelehnt (SMTP 452)", false},
		"message refused":    {mailServer{secure: true, replies: map[string]string{".": "554 spam"}}, false, "Nachricht abgelehnt (SMTP 554)", true},
		"no encryption":      {mailServer{noTLS: true}, true, "TLS-Verbindung zum Mailserver fehlgeschlagen (SMTP 454)", false},
		"no mail server":     {mailServer{secure: true, greeting: "SSH-2.0-OpenSSH"}, false, "Mailserver antwortet nicht wie erwartet", false},
	} {
		t.Run(name, func(t *testing.T) {
			port, result := c.server.run(t)
			f := newFixture(t, Options{})
			config := email
			config.Host, config.Port, config.Secure = "127.0.0.1", int64(port), c.server.secure
			if !c.login {
				config.Username, config.Password = "", ""
			}
			channel := f.add(config)
			if got := f.test(channel, message); got != "E-Mail nicht zugestellt: "+c.want {
				t.Errorf("got %q", got)
			}
			for _, line := range <-result {
				if strings.HasPrefix(line, "plain: AUTH") || strings.HasPrefix(line, "plain: MAIL") {
					t.Errorf("not encrypted: %s", line)
				}
			}
		})
	}

	t.Run("a refused recipient is shown when the others got it", func(t *testing.T) {
		server := mailServer{secure: true, replies: map[string]string{"RCPT TO:<b@": "550 unknown"}}
		port, result := server.run(t)
		f := newFixture(t, Options{})
		config := email
		config.Host, config.Port, config.Secure, config.Username, config.Password = "127.0.0.1", int64(port), true, "", ""
		config.To = "a@example.org, b@example.org"
		channel := f.add(config)
		want := "E-Mail an b@example.org abgelehnt (SMTP 550), an die übrigen Empfänger zugestellt"
		if got := f.test(channel, message); got != want || f.lastError(channel) != want {
			t.Errorf("got %q", got)
		}
		if lines := <-result; !slices.Contains(lines, "DATA") {
			t.Errorf("not sent: %q", lines)
		}
	})

	t.Run("a server that never answers", func(t *testing.T) {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer listener.Close()
		err = SendMail(letter(listener.Addr().(*net.TCPAddr).Port, true))
		if got := mailFailureReason(err); !strings.HasPrefix(got, "Zeitüberschreitung") {
			t.Errorf("got %q", got)
		}
	})

	t.Run("nobody there", func(t *testing.T) {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		port := listener.Addr().(*net.TCPAddr).Port
		_ = listener.Close()
		if got := mailFailureReason(SendMail(letter(port, false))); got != "Verbindung abgelehnt" {
			t.Errorf("got %q", got)
		}
	})
}

func TestParseAddresses(t *testing.T) {
	for text, want := range map[string]string{
		"a@example.com":                    "a@example.com",
		"Name <a@example.com>":             `"Name" <a@example.com>`,
		"a@example.com; b@example.com":     "a@example.com,\r\n b@example.com",
		`"Muster, Alex" <a@example.com>`:   `"Muster, Alex" <a@example.com>`,
		"a@bücher.example":                 "a@xn--bcher-kva.example",
		"kein Empfänger":                   "",
		"a@example.com (Kommentar, hier),": "a@example.com",
	} {
		if got := joinAddresses(parseAddresses(text)); got != want {
			t.Errorf("%s: got %q", text, got)
		}
	}
}
