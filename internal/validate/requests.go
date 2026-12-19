package validate

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"

	"pk95uptime/internal/checks"
	"pk95uptime/internal/js"
	"pk95uptime/internal/model"
	"pk95uptime/internal/notify"
	"pk95uptime/internal/weburl"
)

func isHTTPURL(text string) bool {
	u, err := weburl.Parse(text)
	return err == nil && u.IsHTTP() && u.Hostname() != ""
}

var addressWithPort = regexp.MustCompile(`^(\d+\.\d+\.\d+\.\d+|\[[0-9a-fA-F:.]+\]):(\d{1,5})$`)

// isResolverAddress accepts an IP, optionally with a port ("192.0.2.1:5353", "[2001:db8::1]:5353").
func isResolverAddress(text string) bool {
	if js.IsIP(text) != 0 {
		return true
	}
	parts := addressWithPort.FindStringSubmatch(text)
	if parts == nil {
		return false
	}
	port, err := strconv.Atoi(parts[2])
	return err == nil && port <= 65535 && js.IsIP(strings.Trim(parts[1], "[]")) != 0
}

func noLineBreak(text string) bool { return !strings.ContainsAny(text, "\r\n") }

var (
	whole    = "Bitte eine ganze Zahl angeben"
	negative = "Der Wert darf nicht negativ sein"
)

func (o object) host() string {
	return o.text("host", "", trim, atLeast(1, "Bitte einen Host angeben"), atMost(253, "Hostname ist zu lang"),
		check(checks.IsValidHost, "Ungültiger Hostname oder ungültige IP-Adresse"))
}

func (o object) port() int64 {
	const bounds = "Der Port muss zwischen 1 und 65535 liegen"
	return o.number("port", 1, 65535, numberMessages{"Bitte einen Port angeben", "Der Port muss eine ganze Zahl sein", bounds, bounds})
}

func (o object) warnDays(key string) int64 {
	return o.number(key, 0, 365, numberMessages{"Bitte eine Anzahl Tage angeben", whole, negative, "Höchstens 365 Tage"})
}

func (o object) bounded(key, label string, low, high int64) int64 {
	return o.number(key, low, high, sameMessage(fmt.Sprintf("%s muss zwischen %d und %d liegen", label, low, high)))
}

func (o object) timeoutSeconds() int64 {
	return o.bounded("timeoutSeconds", "Die Zeitüberschreitung", 1, 60)
}

func (o object) name() string {
	return o.text("name", "", trim, atLeast(1, "Bitte einen Namen angeben"), maxChars(100))
}

func (o object) monitorConfig() model.MonitorConfig {
	c, kind := o.union("config", "Bitte einen gültigen Monitortyp wählen", "http", "tcp", "ping", "dns", "push", "certificate")
	config := model.MonitorConfig{Type: kind}
	switch kind {
	case "http":
		config.URL = c.text("url", "", trim, atMost(2048, "Die URL ist zu lang"), check(isHTTPURL, "Bitte eine gültige http- oder https-URL angeben"))
		config.Method = c.choice("method", "Bitte GET oder HEAD wählen", "GET", "HEAD")
		config.AcceptedStatus = c.text("acceptedStatus", "", trim, atMost(200, "Zu viele Statuscodes"),
			check(func(text string) bool { return checks.ParseAcceptedStatus(text) != nil }, "Beispiel für ein gültiges Format: 200-299,301"))
		config.Keyword = c.optional("keyword", trim, maxChars(500))
		config.KeywordInverted = c.optionalFlag("keywordInverted")
		config.FollowRedirects = c.flag("followRedirects")
		config.IgnoreTLSErrors = c.flag("ignoreTlsErrors")
		config.CertWarnDays = c.warnDays("certWarnDays")
	case "tcp":
		config.Host = c.host()
		config.Port = c.port()
	case "ping":
		config.Host = c.host()
	case "dns":
		config.Host = c.host()
		config.RecordType = c.choice("recordType", "Bitte einen Eintragstyp wählen", "A", "AAAA", "CNAME", "MX", "TXT", "NS")
		config.Expected = c.optional("expected", trim, maxChars(500))
		config.Resolver = c.optional("resolver", trim, maxChars(60), ifSet(check(isResolverAddress, "Bitte eine IP-Adresse angeben")))
	case "push":
		config.GraceSeconds = c.number("graceSeconds", 0, 86400, numberMessages{"Bitte eine Anzahl Sekunden angeben", whole, negative, "Höchstens 86400 Sekunden"})
	case "certificate":
		config.Host = c.host()
		config.Port = c.port()
		config.WarnDays = c.warnDays("warnDays")
	}
	return config
}

