package notify

import (
	"regexp"
	"slices"
	"strings"

	"pk95uptime/internal/format"
	"pk95uptime/internal/js"
	"pk95uptime/internal/model"
	"pk95uptime/internal/weburl"
)

const (
	maxErrorLength = 300
	mask           = "***"
)

// secretsOf lists every string that must not appear in a stored or logged error for this channel.
func secretsOf(config model.ChannelConfig) []string {
	switch config.Type {
	case "telegram":
		parts := strings.Split(config.BotToken, ":")
		if len(parts) > 1 {
			return []string{config.BotToken, parts[1]}
		}
		return []string{config.BotToken}
	case "discord", "slack":
		secrets := []string{config.WebhookURL}
		// An unparseable URL is still masked as a whole.
		if u, err := weburl.Parse(config.WebhookURL); err == nil {
			secrets = append(secrets, u.Pathname())
			for part := range strings.SplitSeq(u.Pathname(), "/") {
				if len(part) >= 16 {
					secrets = append(secrets, part)
				}
			}
		}
		return secrets
	}
	return []string{config.Password}
}

var tokenShapes = []struct {
	pattern *regexp.Regexp
	with    string
}{
	{regexp.MustCompile(`\bbot\d+:[A-Za-z0-9_-]+`), "bot" + mask},
	{regexp.MustCompile(`\b\d{5,}:[A-Za-z0-9_-]{20,}`), mask},
	{regexp.MustCompile(`(?i)https?://(?:[\w-]+\.)?(?:discord(?:app)?\.com/api/webhooks|hooks\.slack\.com)/\S*`), mask},
}

// scrub removes secrets from an error text before it is stored or logged. Beyond the known values it
// also masks anything shaped like a bot token or webhook URL, because upstream errors can echo a
// request in a form that does not match the stored value exactly.
func scrub(text string, secrets []string) string {
	ordered := slices.DeleteFunc(slices.Clone(secrets), func(s string) bool { return s == "" })
	slices.SortStableFunc(ordered, func(a, b string) int { return len(b) - len(a) })
	for _, secret := range ordered {
		text = strings.ReplaceAll(text, secret, mask)
		text = strings.ReplaceAll(text, js.EncodeURIComponent(secret), mask)
	}
	for _, shape := range tokenShapes {
		text = shape.pattern.ReplaceAllLiteralString(text, shape.with)
	}
	return format.Clean(text, maxErrorLength)
}
