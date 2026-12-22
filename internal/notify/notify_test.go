package notify

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
	"unicode/utf8"

	"pk95uptime/internal/channels"
	"pk95uptime/internal/format"
	"pk95uptime/internal/loop"
	"pk95uptime/internal/model"
	"pk95uptime/internal/monitors"
	"pk95uptime/internal/state"
	"pk95uptime/internal/store"
)

const (
	botToken     = "123456789:AAEhBOsecretsecretsecretsecretXYZ"
	discordURL   = "https://discord.com/api/webhooks/1234567890/discordSecretTokenValue123456"
	slackURL     = "https://hooks.slack.com/services/T000/B000/slackSecretTokenValue123456"
	mailPassword = "smtp-passwort-geheim"
)

var (
	telegram = model.ChannelConfig{Type: "telegram", BotToken: botToken, ChatID: "42"}
	discord  = model.ChannelConfig{Type: "discord", WebhookURL: discordURL}
	slack    = model.ChannelConfig{Type: "slack", WebhookURL: slackURL}
	email    = model.ChannelConfig{Type: "email", Host: "smtp.example.org", Port: 587, Username: "user", Password: mailPassword, From: "a@example.org", To: "b@example.org"}
	message  = Message{Text: "Hallo <b>& Welt</b>", Subject: "Betreff"}
)

type answer struct {
	status int
	body   string
	err    error
}

type received struct {
	url  string
	body map[string]any
}

// endpoint stands in for the services: it records every request and answers from its script, then 200.
type endpoint struct {
	mu       sync.Mutex
	script   []answer
	received []received
}

func (e *endpoint) RoundTrip(req *http.Request) (*http.Response, error) {
	raw, err := io.ReadAll(req.Body)
	if err != nil {
		return nil, err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	got := received{url: req.URL.String()}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &got.body); err != nil {
			return nil, err
		}
	}
	e.received = append(e.received, got)
	next := answer{status: 200, body: "{}"}
	if len(e.script) > 0 {
		next, e.script = e.script[0], e.script[1:]
	}
	if next.err != nil {
		return nil, next.err
	}
	return &http.Response{StatusCode: next.status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(next.body)), Request: req}, nil
}

type fixture struct {
	*Notifier
	*endpoint
	t       *testing.T
	db      *store.DB
	store   *channels.Store
	monitor string
}

func newFixture(t *testing.T, options Options, script ...answer) *fixture {
	t.Helper()
	db, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	f := reopen(t, db, options, &endpoint{script: script})
	row, err := monitors.NewStore(db).Create(model.MonitorInput{Name: "Website", IntervalSeconds: 60, TimeoutSeconds: 5, RetryIntervalSeconds: 5,
		Config: model.MonitorConfig{Type: "tcp", Host: "example.com", Port: 443}}, f.now())
	if err != nil {
		t.Fatal(err)
	}
	f.monitor = row.ID
	return f
}

// reopen is a new start on the same database.
func reopen(t *testing.T, db *store.DB, options Options, e *endpoint) *fixture {
	if options.Deps.HTTP == nil {
		options.Deps.HTTP = e
	}
	list := channels.NewStore(db)
	f := &fixture{New(loop.New(), db, list, func() int64 { return time.Now().UnixMilli() }, options), e, t, db, list, ""}
	t.Cleanup(func() { f.loop.Do(func() { f.Drain(time.Second) }) })
	return f
}

func (f *fixture) add(config model.ChannelConfig) channels.Stored {
	f.t.Helper()
	created, err := f.store.Create(model.ChannelInput{Name: "Kanal", Enabled: true, Config: config}, 1)
	if err != nil {
		f.t.Fatal(err)
	}
	channel, err := f.store.GetStored(created.ID)
	if err != nil {
		f.t.Fatal(err)
	}
	return *channel
}

var down = Alert{Kind: state.AlertDown, Name: "Website", Message: "Statuscode 503"}

func (f *fixture) dispatch(channel channels.Stored, alert Alert) {
	f.loop.Do(func() { f.Dispatch([]channels.Stored{channel}, f.monitor, alert, f.now()) })
}

func (f *fixture) exec(query string, args ...any) {
	f.t.Helper()
	f.loop.Do(func() {
		if err := f.db.Run(query, args...); err != nil {
			f.t.Fatal(err)
		}
	})
}

