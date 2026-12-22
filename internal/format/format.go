// Package format holds the texts and calendar rules shared by checks, alerts and status pages.
package format

import (
	"fmt"
	"math"
	"strings"
	"time"

	"pk95uptime/internal/js"
)

const DayMs int64 = 24 * 60 * 60 * 1000

// Clean collapses control characters (including newlines) and cuts to max characters.
func Clean(text string, max int) string {
	flat := js.Trim(flatten(text))
	if js.Len(flat) > max {
		return js.Cut(flat, max-1) + "…"
	}
	return flat
}

func flatten(text string) string {
	var b strings.Builder
	b.Grow(len(text))
	inRun := false
	for _, r := range text {
		if r <= 0x1f || r == 0x7f {
			if !inRun {
				b.WriteByte(' ')
			}
			inRun = true
			continue
		}
		inRun = false
		b.WriteRune(r)
	}
	return b.String()
}

// Seconds is "10 s", or "0.1 s" for parts of a second.
func Seconds(ms int64) string {
	if ms%1000 == 0 {
		return fmt.Sprintf("%d s", ms/1000)
	}
	return fmt.Sprintf("%.1f s", float64(ms)/1000)
}

// Duration is the German length of an outage: "45 Sek.", "12 Min.", "3 Std. 5 Min.", "2 Tage 4 Std."
func Duration(ms int64) string {
	totalSeconds := max(0, js.Round(float64(ms)/1000))
	if totalSeconds < 60 {
		return fmt.Sprintf("%d Sek.", totalSeconds)
	}
	totalMinutes := totalSeconds / 60
	if totalMinutes < 60 {
		return fmt.Sprintf("%d Min.", totalMinutes)
	}
	totalHours := totalMinutes / 60
	if totalHours < 24 {
		if minutes := totalMinutes % 60; minutes > 0 {
			return fmt.Sprintf("%d Std. %d Min.", totalHours, minutes)
		}
		return fmt.Sprintf("%d Std.", totalHours)
	}
	label := "1 Tag"
	if days := totalHours / 24; days != 1 {
		label = fmt.Sprintf("%d Tage", days)
	}
	if hours := totalHours % 24; hours > 0 {
		return fmt.Sprintf("%s %d Std.", label, hours)
	}
	return label
}

// DayKey is YYYY-MM-DD in the process time zone (TZ), which defines day boundaries.
func DayKey(at int64, offsetDays int) string {
	y, m, d := time.UnixMilli(at).Date()
	// Stepping via the calendar stays correct across daylight saving changes.
	return time.Date(y, m, d+offsetDays, 12, 0, 0, 0, time.UTC).Format("2006-01-02")
}

// Moment is a point in time for a message, in the process time zone (TZ): "am 22.12. um 14:05 Uhr".
func Moment(at int64) string {
	return time.UnixMilli(at).Format("am 02.01. um 15:04 Uhr")
}

// DaysUntil counts whole days until expiresAt, rounded down; negative once it has passed.
func DaysUntil(expiresAt, now int64) int64 {
	return int64(math.Floor(float64(expiresAt-now) / float64(DayMs)))
}

// Percent has two decimals, rounded down: 100 appears only when nothing failed. Nil without data.
func Percent(good, total int64) *float64 {
	if total <= 0 {
		return nil
	}
	v := math.Floor(float64(good*10000)/float64(total)) / 100
	return &v
}
