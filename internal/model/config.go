package model

import (
	"encoding/json"
	"fmt"

	"pk95uptime/internal/js"
)

// MonitorConfig is the configuration of one monitor. Which fields count depends on Type.
type MonitorConfig struct {
	Type string

	// http
	URL             string
	Method          string
	AcceptedStatus  string
	Keyword         string
	KeywordInverted *bool
	FollowRedirects bool
	IgnoreTLSErrors bool
	CertWarnDays    int64

	// tcp, ping, dns, certificate
	Host string
	Port int64

	// dns
	RecordType string
	Expected   string
	Resolver   string

	// push
	GraceSeconds int64

	// certificate
	WarnDays int64
}

type (
	httpConfig struct {
		Type            string `json:"type"`
		URL             string `json:"url"`
		Method          string `json:"method"`
		AcceptedStatus  string `json:"acceptedStatus"`
		Keyword         string `json:"keyword,omitempty"`
		KeywordInverted *bool  `json:"keywordInverted,omitempty"`
		FollowRedirects bool   `json:"followRedirects"`
		IgnoreTLSErrors bool   `json:"ignoreTlsErrors"`
		CertWarnDays    int64  `json:"certWarnDays"`
	}
	tcpConfig struct {
		Type string `json:"type"`
		Host string `json:"host"`
		Port int64  `json:"port"`
	}
	pingConfig struct {
		Type string `json:"type"`
		Host string `json:"host"`
	}
	dnsConfig struct {
		Type       string `json:"type"`
		Host       string `json:"host"`
		RecordType string `json:"recordType"`
		Expected   string `json:"expected,omitempty"`
		Resolver   string `json:"resolver,omitempty"`
	}
	pushConfig struct {
		Type         string `json:"type"`
		GraceSeconds int64  `json:"graceSeconds"`
	}
	certificateConfig struct {
		Type     string `json:"type"`
		Host     string `json:"host"`
		Port     int64  `json:"port"`
		WarnDays int64  `json:"warnDays"`
	}
)

// MarshalJSON writes only the fields of the type, in the order they have always been stored in.
func (c MonitorConfig) MarshalJSON() ([]byte, error) {
	switch c.Type {
	case "http":
		return js.JSON(httpConfig{c.Type, c.URL, c.Method, c.AcceptedStatus, c.Keyword, c.KeywordInverted, c.FollowRedirects, c.IgnoreTLSErrors, c.CertWarnDays})
	case "tcp":
		return js.JSON(tcpConfig{c.Type, c.Host, c.Port})
	case "ping":
		return js.JSON(pingConfig{c.Type, c.Host})
	case "dns":
		return js.JSON(dnsConfig{c.Type, c.Host, c.RecordType, c.Expected, c.Resolver})
	case "push":
		return js.JSON(pushConfig{c.Type, c.GraceSeconds})
	case "certificate":
		return js.JSON(certificateConfig{c.Type, c.Host, c.Port, c.WarnDays})
	}
	return nil, fmt.Errorf("unknown monitor type %q", c.Type)
}

func (c *MonitorConfig) UnmarshalJSON(data []byte) error {
	var all struct {
		httpConfig
		Type         string `json:"type"`
		Host         string `json:"host"`
		Port         int64  `json:"port"`
		RecordType   string `json:"recordType"`
		Expected     string `json:"expected"`
		Resolver     string `json:"resolver"`
		GraceSeconds int64  `json:"graceSeconds"`
		WarnDays     int64  `json:"warnDays"`
	}
	if err := json.Unmarshal(data, &all); err != nil {
		return err
	}
	*c = MonitorConfig{
		Type: all.Type,
		URL:  all.URL, Method: all.Method, AcceptedStatus: all.AcceptedStatus, Keyword: all.Keyword,
		KeywordInverted: all.KeywordInverted, FollowRedirects: all.FollowRedirects,
		IgnoreTLSErrors: all.IgnoreTLSErrors, CertWarnDays: all.CertWarnDays,
		Host: all.Host, Port: all.Port,
		RecordType: all.RecordType, Expected: all.Expected, Resolver: all.Resolver,
		GraceSeconds: all.GraceSeconds, WarnDays: all.WarnDays,
	}
	return nil
}

// ChannelConfig is the configuration of one notification channel. BotToken, WebhookURL and Password
// are secrets: an API answer leaves them out (see Channel.SecretsSet).
type ChannelConfig struct {
	Type string

	// telegram
	BotToken string
	ChatID   string

	// discord, slack
	WebhookURL string

	// email
	Host     string
	Port     int64
	Secure   bool
	Username string
	Password string
	From     string
	To       string
}

type (
	telegramConfig struct {
		Type     string `json:"type"`
		BotToken string `json:"botToken,omitempty"`
		ChatID   string `json:"chatId"`
	}
	webhookConfig struct {
		Type       string `json:"type"`
		WebhookURL string `json:"webhookUrl,omitempty"`
	}
	emailConfig struct {
		Type     string `json:"type"`
		Host     string `json:"host"`
		Port     int64  `json:"port"`
		Secure   bool   `json:"secure"`
		Username string `json:"username,omitempty"`
		Password string `json:"password,omitempty"`
		From     string `json:"from"`
		To       string `json:"to"`
	}
)

func (c ChannelConfig) MarshalJSON() ([]byte, error) {
	switch c.Type {
	case "telegram":
		return js.JSON(telegramConfig{c.Type, c.BotToken, c.ChatID})
	case "discord", "slack":
		return js.JSON(webhookConfig{c.Type, c.WebhookURL})
	case "email":
		return js.JSON(emailConfig{c.Type, c.Host, c.Port, c.Secure, c.Username, c.Password, c.From, c.To})
	}
	return nil, fmt.Errorf("unknown channel type %q", c.Type)
}

func (c *ChannelConfig) UnmarshalJSON(data []byte) error {
	var all struct {
		emailConfig
		BotToken   string `json:"botToken"`
		ChatID     string `json:"chatId"`
		WebhookURL string `json:"webhookUrl"`
	}
	if err := json.Unmarshal(data, &all); err != nil {
		return err
	}
	*c = ChannelConfig{
		Type: all.Type, BotToken: all.BotToken, ChatID: all.ChatID, WebhookURL: all.WebhookURL,
		Host: all.Host, Port: all.Port, Secure: all.Secure, Username: all.Username, Password: all.Password,
		From: all.From, To: all.To,
	}
	return nil
}
