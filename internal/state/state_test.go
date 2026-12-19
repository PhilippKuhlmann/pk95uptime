package state

import (
	"reflect"
	"testing"

	"pk95uptime/internal/format"
	"pk95uptime/internal/model"
)

const t0 int64 = 1_800_000_000_000

func ptr(v int64) *int64 { return &v }

func input(status string, change func(*Input)) Input {
	in := Input{Runtime: Runtime{Status: status, StatusSince: t0 - 1000}}
	if change != nil {
		change(&in)
	}
	return in
}

func outcome(status, message string, expiresAt *int64) Outcome {
	return Outcome{CheckResult: model.CheckResult{Status: status, Message: message, CertExpiresAt: expiresAt}, At: t0}
}

var (
	isUp   = outcome("up", "ok", nil)
	isDown = outcome("down", "Statuscode 503", nil)
)

// warn is a result whose certificate has this many whole days left, plus a second.
func warn(days int64) Outcome { return outcome("warn", "läuft ab", ptr(t0+days*format.DayMs+1000)) }

func TestNext(t *testing.T) {
	budget := func(retries, failures int64) func(*Input) {
		return func(in *Input) { in.Retries, in.ConsecutiveFailures = retries, failures }
	}
	certificate := func(warnDays int64, alerted, expiresAt *int64) func(*Input) {
		return func(in *Input) {
			in.CertWarnDays, in.LastCertAlertDays, in.CertExpiresAt = warnDays, alerted, expiresAt
		}
	}
	wentDown := []Alert{{Kind: AlertDown, Message: "Statuscode 503"}}
	expiring := func(days int64) []Alert { return []Alert{{Kind: AlertCertExpiring, DaysLeft: ptr(days)}} }
	expires := t0 + 10*format.DayMs

	cases := []struct {
		name      string
		in        Input
		result    Outcome
		status    string
		since     int64
		failures  int64
		heartbeat string
		retry     bool
		incident  Incident
		alerts    []Alert
	}{
		{"failure inside the budget", input("up", budget(2, 0)), isDown, "up", t0 - 1000, 1, "pending", true, IncidentNone, nil},
		{"last failure inside the budget", input("up", budget(2, 1)), isDown, "up", t0 - 1000, 2, "pending", true, IncidentNone, nil},
		{"failure beyond the budget", input("up", budget(2, 2)), isDown, "down", t0, 3, "down", false, IncidentOpen, wentDown},
		{"no retries", input("up", nil), isDown, "down", t0, 1, "down", false, IncidentOpen, wentDown},
		{"staying down", input("down", budget(0, 3)), isDown, "down", t0 - 1000, 4, "down", false, IncidentNone, nil},
		{"warn goes down", input("warn", nil), isDown, "down", t0, 1, "down", false, IncidentOpen, wentDown},
		{"success clears the counter", input("up", budget(2, 2)), isUp, "up", t0 - 1000, 0, "up", false, IncidentNone, nil},
		{"pending goes up silently", input("pending", nil), isUp, "up", t0, 0, "up", false, IncidentNone, nil},
		{"pending goes down", input("pending", nil), isDown, "down", t0, 1, "down", false, IncidentOpen, wentDown},
		{"pending retries", input("pending", budget(1, 0)), isDown, "pending", t0 - 1000, 1, "pending", true, IncidentNone, nil},
		{"recovery", input("down", budget(0, 4)), isUp, "up", t0, 0, "up", false, IncidentClose, []Alert{{Kind: AlertRecovered, DurationMs: 1000}}},
		{"recovery with a warning", input("down", certificate(14, nil, nil)), warn(10), "warn", t0, 0, "warn", false, IncidentClose, append([]Alert{{Kind: AlertRecovered, DurationMs: 1000}}, expiring(10)...)},
		{"up to warn alarms once", input("up", certificate(14, nil, nil)), warn(14), "warn", t0, 0, "warn", false, IncidentNone, expiring(14)},
		{"certificate renewed", input("warn", certificate(14, ptr(7), ptr(t0+format.DayMs))), outcome("up", "ok", ptr(t0+90*format.DayMs)), "up", t0, 0, "up", false, IncidentNone, []Alert{{Kind: AlertCertRenewed}}},
		{"same date is no renewal", input("warn", certificate(0, ptr(14), &expires)), outcome("up", "ok", &expires), "up", t0, 0, "up", false, IncidentNone, nil},
		{"no date is no renewal", input("warn", certificate(0, ptr(14), &expires)), isUp, "up", t0, 0, "up", false, IncidentNone, nil},
		{"earlier date is no renewal", input("warn", certificate(0, ptr(14), &expires)), outcome("up", "ok", ptr(expires-format.DayMs)), "up", t0, 0, "up", false, IncidentNone, nil},
		{"unknown date before is no renewal", input("warn", certificate(14, nil, nil)), outcome("up", "ok", ptr(t0+90*format.DayMs)), "up", t0, 0, "up", false, IncidentNone, nil},
		{"warn without a new threshold", input("warn", certificate(14, ptr(14), ptr(t0+12*format.DayMs+1000))), warn(12), "warn", t0 - 1000, 0, "warn", false, IncidentNone, nil},
		{"pending to warn", input("pending", certificate(14, nil, nil)), warn(10), "warn", t0, 0, "warn", false, IncidentNone, expiring(10)},
		{"pending to warn, already told", input("pending", certificate(14, ptr(14), ptr(t0+10*format.DayMs+1000))), warn(10), "warn", t0, 0, "warn", false, IncidentNone, nil},
		{"several thresholds at once", input("warn", certificate(30, ptr(30), ptr(t0+2*format.DayMs+1000))), warn(2), "warn", t0 - 1000, 0, "warn", false, IncidentNone, expiring(2)},
		{"thresholds above warnDays never fire", input("warn", certificate(7, ptr(7), ptr(t0+6*format.DayMs+1000))), warn(6), "warn", t0 - 1000, 0, "warn", false, IncidentNone, nil},
		{"later date starts over", input("warn", certificate(14, ptr(3), ptr(t0+2*format.DayMs))), warn(13), "warn", t0 - 1000, 0, "warn", false, IncidentNone, expiring(13)},
		{"unchanged date does not", input("warn", certificate(14, ptr(3), ptr(t0+2*format.DayMs+1000))), warn(2), "warn", t0 - 1000, 0, "warn", false, IncidentNone, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := Next(c.in, c.result)
			if got.State.Status != c.status || got.State.StatusSince != c.since || got.State.ConsecutiveFailures != c.failures || got.Heartbeat != c.heartbeat || got.Retry != c.retry || got.Incident != c.incident {
				t.Errorf("got %+v", got)
			}
			if len(got.Alerts)+len(c.alerts) > 0 && !reflect.DeepEqual(got.Alerts, c.alerts) {
				t.Errorf("alerts %+v, want %+v", got.Alerts, c.alerts)
			}
			if c.incident == IncidentOpen && got.Cause != c.result.Message {
				t.Errorf("cause %q", got.Cause)
			}
		})
	}
}

