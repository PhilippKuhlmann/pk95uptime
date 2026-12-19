// Package demo is the demo mode (PK95_DEMO=1), after the UI kit's README → "Demo mode": the app runs
// as usual, but on a fresh database in a temporary directory, with the sample data of PK95 Core's demo
// (same names, numbers and states) and with fake checks. Nothing leaves the app: no HTTP, ping, TCP or
// DNS check, no notification.
package demo

import (
	"context"
	"fmt"
	"math"
	"math/rand/v2"
	"os"
	"slices"
	"strings"
	"time"

	"pk95uptime/internal/auth"
	"pk95uptime/internal/channels"
	"pk95uptime/internal/checks"
	"pk95uptime/internal/format"
	"pk95uptime/internal/js"
	"pk95uptime/internal/model"
	"pk95uptime/internal/monitors"
	"pk95uptime/internal/statuspage"
	"pk95uptime/internal/store"
)

const (
	Username = "demo"
	Password = "pk95-demo-2026"
	// NotSent is what every channel records instead of sending.
	NotSent = "In der Demo werden keine Benachrichtigungen verschickt."
)

// DataDir makes a temporary directory for the demo database, never the data volume.
func DataDir() (dir string, remove func(), err error) {
	dir, err = os.MkdirTemp("", "pk95uptime-demo-")
	return dir, func() { _ = os.RemoveAll(dir) }, err
}

var baseLatency = map[string]int64{"http": 120, "tcp": 6, "ping": 3, "dns": 12, "certificate": 45}

// jitter is around the usual value: 25 % faster to 45 % slower, as in Core's demo.
func jitter(latency int64, random func() float64) int64 {
	return max(1, js.Round(float64(latency*(75+int64(random()*71)))/100))
}

// Checker answers like the real checkers, without touching the network. The sample monitors keep
// their state (drucker-eg stays down, the certificate of wiki stays close to expiry); every other
// target, e.g. one a visitor tries with "Testen", is up with an invented latency.
func Checker(startedAt int64, now func() int64) checks.Checker {
	scripts := map[string]*sample{}
	for i := range samples {
		scripts[monitors.Target(samples[i].config)] = &samples[i]
	}
	return func(_ context.Context, config model.MonitorConfig, _ time.Duration) model.CheckResult {
		at := now()
		usual, certIn := baseLatency[config.Type], int64(60*day)
		script := scripts[monitors.Target(config)]
		if script != nil {
			usual = script.latency
			if script.certIn != 0 {
				certIn = script.certIn
			}
		}
		latency := model.Ptr(jitter(usual, rand.Float64))
		if script != nil {
			if i := slices.IndexFunc(script.down, func(p period) bool { return p.to == ongoing }); i >= 0 {
				if config.Type != "http" {
					latency = nil
				}
				return model.CheckResult{Status: "down", LatencyMs: latency, Message: script.down[i].cause}
			}
		}
		result := model.CheckResult{Status: "up", LatencyMs: latency}
		switch config.Type {
		case "http":
			result.Message = "Statuscode 200"
			if strings.HasPrefix(config.URL, "https://") {
				result.CertExpiresAt = model.Ptr(startedAt + certIn*1000)
			}
			if checks.ShouldWarn(result.CertExpiresAt, config.CertWarnDays, at) {
				result.Status = "warn"
				result.Message += ", " + checks.ExpiryMessage(format.DaysUntil(*result.CertExpiresAt, at))
			}
		case "tcp":
			result.Message = "Verbindung hergestellt"
		case "ping":
			result.Message = "Antwort erhalten"
		case "dns":
			result.Message = config.RecordType + "-Eintrag: " + config.Expected
			if config.Expected == "" {
				result.Message += "192.0.2.80"
			}
		case "certificate":
			result.CertExpiresAt = model.Ptr(startedAt + 60*format.DayMs)
			days := format.DaysUntil(*result.CertExpiresAt, at)
			if checks.ShouldWarn(result.CertExpiresAt, config.WarnDays, at) {
				result.Status = "warn"
				result.Message = checks.ExpiryMessage(days)
			} else {
				unit := "Tage"
				if days == 1 {
					unit = "Tag"
				}
				result.Message = fmt.Sprintf("Zertifikat gültig, noch %d %s", days, unit)
			}
		default:
			return model.CheckResult{Status: "down", Message: "Push-Monitore werden nicht aktiv geprüft"}
		}
		return result
	}
}