func (f *fixture) waiting() (n int) {
	f.t.Helper()
	f.loop.Do(func() {
		if err := f.db.QueryRow("SELECT COUNT(*) FROM outbox").Scan(&n); err != nil {
			f.t.Fatal(err)
		}
	})
	return n
}

func (f *fixture) texts() (list []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, got := range f.received {
		text, _ := got.body["text"].(string)
		list = append(list, text)
	}
	return list
}

func (f *fixture) test(channel channels.Stored, message Message) (text string) {
	f.loop.Do(func() { text = f.SendTest(channel, message) })
	return text
}

func (f *fixture) get(channel channels.Stored) (c model.Channel) {
	f.t.Helper()
	f.loop.Do(func() {
		got, err := f.store.Get(channel.ID)
		if err != nil {
			f.t.Fatal(err)
		}
		c = *got
	})
	return c
}

func (f *fixture) lastError(channel channels.Stored) string {
	f.t.Helper()
	if text := f.get(channel).LastError; text != nil {
		return *text
	}
	return ""
}

func TestSenders(t *testing.T) {
	for _, c := range []struct {
		name    string
		config  model.ChannelConfig
		message Message
		url     string
		body    map[string]any
	}{
		{"telegram", telegram, message, "https://api.telegram.org/bot" + botToken + "/sendMessage",
			map[string]any{"chat_id": "42", "text": "Hallo &lt;b&gt;&amp; Welt&lt;/b&gt;", "parse_mode": "HTML", "disable_web_page_preview": true}},
		{"discord mentions nobody", discord, Message{Text: "@everyone kaputt"}, discordURL,
			map[string]any{"content": "@everyone kaputt", "allowed_mentions": map[string]any{"parse": []any{}}}},
		{"slack", slack, Message{Text: "<!channel> a & b"}, slackURL, map[string]any{"text": "&lt;!channel&gt; a &amp; b"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newFixture(t, Options{})
			channel := f.add(c.config)
			if text := f.test(channel, c.message); text != "" {
				t.Fatal(text)
			}
			if len(f.received) != 1 || f.received[0].url != c.url || !reflect.DeepEqual(f.received[0].body, c.body) {
				t.Errorf("got %+v", f.received)
			}
			if got := f.get(channel); got.LastSuccessAt == nil || got.LastError != nil {
				t.Errorf("got %+v", got)
			}
		})
	}

	t.Run("email", func(t *testing.T) {
		var sent []Mail
		f := newFixture(t, Options{Deps: Deps{SendMail: func(m Mail) error { sent = append(sent, m); return nil }}})
		if text := f.test(f.add(email), Message{Text: "Text", Subject: "Betreff\r\nBcc: boese@example.org"}); text != "" {
			t.Fatal(text)
		}
		want := Mail{Host: "smtp.example.org", Port: 587, Username: "user", Password: mailPassword, From: "a@example.org", To: "b@example.org", Subject: "Betreff Bcc: boese@example.org", Text: "Text"}
		if len(sent) != 1 || sent[0] != want {
			t.Errorf("got %+v", sent)
		}
	})
}

func TestWebhookURLs(t *testing.T) {
	for _, good := range []string{discordURL, "https://discordapp.com/api/webhooks/1/x"} {
		if !IsDiscordWebhook(good) {
			t.Errorf("refused %s", good)
		}
	}
	for _, bad := range []string{
		"http://discord.com/api/webhooks/1/x",
		"https://evil.example/api/webhooks/1/x",
		"https://discord.com.evil.example/api/webhooks/1/x",
		"https://discord.com@evil.example/api/webhooks/1/x",
		"https://user:pass@discord.com/api/webhooks/1/x",
		"https://discord.com/other/1/x",
		"https://discord.com/api/webhooks/",
		"https://discord.com:8443/api/webhooks/1/x",
		"kein url",
	} {
		if IsDiscordWebhook(bad) {
			t.Errorf("accepted %s", bad)
		}
	}
	if !IsSlackWebhook(slackURL) || IsSlackWebhook("https://hooks.slack.com.evil.example/services/x") || IsSlackWebhook("http://hooks.slack.com/services/x") {
		t.Error("slack")
	}
}

func status(codes ...int) (script []answer) {
	for _, code := range codes {
		script = append(script, answer{status: code})
	}
	return script
}

func repeat(code, n int) []answer { return status(slices.Repeat([]int{code}, n)...) }