func TestFailureKeepsTheExpiryDate(t *testing.T) {
	got := Next(input("up", func(in *Input) { in.Retries, in.CertExpiresAt = 3, ptr(t0+format.DayMs) }), isDown)
	if got.State.CertExpiresAt == nil || *got.State.CertExpiresAt != t0+format.DayMs {
		t.Errorf("got %v", got.State.CertExpiresAt)
	}
}

func TestThresholds(t *testing.T) {
	for warnDays, want := range map[int64][]int64{30: {30, 14, 7, 3, 1}, 14: {14, 7, 3, 1}, 10: {10, 7, 3, 1}, 2: {2, 1}, 1: {1}, 0: nil} {
		if got := CertThresholds(warnDays); !reflect.DeepEqual(got, want) {
			t.Errorf("%d: got %v", warnDays, got)
		}
	}
	for daysLeft, want := range map[int64]int64{31: 0, 30: 30, 15: 30, 14: 14, 8: 14, 7: 7, 3: 3, 1: 1, 0: 1, -2: 1} {
		if got := CrossedThreshold(daysLeft, 30); (got == nil) != (want == 0) || got != nil && *got != want {
			t.Errorf("%d days left: got %v, want %d", daysLeft, got, want)
		}
	}
	if CrossedThreshold(5, 0) != nil {
		t.Error("0 turns warnings off")
	}
}

func TestCertificateCountingDownAlarmsOncePerThreshold(t *testing.T) {
	expiresAt := t0 + 30*format.DayMs + 1000
	in := input("up", func(in *Input) { in.CertWarnDays = 30 })
	var fired []int64
	for daysLeft := int64(31); daysLeft >= 0; daysLeft-- {
		result := outcome("up", "", &expiresAt)
		if daysLeft <= 30 {
			result.Status = "warn"
		}
		result.At = expiresAt - 1000 - daysLeft*format.DayMs
		got := Next(in, result)
		for _, alert := range got.Alerts {
			if alert.Kind == AlertCertExpiring {
				fired = append(fired, *alert.DaysLeft)
			}
		}
		in.Runtime = got.State
	}
	if !reflect.DeepEqual(fired, []int64{30, 14, 7, 3, 1}) || *in.LastCertAlertDays != 1 {
		t.Errorf("fired %v, last %d", fired, *in.LastCertAlertDays)
	}
}

func TestPauseAndResume(t *testing.T) {
	paused, incident := Pause(input("down", func(in *Input) { in.ConsecutiveFailures = 3 }).Runtime, t0)
	if paused.Status != "paused" || paused.StatusSince != t0 || paused.ConsecutiveFailures != 0 || incident != IncidentClose {
		t.Errorf("got %+v, %v", paused, incident)
	}
	if _, incident := Pause(input("up", nil).Runtime, t0); incident != IncidentNone {
		t.Error("a healthy monitor has no incident to close")
	}
	if resumed := Resume(paused, t0+1); resumed.Status != "pending" || resumed.StatusSince != t0+1 || resumed.ConsecutiveFailures != 0 {
		t.Errorf("got %+v", resumed)
	}
}