const (
	// oldStep is the distance of checks older than a day: enough for the 7 and 30 day charts.
	oldStep = 10 * minute
	rawDays = 30
)

func (m *sample) stateAt(ago float64) (status, cause string) {
	for _, p := range m.down {
		if ago <= float64(p.from) && ago >= float64(max(0, p.to)) {
			return "down", p.cause
		}
	}
	for _, i := range m.incidents {
		if ago <= float64(i.ago) && ago >= float64(i.ago-i.duration) {
			return "down", i.cause
		}
	}
	if m.warnSince != 0 && ago <= float64(m.warnSince) {
		return "warn", ""
	}
	return "up", ""
}

func (m *sample) upMessage(status string, startedAt, at int64) string {
	switch m.config.Type {
	case "http":
		if status == "warn" {
			return "Statuscode 200, " + checks.ExpiryMessage(format.DaysUntil(startedAt+m.certIn*1000, at))
		}
		return "Statuscode 200"
	case "tcp":
		return "Verbindung hergestellt"
	case "ping":
		return "Antwort erhalten"
	}
	return m.config.RecordType + "-Eintrag: " + m.config.Expected
}

// overlap is the length of a down period inside [fromAgo, toAgo], measured in seconds ago.
func overlap(aFrom, aTo, bFrom, bTo float64) float64 {
	return max(0, min(aFrom, bFrom)-max(aTo, bTo))
}

type dayTotal struct {
	day      string
	up, down int64
}

// dailyTotals counts checks and failed checks per calendar day (0 = today), then adds down checks on
// days without a visible outage until the 7, 30 and 90 day values of Core's demo come out.
func (m *sample) dailyTotals(now int64) []dayTotal {
	days := make([]dayTotal, 0, 90)
	y, month, d := time.UnixMilli(now).Date()
	for k := range 90 {
		start := time.Date(y, month, d-k, 0, 0, 0, 0, time.Local).UnixMilli()
		end := time.Date(y, month, d-k+1, 0, 0, 0, 0, time.Local).UnixMilli()
		fromAgo := min(float64(m.created), float64(now-start)/1000)
		toAgo := max(0, float64(now-end)/1000)
		total := dayTotal{day: format.DayKey(start, 0)}
		if fromAgo > toAgo {
			count := int64((fromAgo - toAgo) / float64(m.interval))
			seconds := 0.0
			for _, p := range m.down {
				seconds += overlap(fromAgo, toAgo, float64(p.from), float64(max(0, p.to)))
			}
			for _, i := range m.incidents {
				seconds += overlap(fromAgo, toAgo, float64(i.ago), float64(i.ago-i.duration))
			}
			if seconds > 0 {
				total.down = min(count, max(1, js.Round(seconds/float64(m.interval))))
			}
			total.up = count - total.down
		}
		days = append(days, total)
	}
	adjust := func(window int, target float64, from int) {
		var all, down int64
		for _, day := range days[:window] {
			all += day.up + day.down
			down += day.down
		}
		// The most failures that still floor to the target (format.Percent).
		missing := int64(math.Floor(float64(float64(all)*(100-target))/100)) - down
		var free []*dayTotal
		for i := from; i < window; i++ {
			if days[i].down == 0 && days[i].up > 0 {
				free = append(free, &days[i])
			}
		}
		// Spread them over days that had no visible outage, outside the 24 h bars.
		for n := 0; missing > 0 && len(free) > 0 && n <= 10_000; n++ {
			day := free[n%len(free)]
			count := int64(len(free))
			take := min(missing, max(1, (missing+count-1)/count), day.up)
			day.up -= take
			day.down += take
			missing -= take
		}
	}
	adjust(7, m.up7d, 2)
	adjust(30, m.up30d, 7)
	adjust(90, m.up90d, 30)
	return days
}

