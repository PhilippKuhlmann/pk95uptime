// Package notify turns alerts into messages and delivers them through the notification channels.
package notify

import (
	"fmt"

	"pk95uptime/internal/format"
	"pk95uptime/internal/monitors"
	"pk95uptime/internal/state"
)

// Message is one line of plain text. Each channel escapes it for its own format.
type Message struct{ Text, Subject string }

func expiringText(host string, daysLeft *int64) string {
	switch {
	case daysLeft == nil:
		return "🟠 Zertifikat von " + host + " läuft bald ab"
	case *daysLeft < 0:
		return "🟠 Zertifikat von " + host + " ist abgelaufen"
	case *daysLeft == 0:
		return "🟠 Zertifikat von " + host + " läuft heute ab"
	case *daysLeft == 1:
		return "🟠 Zertifikat von " + host + " läuft in 1 Tag ab"
	}
	return fmt.Sprintf("🟠 Zertifikat von %s läuft in %d Tagen ab", host, *daysLeft)
}

// Alert is what is kept of an alert until it is delivered: the names as they were at the time, so that
// the message reads the same after a restart.
type Alert struct {
	Kind       state.AlertKind `json:"kind"`
	Name       string          `json:"name"`
	Host       string          `json:"host,omitempty"`
	Message    string          `json:"message,omitempty"`
	DurationMs int64           `json:"durationMs,omitempty"`
	DaysLeft   *int64          `json:"daysLeft,omitempty"`
}

func NewAlert(monitor *monitors.Row, alert state.Alert) (Alert, error) {
	out := Alert{Kind: alert.Kind, Name: format.Clean(monitor.Name, 100), Message: alert.Message, DurationMs: alert.DurationMs, DaysLeft: alert.DaysLeft}
	if alert.Kind == state.AlertCertExpiring || alert.Kind == state.AlertCertRenewed {
		config, err := monitor.ParseConfig()
		if err != nil {
			return Alert{}, err
		}
		out.Host = format.Clean(monitors.CertHost(config, out.Name), 100)
	}
	return out, nil
}

// Late says when an alert that could not be delivered at once happened, and whether the outage it
// reports is over by now.
type Late struct {
	At   int64
	Over bool
}

func (a Alert) Render(late *Late) Message {
	var text string
	switch a.Kind {
	case state.AlertDown:
		verb := "ist"
		if late != nil && late.Over {
			verb = "war"
		}
		text = "🔴 " + a.Name + " " + verb + " ausgefallen: " + format.Clean(a.Message, 300)
	case state.AlertRecovered:
		text = "🟢 " + a.Name + " ist wieder erreichbar, Ausfalldauer " + format.Duration(a.DurationMs)
	case state.AlertCertRenewed:
		text = "🟢 Zertifikat von " + a.Host + " wurde erneuert"
	default:
		text = expiringText(a.Host, a.DaysLeft)
	}
	subject := format.Clean(text, 200)
	if late != nil {
		text += " (gemeldet " + format.Moment(late.At) + ", verspätet zugestellt)"
		if late.Over {
			text += ". Der Ausfall ist inzwischen vorbei."
		}
	}
	return Message{text, subject}
}

func AlertMessage(monitor *monitors.Row, alert state.Alert) (Message, error) {
	queued, err := NewAlert(monitor, alert)
	if err != nil {
		return Message{}, err
	}
	return queued.Render(nil), nil
}

func TestMessage(channelName string) Message {
	return Message{
		"🔔 Testnachricht von PK95 Uptime: Der Kanal „" + format.Clean(channelName, 100) + "“ funktioniert.",
		"Testnachricht von PK95 Uptime",
	}
}
