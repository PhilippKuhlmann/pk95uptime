package web

import (
	"encoding/json"
	"fmt"
	"html/template"
	"math"
	"strconv"
	"strings"
	"time"

	"pk95uptime/internal/model"
)

// The texts as the React interface wrote them (web/src/lib/format.ts before 1.12), in the server's
// time zone (TZ).

const nbsp = "\u00a0"

const (
	second = int64(1000)
	minute = 60 * second
	hour   = 60 * minute
	day    = 24 * hour
)

var months = []string{"Jan.", "Feb.", "März", "Apr.", "Mai", "Juni", "Juli", "Aug.", "Sept.", "Okt.", "Nov.", "Dez."}

func local(at int64) time.Time { return time.UnixMilli(at).Local() }

// number writes an integer with dots between thousands: 12.345.
func number(v int64) string {
	s := strconv.FormatInt(abs(v), 10)
	var b strings.Builder
	for i, c := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteByte('.')
		}
		b.WriteRune(c)
	}
	if v < 0 {
		return "−" + b.String()
	}
	return b.String()
}

func abs(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}

// decimals writes v with n decimals and a comma: 99,72.
func decimals(v float64, n int) string {
	s := strconv.FormatFloat(v, 'f', n, 64)
	whole, frac, _ := strings.Cut(s, ".")
	i, _ := strconv.ParseInt(whole, 10, 64)
	if frac == "" {
		return number(i)
	}
	return number(i) + "," + frac
}

// percent: "100 %" when exact, otherwise two decimals; never rounds up to 100. "–" without data.
func percent(v *float64) string {
	if v == nil {
		return "–"
	}
	if *v >= 100 {
		return "100" + nbsp + "%"
	}
	return decimals(math.Min(*v, 99.99), 2) + nbsp + "%"
}

// latency: "72 ms", "1,25 s", "12 s"; "–" without data.
func latency(v *int64) string {
	if v == nil {
		return "–"
	}
	ms := *v
	switch {
	case ms >= 10_000:
		return number(int64(math.Round(float64(ms)/1000))) + nbsp + "s"
	case ms >= 1000:
		return decimals(float64(ms)/1000, 2) + nbsp + "s"
	}
	return number(ms) + nbsp + "ms"
}

// relative: "gerade eben", "vor 5 Min.", "vor 2 Std.", "vor 3 Tagen", "in 2 Tagen".
func relative(at, now int64) string {
	delta := now - at
	distance := abs(delta)
	if distance < 45*second {
		return "gerade eben"
	}
	prefix := "vor"
	if delta < 0 {
		prefix = "in"
	}
	switch {
	case distance < hour:
		return fmt.Sprintf("%s %d%sMin.", prefix, max(1, round(distance, minute)), nbsp)
	case distance < day:
		return fmt.Sprintf("%s %d%sStd.", prefix, round(distance, hour), nbsp)
	}
	days := round(distance, day)
	unit := "Tagen"
	if days == 1 {
		unit = "Tag"
	}
	return fmt.Sprintf("%s %d%s%s", prefix, days, nbsp, unit)
}

func round(v, unit int64) int64 { return int64(math.Round(float64(v) / float64(unit))) }

// spanDative fits after "seit": "45 Sek.", "12 Min.", "3 Tagen".
func spanDative(ms int64) string {
	ms = max(0, ms)
	switch {
	case ms < minute:
		return fmt.Sprintf("%d%sSek.", max(1, round(ms, second)), nbsp)
	case ms < hour:
		return fmt.Sprintf("%d%sMin.", round(ms, minute), nbsp)
	case ms < day:
		return fmt.Sprintf("%d%sStd.", round(ms, hour), nbsp)
	}
	days := round(ms, day)
	if days == 1 {
		return "1" + nbsp + "Tag"
	}
	return fmt.Sprintf("%d%sTagen", days, nbsp)
}

// duration of an outage: "45 Sek.", "12 Min.", "3 Std. 5 Min.", "2 Tage 4 Std.".
func duration(ms int64) string {
	seconds := max(0, round(ms, second))
	if seconds < 60 {
		return fmt.Sprintf("%d%sSek.", seconds, nbsp)
	}
	minutes := seconds / 60
	if minutes < 60 {
		return fmt.Sprintf("%d%sMin.", minutes, nbsp)
	}
	hours := minutes / 60
	if hours < 24 {
		if minutes%60 > 0 {
			return fmt.Sprintf("%d%sStd. %d%sMin.", hours, nbsp, minutes%60, nbsp)
		}
		return fmt.Sprintf("%d%sStd.", hours, nbsp)
	}
	days := hours / 24
	label := fmt.Sprintf("%d%sTage", days, nbsp)
	if days == 1 {
		label = "1" + nbsp + "Tag"
	}
	if hours%24 > 0 {
		return fmt.Sprintf("%s %d%sStd.", label, hours%24, nbsp)
	}
	return label
}

// interval: "20 Sek.", "5 Min.", "1 Std.", "90 Sek.".
func interval(seconds int64) string {
	switch {
	case seconds < 60 || seconds%60 != 0:
		return number(seconds) + nbsp + "Sek."
	case seconds < 3600 || seconds%3600 != 0:
		return number(seconds/60) + nbsp + "Min."
	}
	return number(seconds/3600) + nbsp + "Std."
}

// date: "3. Nov. 2026".
func date(at int64) string {
	t := local(at)
	return fmt.Sprintf("%d. %s %d", t.Day(), months[t.Month()-1], t.Year())
}