// Target is what Seed fills.
type Target struct {
	DB       *store.DB
	Monitors *monitors.Store
	Channels *channels.Store
	Pages    *statuspage.Service
	Auth     *auth.Service
}

// Seed fills a fresh database with the demo: the user, the monitors of Muster GmbH with their
// history, incidents and daily values, two status pages and two notification channels. Times are
// relative to now, so the demo always looks current.
func Seed(t Target, now int64) error {
	if _, err := t.Auth.CreateAdmin(Username, Password); err != nil {
		return err
	}
	ids := map[string]string{}
	inputs := make([]model.MonitorInput, len(samples))
	for i := range samples {
		m := &samples[i]
		if m.interval == 0 {
			m.interval = 60
		}
		input := model.MonitorInput{Name: m.name, Group: &m.group, IntervalSeconds: m.interval, TimeoutSeconds: 5, Retries: 1, RetryIntervalSeconds: 30, Config: m.config}
		switch m.config.Type {
		case "http":
			input.TimeoutSeconds = 10
		case "ping":
			input.Retries = 2
		}
		row, err := t.Monitors.Create(input, now-m.created*1000)
		if err != nil {
			return err
		}
		ids[m.key] = row.ID
		inputs[i] = input
	}

	seed := int64(1)
	random := func() float64 {
		seed = seed * 16_807 % 2_147_483_647
		return float64(seed) / 2_147_483_647
	}
	// The history in one transaction: tens of thousands of rows.
	err := t.DB.Transaction(func() error {
		for i := range samples {
			if err := samples[i].seedHistory(t.DB, ids[samples[i].key], inputs[i].Retries, now, random); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	return seedPages(t, ids, now)
}

func (m *sample) seedHistory(db *store.DB, id string, retries, now int64, random func() float64) error {
	// Raw checks: the last 24 h at the real interval, before that coarser, up to 30 days.
	at := now - (4+int64(random()*float64(max(1, m.interval-9))))*1000
	lastCheck := at
	var lastLatency *int64
	var lastMessage string
	for oldest := now - min(m.created, rawDays*day)*1000; at > oldest; {
		ago := float64(now-at) / 1000
		status, cause := m.stateAt(ago)
		var latency *int64
		if status != "down" || m.config.Type == "http" {
			latency = model.Ptr(jitter(m.latency, random))
		}
		var message *string
		switch status {
		case "down":
			message = &cause
		case "warn":
			message = model.Ptr(m.upMessage(status, now, at))
		}
		if err := db.Run("INSERT INTO heartbeats (monitor_id, at, status, latency_ms, message) VALUES (?, ?, ?, ?, ?)", id, at, status, latency, message); err != nil {
			return err
		}
		if at == lastCheck {
			lastLatency = latency
			if lastMessage = cause; status != "down" {
				lastMessage = m.upMessage(status, now, at)
			}
		}
		if ago < day {
			at -= m.interval * 1000
		} else {
			at -= oldStep * 1000
		}
	}

	for _, total := range m.dailyTotals(now) {
		if total.up+total.down == 0 {
			continue
		}
		err := db.Run("INSERT INTO daily_stats (monitor_id, day, up_checks, down_checks, latency_sum, latency_count) VALUES (?, ?, ?, ?, ?, ?)",
			id, total.day, total.up, total.down, total.up*m.latency, total.up)
		if err != nil {
			return err
		}
	}

	incidents := slices.Clone(m.down)
	for _, i := range m.incidents {
		incidents = append(incidents, period{i.ago, i.ago - i.duration, i.cause})
	}
	slices.SortStableFunc(incidents, func(a, b period) int { return int(a.from - b.from) })
	status, _ := m.stateAt(0)
	lastEnd, openSince := m.created, int64(0)
	for n, p := range incidents {
		var resolvedAt *int64
		if p.to != ongoing {
			resolvedAt = model.Ptr(now - p.to*1000)
		}
		err := db.Run("INSERT INTO incidents (id, monitor_id, started_at, resolved_at, cause) VALUES (?, ?, ?, ?, ?)",
			fmt.Sprintf("%s-i%d", id, n), id, now-p.from*1000, resolvedAt, p.cause)
		if err != nil {
			return err
		}
	}
	for _, p := range m.down {
		if p.to == ongoing {
			openSince = p.from
		} else {
			lastEnd = min(lastEnd, p.to)
		}
	}

	since, failures := now-lastEnd*1000, int64(0)
	var warned *int64
	switch {
	case openSince > 0:
		since, failures = now-openSince*1000, retries+1
	case status == "warn":
		since, warned = now-m.warnSince*1000, model.Ptr(int64(14))
	}
	var certExpiresAt *int64
	if m.certIn != 0 {
		certExpiresAt = model.Ptr(now + m.certIn*1000)
	}
	return db.Run(`UPDATE monitors SET status = ?, status_since = ?, consecutive_failures = ?, last_check_at = ?, last_latency_ms = ?,
		last_message = ?, cert_expires_at = ?, last_cert_alert_days = ? WHERE id = ?`,
		status, since, failures, lastCheck, lastLatency, lastMessage, certExpiresAt, warned, id)
}

func seedPages(t Target, ids map[string]string, now int64) error {
	entry := func(key, publicName, group string) model.StatusPageMonitor {
		return model.StatusPageMonitor{MonitorID: ids[key], PublicName: publicName, Group: group}
	}
	_, err := t.Pages.Create(model.StatusPageInput{
		Slug:        "muster-gmbh",
		Enabled:     true,
		Title:       "Muster GmbH – Systemstatus",
		Description: "Aktueller Status unserer Online-Dienste für Mitarbeitende, Kunden und Partner.",
		Range:       "30d",
		Monitors: []model.StatusPageMonitor{
			entry("nextcloud", "Nextcloud (Dateien & Kalender)", "Zusammenarbeit"),
			entry("wiki", "Wiki", "Zusammenarbeit"),
			entry("paperless", "Dokumentenarchiv", "Zusammenarbeit"),
			entry("vault", "Passwort-Tresor", "Werkzeuge"),
			entry("git", "Git-Server", "Werkzeuge"),
		},
	}, now-40*format.DayMs)
	if err != nil {
		return err
	}
	_, err = t.Pages.Create(model.StatusPageInput{
		Slug:        "it-intern",
		Title:       "IT intern",
		Description: "Server, Netzwerk und Drucker im Büro Musterstadt.",
		Range:       "7d",
		Monitors: []model.StatusPageMonitor{
			entry("dc01", "Anmeldung (Domäne)", "Server"),
			entry("file01", "Dateiserver", "Server"),
			entry("nas01", "NAS / Sicherungen", "Server"),
			entry("router", "Internet", "Netzwerk"),
			entry("drucker-eg", "Drucker Erdgeschoss", "Geräte"),
		},
	}, now-33*format.DayMs)
	if err != nil {
		return err
	}
	for _, input := range []model.ChannelInput{
		{Name: "IT-Bereitschaft (Telegram)", Config: model.ChannelConfig{Type: "telegram", BotToken: "123456789:demo-kein-echter-token", ChatID: "-1001234567890"}},
		{Name: "it@muster.example", Config: model.ChannelConfig{
			Type: "email", Host: "mail.muster.example", Port: 587, Username: "uptime", Password: "demo-kein-echtes-passwort",
			From: "uptime@muster.example", To: "it@muster.example",
		}},
	} {
		channel, err := t.Channels.Create(input, now-58*format.DayMs)
		if err != nil {
			return err
		}
		if err := t.Channels.RecordSuccess(channel.ID, now-61*format.DayMs); err != nil {
			return err
		}
	}
	return nil
}
