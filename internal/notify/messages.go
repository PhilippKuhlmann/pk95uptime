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

func AlertMessage(monitor *monitors.Row, alert state.Alert) (Message, error) {
	name := format.Clean(monitor.Name, 100)
	var text string
	switch alert.Kind {
	case state.AlertDown:
		text = "🔴 " + name + " ist ausgefallen: " + format.Clean(alert.Message, 300)
	case state.AlertRecovered:
		text = "🟢 " + name + " ist wieder erreichbar, Ausfalldauer " + format.Duration(alert.DurationMs)
	default:
		config, err := monitor.ParseConfig()
		if err != nil {
			return Message{}, err
		}
		host := format.Clean(monitors.CertHost(config, name), 100)
		if alert.Kind == state.AlertCertRenewed {
			text = "🟢 Zertifikat von " + host + " wurde erneuert"
		} else {
			text = expiringText(host, alert.DaysLeft)
		}
	}
	return Message{text, format.Clean(text, 200)}, nil
}

func TestMessage(channelName string) Message {
	return Message{
		"🔔 Testnachricht von PK95 Uptime: Der Kanal „" + format.Clean(channelName, 100) + "“ funktioniert.",
		"Testnachricht von PK95 Uptime",
	}
}