func TestDelivery(t *testing.T) {
	for _, c := range []struct {
		name      string
		script    []answer
		wait      time.Duration
		attempts  int
		lastError string
	}{
		{"delivered at once", nil, time.Minute, 1, ""},
		{"retried quickly at first", status(500, 502), time.Minute, 3, ""},
		{"429 is retried", status(429), time.Minute, 2, ""},
		{"a definite no is not retried", status(401), time.Hour, 1, "Telegram antwortet mit HTTP 401"},
		// 2 s, 8 s, 30 s, 2, 5, 15 and 30 min, then every hour.
		{"retried for hours", repeat(500, 12), 6 * time.Hour, 13, ""},
		{"given up after a day", repeat(500, 100), 30 * time.Hour, 32, "Telegram antwortet mit HTTP 500. Nach 24 Stunden aufgegeben."},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := newFixture(t, Options{}, c.script...)
				channel := f.add(telegram)
				f.dispatch(channel, down)
				time.Sleep(c.wait)
				synctest.Wait()
				if len(f.received) != c.attempts || f.lastError(channel) != c.lastError {
					t.Errorf("%d attempts, error %q", len(f.received), f.lastError(channel))
				}
				if got := f.get(channel); (got.LastSuccessAt != nil) != (c.lastError == "") {
					t.Errorf("got %+v", got)
				}
				if f.waiting() != 0 {
					t.Error("still waiting")
				}
			})
		})
	}

	t.Run("a failure says when the next attempt is", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t, Options{}, status(500)...)
			channel := f.add(telegram)
			f.dispatch(channel, down)
			synctest.Wait()
			want := "Telegram antwortet mit HTTP 500. Neuer Versuch " + format.Moment(time.Now().Add(2*time.Second).UnixMilli()) + "."
			if f.lastError(channel) != want || f.waiting() != 1 {
				t.Errorf("got %q", f.lastError(channel))
			}
		})
	})

	t.Run("a late message says when it happened", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t, Options{}, repeat(500, 8)...)
			channel := f.add(telegram)
			at := time.Now().UnixMilli()
			f.dispatch(channel, Alert{Kind: state.AlertRecovered, Name: "Website", DurationMs: 60_000})
			time.Sleep(3 * time.Hour)
			synctest.Wait()
			texts := f.texts()
			if texts[0] != "🟢 Website ist wieder erreichbar, Ausfalldauer 1 Min." ||
				texts[len(texts)-1] != "🟢 Website ist wieder erreichbar, Ausfalldauer 1 Min. (gemeldet "+format.Moment(at)+", verspätet zugestellt)" {
				t.Errorf("got %q", texts)
			}
		})
	})

	t.Run("a late outage that is over does not read as if it went on", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t, Options{}, repeat(500, 4)...)
			channel := f.add(telegram)
			at := time.Now().UnixMilli()
			f.exec("INSERT INTO incidents (id, monitor_id, started_at, cause) VALUES ('i1', ?, ?, 'Statuscode 503')", f.monitor, at)
			f.dispatch(channel, down)
			time.Sleep(30 * time.Second)
			if synctest.Wait(); len(f.texts()) != 3 {
				t.Fatalf("got %q", f.texts())
			}
			// Still down after three attempts: it says when, but not that it is over.
			f.exec("UPDATE outbox SET next_at = 0")
			f.loop.Do(func() { f.Retry(channel.ID) })
			synctest.Wait()
			still := "🔴 Website ist ausgefallen: Statuscode 503 (gemeldet " + format.Moment(at) + ", verspätet zugestellt)"
			if texts := f.texts(); texts[3] != still {
				t.Errorf("got %q", texts[3])
			}
			// It recovers while the outage still waits; the news of the recovery waits behind it.
			ended := time.Now().UnixMilli()
			f.exec("UPDATE incidents SET resolved_at = ?", ended)
			f.dispatch(channel, Alert{Kind: state.AlertRecovered, Name: "Website", DurationMs: 120_000})
			time.Sleep(time.Hour)
			synctest.Wait()
			texts := f.texts()
			want := []string{
				"🔴 Website war ausgefallen: Statuscode 503 (gemeldet " + format.Moment(at) + ", verspätet zugestellt). Der Ausfall ist inzwischen vorbei.",
				"🟢 Website ist wieder erreichbar, Ausfalldauer 2 Min. (gemeldet " + format.Moment(ended) + ", verspätet zugestellt)",
			}
			if !reflect.DeepEqual(texts[4:], want) {
				t.Errorf("got %q", texts[4:])
			}
		})
	})

	t.Run("messages to one channel keep their order", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t, Options{}, repeat(500, 5)...)
			channel := f.add(telegram)
			f.dispatch(channel, Alert{Kind: state.AlertDown, Name: "eins", Message: "x"})
			f.dispatch(channel, Alert{Kind: state.AlertRecovered, Name: "zwei"})
			time.Sleep(time.Hour)
			synctest.Wait()
			var order []string
			for _, text := range f.texts() {
				order = append(order, strings.Fields(text)[1])
			}
			if !reflect.DeepEqual(order, []string{"eins", "eins", "eins", "eins", "eins", "eins", "zwei"}) {
				t.Errorf("got %v", order)
			}
		})
	})

	t.Run("one channel does not hold up another", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t, Options{}, status(500)...)
			broken, working := f.add(telegram), f.add(discord)
			f.dispatch(broken, down)
			synctest.Wait()
			f.dispatch(working, down)
			synctest.Wait()
			if f.get(working).LastSuccessAt == nil {
				t.Error("waits for the other channel")
			}
		})
	})

	t.Run("survives a restart", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t, Options{}, repeat(500, 3)...)
			channel := f.add(telegram)
			at := time.Now().UnixMilli()
			f.dispatch(channel, down)
			f.dispatch(channel, Alert{Kind: state.AlertRecovered, Name: "Website", DurationMs: 60_000})
			time.Sleep(20 * time.Second)
			synctest.Wait()
			f.loop.Do(func() { f.Drain(5 * time.Second) })
			if len(f.received) != 3 || f.waiting() != 2 {
				t.Fatalf("%d attempts, %d waiting", len(f.received), f.waiting())
			}
			time.Sleep(10 * time.Minute) // stopped meanwhile
			f.exec("INSERT INTO incidents (id, monitor_id, started_at, resolved_at, cause) VALUES ('i1', ?, ?, ?, 'x')", f.monitor, at, at+1)
			next := reopen(t, f.db, Options{}, &endpoint{})
			next.monitor = f.monitor
			var err error
			next.loop.Do(func() { err = next.Start() })
			synctest.Wait()
			want := []string{
				"🔴 Website war ausgefallen: Statuscode 503 (gemeldet " + format.Moment(at) + ", verspätet zugestellt). Der Ausfall ist inzwischen vorbei.",
				"🟢 Website ist wieder erreichbar, Ausfalldauer 1 Min. (gemeldet " + format.Moment(at) + ", verspätet zugestellt)",
			}
			if err != nil || !reflect.DeepEqual(next.texts(), want) || next.waiting() != 0 {
				t.Errorf("got %q, %v", next.texts(), err)
			}
		})
	})

	t.Run("a clock set back holds nothing for longer than an hour", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t, Options{}, status(500)...)
			channel := f.add(telegram)
			f.dispatch(channel, down)
			synctest.Wait()
			f.exec("UPDATE outbox SET next_at = next_at + ?", (48 * time.Hour).Milliseconds())
			f.loop.Do(func() { f.wake(channel.ID) })
			time.Sleep(time.Minute)
			if synctest.Wait(); len(f.received) != 2 || f.waiting() != 0 {
				t.Errorf("%d attempts", len(f.received))
			}
		})
	})

	t.Run("a database that cannot record the outcome does not cause a flood", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t, Options{}, repeat(500, 100)...)
			channel := f.add(telegram)
			f.dispatch(channel, down)
			synctest.Wait()
			f.exec("CREATE TRIGGER stuck BEFORE UPDATE ON outbox BEGIN SELECT RAISE(FAIL, 'voll'); END")
			time.Sleep(time.Minute)
			if synctest.Wait(); len(f.received) != 2 {
				t.Errorf("%d attempts", len(f.received))
			}
		})
	})

	t.Run("corrected settings are tried at once", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t, Options{}, repeat(500, 5)...)
			channel := f.add(telegram)
			f.dispatch(channel, down)
			time.Sleep(3 * time.Minute)
			synctest.Wait()
			if len(f.received) != 5 {
				t.Fatalf("%d attempts", len(f.received))
			}
			f.loop.Do(func() { f.Retry(channel.ID) })
			synctest.Wait()
			if len(f.received) != 6 || f.waiting() != 0 {
				t.Errorf("%d attempts", len(f.received))
			}
		})
	})

	t.Run("a channel switched off or deleted drops its messages", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t, Options{}, repeat(500, 10)...)
			off, gone := f.add(telegram), f.add(slack)
			f.dispatch(off, down)
			f.dispatch(gone, down)
			synctest.Wait()
			f.exec("UPDATE channels SET enabled = 0 WHERE id = ?", off.ID)
			f.exec("DELETE FROM channels WHERE id = ?", gone.ID)
			time.Sleep(time.Minute)
			synctest.Wait()
			if len(f.received) != 2 || f.waiting() != 0 {
				t.Errorf("%d attempts, %d waiting", len(f.received), f.waiting())
			}
		})
	})

	t.Run("the queue of a channel is bounded", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t, Options{})
			channel := f.add(telegram)
			f.loop.Do(func() {
				for range maxQueuedPerChannel + 1 {
					f.Dispatch([]channels.Stored{channel}, f.monitor, down, f.now())
				}
			})
			synctest.Wait()
			if len(f.received) != maxQueuedPerChannel {
				t.Errorf("sent %d", len(f.received))
			}
		})
	})

	t.Run("a later success clears the error", func(t *testing.T) {
		f := newFixture(t, Options{}, status(401)...)
		channel := f.add(telegram)
		if f.test(channel, message) == "" || f.lastError(channel) == "" {
			t.Error("no error")
		}
		if f.test(channel, message) != "" || f.lastError(channel) != "" {
			t.Error("the error stays")
		}
	})

	t.Run("drain ends the retries and keeps what is left", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFixture(t, Options{}, status(500, 500)...)
			channel := f.add(telegram)
			f.dispatch(channel, down)
			synctest.Wait()
			f.loop.Do(func() { f.Drain(5 * time.Second) })
			time.Sleep(time.Hour)
			synctest.Wait()
			if len(f.received) != 1 || f.lastError(channel) == "" || f.waiting() != 1 {
				t.Errorf("%d attempts, error %q", len(f.received), f.lastError(channel))
			}
		})
	})

	t.Run("offline sends nothing", func(t *testing.T) {
		f := newFixture(t, Options{Offline: "Nicht gesendet"})
		channel := f.add(telegram)
		if got := f.test(channel, message); got != "Nicht gesendet" || f.lastError(channel) != got || len(f.received) != 0 {
			t.Errorf("got %q, %d requests", got, len(f.received))
		}
	})
}