// absolute: "03.11.2026, 13:04 Uhr".
func absolute(at int64) string { return local(at).Format("02.01.2006, 15:04") + " Uhr" }

// shortDateTime: "07.11., 13:04", for a narrow column.
func shortDateTime(at int64) string { return local(at).Format("02.01., 15:04") }

// clock: "13:04".
func clock(at int64) string { return local(at).Format("15:04") }

func daysUntil(at, now int64) int64 { return int64(math.Floor(float64(at-now) / float64(day))) }

// ---------------------------------------------------------------- states

// look is the word and colour of a state (site/bausteine/badges.html).
type look struct{ Label, Tone string }

var statusLooks = map[string]look{
	"up":      {"Online", "green"},
	"warn":    {"Warnung", "yellow"},
	"down":    {"Offline", "red"},
	"pending": {"Ausstehend", ""},
	"paused":  {"Pausiert", ""},
}

// badge is the state of a monitor as a badge.
func badge(status string) template.HTML {
	l, ok := statusLooks[status]
	if !ok {
		l = look{"Unbekannt", ""}
	}
	class := "pk-badge"
	if l.Tone != "" {
		class += " pk-badge--" + l.Tone
	}
	return template.HTML(`<span class="` + class + `">` + template.HTMLEscapeString(l.Label) + `</span>`)
}

var typeLabels = map[string]string{
	"http": "HTTP(S)", "tcp": "TCP-Port", "ping": "Ping", "dns": "DNS", "certificate": "Zertifikat", "push": "Push",
}

// typeOrder is the order of the kinds in the form.
var typeOrder = []string{"http", "tcp", "ping", "dns", "certificate", "push"}

// ---------------------------------------------------------------- bars

// historyCell is one place of the block "Verlauf" (site/bausteine/diagramme.html): class green,
// yellow, red or "" for no data, and its tooltip.
type historyCell struct{ Class, Tip string }

// barTone: down beats warn beats up; nothing counted is no data.
func barTone(b model.StatusBar) string {
	switch {
	case b.Down > 0:
		return "red"
	case b.Warn > 0:
		return "yellow"
	case b.Up > 0:
		return "green"
	}
	return ""
}

func dayAndClock(at int64) string { return local(at).Format("02.01. 15:04") }

// barTip: "11.11. 14:00 bis 14:30" ("bis jetzt" for the running section) and what was counted.
func barTip(b model.StatusBar, now int64) string {
	end := clock(b.End)
	if b.End > now {
		end = "jetzt"
	}
	span := dayAndClock(b.At) + " bis " + end
	if b.Up+b.Warn+b.Down == 0 {
		return span + ": keine Daten oder pausiert"
	}
	var parts []string
	if b.Up > 0 {
		parts = append(parts, fmt.Sprintf("%d OK", b.Up))
	}
	if b.Warn > 0 {
		parts = append(parts, fmt.Sprintf("%d mit Warnung", b.Warn))
	}
	if b.Down > 0 {
		parts = append(parts, fmt.Sprintf("%d fehlgeschlagen", b.Down))
	}
	return span + ": " + strings.Join(parts, ", ")
}

// barsLabel for screen readers: "24 h: 99,3 % verfügbar, 1 Ausfall".
func barsLabel(bars []model.StatusBar) string {
	var ok, all, outages int64
	inOutage := false
	for _, b := range bars {
		ok += b.Up + b.Warn
		all += b.Up + b.Warn + b.Down
		if b.Down > 0 && !inOutage {
			outages++
		}
		inOutage = b.Down > 0
	}
	if all == 0 {
		return "24 h: keine Daten"
	}
	pct := float64(ok) / float64(all) * 100
	text := decimals(pct, 1) + " %"
	if pct >= 99.95 || pct == 0 {
		text = fmt.Sprintf("%d %%", int64(math.Round(pct)))
	}
	switch outages {
	case 0:
		return "24 h: " + text + " verfügbar, keine Ausfälle"
	case 1:
		return "24 h: " + text + " verfügbar, 1 Ausfall"
	}
	return fmt.Sprintf("24 h: %s verfügbar, %d Ausfälle", text, outages)
}

func bars24h(bars []model.StatusBar, now int64) []historyCell {
	cells := make([]historyCell, len(bars))
	for i, b := range bars {
		cells[i] = historyCell{barTone(b), barTip(b, now)}
	}
	return cells
}

// beatCells: the latest checks, oldest first.
func beatCells(beats []model.Beat) []historyCell {
	cells := make([]historyCell, len(beats))
	for i, b := range beats {
		tip := dayAndClock(b.At) + ": "
		switch b.Status {
		case "up":
			cells[i].Class = "green"
			tip += "OK"
			if b.LatencyMs != nil {
				tip += ", " + latency(b.LatencyMs)
			}
		case "warn":
			cells[i].Class = "yellow"
			tip += "Warnung"
		case "pending":
			cells[i].Class = "yellow"
			tip += "Fehlversuch"
		default:
			cells[i].Class = "red"
			tip += "Fehlgeschlagen"
		}
		if b.Message != nil && *b.Message != "" && b.Status != "up" {
			tip += ", " + *b.Message
		}
		cells[i].Tip = tip
	}
	return cells
}

// jsonText encodes v for a data attribute or a script of type application/json.
func jsonText(v any) (string, error) {
	b, err := json.Marshal(v)
	return string(b), err
}