func (o object) groupName(key string) string {
	return o.text(key, "Bitte den Namen der Gruppe als Text angeben", trim, maxChars(60),
		check(isDrawableGroupName, "Keine Steuerzeichen oder Zeilenumbrüche erlaubt"))
}

func Monitor(body any, fields Fields) (input model.MonitorInput) {
	o, ok := root(body, fields)
	if !ok {
		return input
	}
	input.Name = o.name()
	input.IntervalSeconds = o.bounded("intervalSeconds", "Das Intervall", 20, 86400)
	input.TimeoutSeconds = o.timeoutSeconds()
	input.Retries = o.bounded("retries", "Die Anzahl der Wiederholungen", 0, 10)
	input.RetryIntervalSeconds = o.bounded("retryIntervalSeconds", "Das Wiederholungsintervall", 5, 3600)
	input.Config = o.monitorConfig()
	input.ChannelIDs = []string{}
	o.list("channelIds", 100, func(path string, value any) {
		input.ChannelIDs = append(input.ChannelIDs, applyText(fields, path, value, "", []rule{idLength}))
	})
	if o.get("group") != (missing{}) {
		input.Group = model.Ptr(o.groupName("group"))
	}
	return input
}

var idLength = atMost(64, "Zu groß: erwartet, dass string <=64 Zeichen hat")

func GroupRename(body any, fields Fields) (from, to string) {
	o, ok := root(body, fields)
	if !ok {
		return "", ""
	}
	from = o.text("from", "Bitte die Gruppe angeben", trim, atLeast(1, "Monitore ohne Gruppe lassen sich nicht umbenennen"))
	return from, o.groupName("to")
}

type MonitorTestInput struct {
	TimeoutSeconds int64
	Config         model.MonitorConfig
}

func MonitorTest(body any, fields Fields) (input MonitorTestInput) {
	if o, ok := root(body, fields); ok {
		input.TimeoutSeconds = o.timeoutSeconds()
		input.Config = o.monitorConfig()
	}
	return input
}

func (o object) botToken() string { return o.optional("botToken", trim, maxChars(200)) }

func Channel(body any, fields Fields) (input model.ChannelInput) {
	o, ok := root(body, fields)
	if !ok {
		return input
	}
	input.Name = o.name()
	input.Enabled = o.flag("enabled")
	input.DefaultForNewMonitors = o.flag("defaultForNewMonitors")
	c, kind := o.union("config", "Bitte einen gültigen Kanaltyp wählen", "telegram", "discord", "slack", "email")
	config := &input.Config
	config.Type = kind
	switch kind {
	case "telegram":
		config.BotToken = c.botToken()
		config.ChatID = c.text("chatId", "", trim, atLeast(1, "Bitte die Chat-ID angeben"), maxChars(100))
	case "discord":
		config.WebhookURL = c.optional("webhookUrl", trim, maxChars(500),
			ifSet(check(notify.IsDiscordWebhook, "Die URL muss mit https://discord.com/api/webhooks/ beginnen")))
	case "slack":
		config.WebhookURL = c.optional("webhookUrl", trim, maxChars(500),
			ifSet(check(notify.IsSlackWebhook, "Die URL muss mit https://hooks.slack.com/ beginnen")))
	case "email":
		address := func(key, missing string, limit int) string {
			return c.text(key, "", trim, atLeast(3, missing), maxChars(limit), check(noLineBreak, "Keine Zeilenumbrüche erlaubt"))
		}
		config.Host = c.host()
		config.Port = c.port()
		config.Secure = c.flag("secure")
		config.Username = c.optional("username", trim, maxChars(200))
		config.Password = c.optional("password", maxChars(500))
		config.From = address("from", "Bitte einen Absender angeben", 200)
		config.To = address("to", "Bitte einen Empfänger angeben", 500)
	}
	return input
}

func TelegramChats(body any, fields Fields) (botToken, channelID string) {
	if o, ok := root(body, fields); ok {
		botToken = o.botToken()
		channelID = o.optional("channelId", idLength)
	}
	return botToken, channelID
}

var slug = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// SlugMax is the longest address of a status page.
const SlugMax = 60

// IsSlug accepts what can be the address of a status page: lower case, digits, single hyphens.
func IsSlug(text string) bool { return len(text) <= SlugMax && slug.MatchString(text) }