func TestNetworkFailures(t *testing.T) {
	for _, c := range []struct {
		err  error
		text string
	}{
		{syscall.ECONNREFUSED, "Verbindung abgelehnt"},
		{syscall.ECONNRESET, "Verbindung vom Gegenüber zurückgesetzt"},
		{syscall.EHOSTUNREACH, "Host nicht erreichbar"},
		{syscall.ENOBUFS, "Netzwerkfehler (ENOBUFS)"},
		{context.DeadlineExceeded, "Zeitüberschreitung"},
		{io.EOF, "Verbindung unerwartet geschlossen"},
		{errors.New("something odd happened to " + botToken), "Netzwerkfehler"},
	} {
		f := newFixture(t, Options{}, answer{err: c.err})
		channel := f.add(telegram)
		if got := f.test(channel, message); got != "Telegram nicht erreichbar: "+c.text || f.lastError(channel) != got {
			t.Errorf("%v: got %q", c.err, got)
		}
	}
}

func TestRedirectIsNotFollowed(t *testing.T) {
	followed := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		followed = followed || r.URL.Path == "/anderswo"
		http.Redirect(w, r, "/anderswo", http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	target, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	f := newFixture(t, Options{Deps: Deps{HTTP: rewrite{target}}})
	if got := f.test(f.add(telegram), message); got != "Telegram nicht erreichbar: Unerwartete Weiterleitung" || followed {
		t.Errorf("got %q, followed %v", got, followed)
	}
}

// rewrite sends the real request to another host.
type rewrite struct{ to *url.URL }

func (r rewrite) RoundTrip(req *http.Request) (*http.Response, error) {
	req = req.Clone(req.Context())
	req.URL.Scheme, req.URL.Host = r.to.Scheme, r.to.Host
	return http.DefaultTransport.RoundTrip(req)
}

func TestSecretsNeverLeave(t *testing.T) {
	for _, c := range []struct {
		config model.ChannelConfig
		body   string
		hidden []string
	}{
		{telegram, "Fehler bei https://api.telegram.org/bot" + botToken + "/sendMessage, Token " + botToken, []string{"AAEhBOsecret"}},
		{discord, "Unbekannter Webhook " + discordURL + " (discordSecretTokenValue123456)", []string{"discordSecret", "webhooks/1234567890"}},
		{slack, "invalid " + slackURL, []string{"slackSecret"}},
	} {
		f := newFixture(t, Options{}, answer{status: 403, body: c.body})
		channel := f.add(c.config)
		got := f.test(channel, message)
		if !strings.Contains(got, "HTTP 403") || f.lastError(channel) != got {
			t.Errorf("%s: got %q", c.config.Type, got)
		}
		for _, hidden := range c.hidden {
			if strings.Contains(got, hidden) {
				t.Errorf("%s: got %q", c.config.Type, got)
			}
		}
	}

	t.Run("unexpected failures", func(t *testing.T) {
		f := newFixture(t, Options{Deps: Deps{SendMail: func(Mail) error { panic("kaputt, Passwort " + mailPassword) }}})
		channel := f.add(email)
		if got := f.test(channel, message); got != "Versand fehlgeschlagen, Details stehen im Server-Log" || f.lastError(channel) != got {
			t.Errorf("got %q", got)
		}
		if got := f.test(channel, message); got == "" {
			t.Error("a crash left the notifier unusable")
		}
	})

	t.Run("scrub", func(t *testing.T) {
		const secret = "a b/c+d"
		if got := scrub("x "+url.PathEscape(secret)+" a%20b%2Fc%2Bd y", []string{secret}); strings.Contains(got, "a%20b%2Fc%2Bd") {
			t.Error(got)
		}
		for _, text := range []string{"bot" + botToken, "siehe " + discordURL, "siehe " + slackURL} {
			if got := scrub(text, nil); regexp.MustCompile(`(?i)secret`).MatchString(got) {
				t.Error(got)
			}
		}
		if got := scrub(strings.Repeat("x", 5000), nil); utf8.RuneCountInString(got) > 300 {
			t.Error(utf8.RuneCountInString(got))
		}
	})
}

func TestAlertTexts(t *testing.T) {
	row := func(name string, config model.MonitorConfig) *monitors.Row {
		raw, err := json.Marshal(config)
		if err != nil {
			t.Fatal(err)
		}
		return &monitors.Row{Name: name, Config: string(raw)}
	}
	site := row("Website", model.MonitorConfig{Type: "http", URL: "https://example.com/x", Method: "GET"})
	for _, c := range []struct {
		row   *monitors.Row
		alert state.Alert
		want  string
	}{
		{site, state.Alert{Kind: state.AlertDown, Message: "Statuscode 503"}, "🔴 Website ist ausgefallen: Statuscode 503"},
		{site, state.Alert{Kind: state.AlertRecovered, DurationMs: 12 * 60_000}, "🟢 Website ist wieder erreichbar, Ausfalldauer 12 Min."},
		{site, state.Alert{Kind: state.AlertCertExpiring, DaysLeft: model.Ptr[int64](14)}, "🟠 Zertifikat von example.com läuft in 14 Tagen ab"},
		{row("Z", model.MonitorConfig{Type: "certificate", Host: "cert.example", Port: 443}), state.Alert{Kind: state.AlertCertExpiring, DaysLeft: model.Ptr[int64](1)}, "🟠 Zertifikat von cert.example läuft in 1 Tag ab"},
		{site, state.Alert{Kind: state.AlertCertRenewed}, "🟢 Zertifikat von example.com wurde erneuert"},
	} {
		if got, err := AlertMessage(c.row, c.alert); err != nil || got.Text != c.want {
			t.Errorf("got %q, %v; want %q", got.Text, err, c.want)
		}
	}
	got, err := AlertMessage(row("Name\r\nBcc: x@y", model.MonitorConfig{Type: "tcp"}), state.Alert{Kind: state.AlertDown, Message: "kaputt"})
	if err != nil || strings.ContainsAny(got.Subject, "\r\n") {
		t.Errorf("got %q, %v", got.Subject, err)
	}
}
