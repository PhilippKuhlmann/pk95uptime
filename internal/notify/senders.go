package notify

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"pk95uptime/internal/checks"
	"pk95uptime/internal/format"
	"pk95uptime/internal/js"
	"pk95uptime/internal/model"
	"pk95uptime/internal/weburl"
)

// requestTimeout bounds one request, and one step of a mail delivery. Shortened in tests.
var requestTimeout = 10 * time.Second

// Deps are the ways out of the app, replaced in tests and cut off in the demo.
type Deps struct {
	HTTP     http.RoundTripper
	SendMail func(Mail) error
}

// NewTransport is for requests to services the operator configured: no proxy from the environment,
// and no idle connections between messages that are hours apart.
func NewTransport() *http.Transport {
	return &http.Transport{
		TLSClientConfig:   &tls.Config{RootCAs: checks.Roots()},
		ForceAttemptHTTP2: true,
		DisableKeepAlives: true,
	}
}

// DeliveryError carries a German text for the user. Permanent means another attempt cannot help,
// e.g. a rejected token.
type DeliveryError struct {
	Message   string
	Permanent bool
}

func (e *DeliveryError) Error() string { return e.Message }

var htmlEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")

var lineBreaks = regexp.MustCompile(`[\r\n\x{2028}\x{2029}]+`)

// stripLineBreaks keeps a value from injecting additional mail headers.
func stripLineBreaks(text string) string {
	return js.Trim(lineBreaks.ReplaceAllLiteralString(text, " "))
}

func isWebhookURL(raw string, hosts []string, pathPrefix string) bool {
	u, err := weburl.Parse(raw)
	if err != nil {
		return false
	}
	return u.Protocol() == "https:" && slices.Contains(hosts, u.Hostname()) && u.Port() == "" && u.WithoutCredentials() == u.Href() &&
		strings.HasPrefix(u.Pathname(), pathPrefix) && len(u.Pathname()) > len(pathPrefix)
}

func IsDiscordWebhook(raw string) bool {
	return isWebhookURL(raw, []string{"discord.com", "discordapp.com"}, "/api/webhooks/")
}

func IsSlackWebhook(raw string) bool { return isWebhookURL(raw, []string{"hooks.slack.com"}, "/") }

var errRedirect = errors.New("unexpected redirect")

// failureReason says in short German why a request never got an answer. The raw message stays out: it
// reads "dial tcp 192.0.2.1:443: connection refused" at best and can quote the URL at worst.
func failureReason(err error) string {
	var errno syscall.Errno
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "Zeitüberschreitung"
	case errors.Is(err, errRedirect):
		return "Unerwartete Weiterleitung"
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return "Verbindung unerwartet geschlossen"
	}
	if known := checks.ErrorText(err); known != "" {
		return known
	}
	if errors.As(err, &errno) && unix.ErrnoName(errno) != "" {
		return "Netzwerkfehler (" + unix.ErrnoName(errno) + ")"
	}
	return "Netzwerkfehler"
}

var redirectCodes = []int{301, 302, 303, 307, 308}

// request sends one request and reads at most limit bytes of the answer. A redirect is an error: a
// webhook URL is a credential and must never be replayed to another address.
func (d Deps) request(method, url string, body []byte, limit int64) (status int, answer []byte, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, url, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("User-Agent", "PK95-Uptime")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := http.Client{Transport: d.HTTP, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	if slices.Contains(redirectCodes, res.StatusCode) {
		return 0, nil, errRedirect
	}
	// The status decides; a body that breaks off is used as far as it came.
	answer, _ = io.ReadAll(io.LimitReader(res.Body, limit))
	return res.StatusCode, answer, nil
}

func (d Deps) postJSON(label, url string, body any) error {
	raw, err := js.JSON(body)
	if err != nil {
		return err
	}
	status, answer, err := d.request("POST", url, raw, 4096)
	if err != nil {
		return &DeliveryError{label + " nicht erreichbar: " + failureReason(err), false}
	}
	if status >= 200 && status < 300 {
		return nil
	}
	message := fmt.Sprintf("%s antwortet mit HTTP %d", label, status)
	if detail := format.Clean(js.Cut(strings.ToValidUTF8(string(answer), "\uFFFD"), 500), 200); detail != "" {
		message += ": " + detail
	}
	return &DeliveryError{message, status >= 400 && status < 500 && status != 429}
}

type (
	telegramBody struct {
		ChatID                string `json:"chat_id"`
		Text                  string `json:"text"`
		ParseMode             string `json:"parse_mode"`
		DisableWebPagePreview bool   `json:"disable_web_page_preview"`
	}
	allowedMentions struct {
		Parse []string `json:"parse"`
	}
	discordBody struct {
		Content         string          `json:"content"`
		AllowedMentions allowedMentions `json:"allowed_mentions"`
	}
	slackBody struct {
		Text string `json:"text"`
	}
)

func (d Deps) send(config model.ChannelConfig, message Message) error {
	switch config.Type {
	case "telegram":
		return d.postJSON("Telegram", "https://api.telegram.org/bot"+config.BotToken+"/sendMessage", telegramBody{
			ChatID:                config.ChatID,
			Text:                  js.Cut(htmlEscaper.Replace(message.Text), 4096),
			ParseMode:             "HTML",
			DisableWebPagePreview: true,
		})
	case "discord":
		if !IsDiscordWebhook(config.WebhookURL) {
			return &DeliveryError{"Ungültige Discord-Webhook-URL", true}
		}
		return d.postJSON("Discord", config.WebhookURL, discordBody{js.Cut(message.Text, 2000), allowedMentions{[]string{}}})
	case "slack":
		if !IsSlackWebhook(config.WebhookURL) {
			return &DeliveryError{"Ungültige Slack-Webhook-URL", true}
		}
		return d.postJSON("Slack", config.WebhookURL, slackBody{htmlEscaper.Replace(message.Text)})
	}
	err := d.SendMail(Mail{
		Host:     config.Host,
		Port:     int(config.Port),
		Secure:   config.Secure,
		Username: config.Username,
		Password: config.Password,
		From:     stripLineBreaks(config.From),
		To:       stripLineBreaks(config.To),
		Subject:  stripLineBreaks(message.Subject),
		Text:     message.Text,
	})
	if err == nil {
		return nil
	}
	var partial *partialDelivery
	if errors.As(err, &partial) {
		return &DeliveryError{partial.Error(), true}
	}
	var mail *mailError
	// 5xx from the SMTP server is a definite no (bad login, unknown recipient).
	permanent := errors.As(err, &mail) && mail.response >= 500
	return &DeliveryError{"E-Mail nicht zugestellt: " + mailFailureReason(err), permanent}
}