// Lower follows String.prototype.toLowerCase.
func Lower(text string) string { return cases.Lower(language.Und).String(text) }

func StatusPage(body any, fields Fields) (input model.StatusPageInput) {
	o, ok := root(body, fields)
	if !ok {
		return input
	}
	input.Slug = o.text("slug", "Bitte eine Adresse angeben", trim,
		func(text string) (string, string) { return Lower(text), "" },
		atLeast(1, "Bitte eine Adresse angeben"), maxChars(SlugMax),
		check(slug.MatchString, "Nur Kleinbuchstaben, Ziffern und einzelne Bindestriche, zum Beispiel homelab"))
	input.Enabled = o.flag("enabled")
	input.Range = o.choice("range", "Bitte einen Zeitraum wählen", "24h", "7d", "30d", "90d")
	input.Title = o.text("title", "", trim, atLeast(1, "Bitte einen Titel angeben"), maxChars(100))
	input.Description = o.text("description", "", trim, maxChars(500))
	input.Monitors = []model.StatusPageMonitor{}
	o.list("monitors", 500, func(path string, value any) {
		if m, ok := newObject(value, fields, path); ok {
			input.Monitors = append(input.Monitors, model.StatusPageMonitor{
				MonitorID:  m.text("monitorId", "", idLength),
				PublicName: m.text("publicName", "", trim, atLeast(1, "Bitte einen Anzeigenamen angeben"), maxChars(100)),
				Group:      m.text("group", "", trim, maxChars(100)),
			})
		}
	})
	return input
}

const passwordMax = 1024

var passwordLimit = atMost(passwordMax, "Das Passwort ist zu lang")

func (o object) newPassword(key string) string {
	return o.text(key, "Bitte ein Passwort angeben", atLeast(10, "Das Passwort muss mindestens 10 Zeichen lang sein"), passwordLimit)
}

type SetupInput struct{ SetupToken, Username, Password string }

func Setup(body any, fields Fields) (input SetupInput) {
	if o, ok := root(body, fields); ok {
		input.SetupToken = o.text("setupToken", "Bitte den Setup-Token angeben", atLeast(1, "Bitte den Setup-Token angeben"), atMost(200, "Ungültiger Setup-Token"))
		input.Username = o.text("username", "Bitte einen Benutzernamen angeben", trim, atLeast(1, "Bitte einen Benutzernamen angeben"), maxChars(64))
		input.Password = o.newPassword("password")
	}
	return input
}

type LoginInput struct {
	Username, Password string
	Remember           bool
}

func Login(body any, fields Fields) (input LoginInput) {
	if o, ok := root(body, fields); ok {
		// Trimmed like at setup, so a stray space from autofill does not burn an attempt.
		input.Username = o.text("username", "Bitte einen Benutzernamen angeben", trim, maxChars(64))
		input.Password = o.text("password", "Bitte ein Passwort angeben", passwordLimit)
		remember := o.optionalFlag("remember")
		input.Remember = remember != nil && *remember
	}
	return input
}

func PasswordChange(body any, fields Fields) (current, next string) {
	if o, ok := root(body, fields); ok {
		current = o.text("currentPassword", "Bitte das aktuelle Passwort angeben", passwordLimit)
		next = o.newPassword("newPassword")
	}
	return current, next
}

// PasskeyInput holds what the page sends with a passkey. Credential is checked by package passkeys.
type PasskeyInput struct {
	Name       string
	Remember   bool
	Credential map[string]any
}

func (o object) credential() map[string]any {
	c, ok := newObject(o.get("credential"), o.fields, o.at("credential"))
	if ok {
		c.text("id", "", atLeast(1, "id"), atMost(2048, "id"))
		newObject(c.get("response"), o.fields, c.at("response"))
	}
	return c.values
}

func PasskeyLogin(body any, fields Fields) (input PasskeyInput) {
	if o, ok := root(body, fields); ok {
		input.Credential = o.credential()
		remember := o.optionalFlag("remember")
		input.Remember = remember != nil && *remember
	}
	return input
}

func PasskeyRegister(body any, fields Fields) (input PasskeyInput) {
	if o, ok := root(body, fields); ok {
		input.Name = js.Trim(o.text("name", ""))
		input.Credential = o.credential()
	}
	return input
}

func PasswordConfirm(body any, fields Fields) (password string) {
	if o, ok := root(body, fields); ok {
		password = o.text("password", "", passwordLimit)
	}
	return password
}
