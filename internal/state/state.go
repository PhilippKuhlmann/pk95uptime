// Package state is the pure monitor state machine. No I/O and no clock: every timestamp comes from
// the input, so each rule in docs/SPEC.md ("Zustandslogik") can be tested directly.
package state

import (
	"slices"

	"pk95uptime/internal/format"
	"pk95uptime/internal/model"
)

type Runtime struct {
	Status              string
	StatusSince         int64
	ConsecutiveFailures int64
	CertExpiresAt       *int64
	LastCertAlertDays   *int64
}

type Input struct {
	Runtime
	// Retries are the failed attempts allowed before the monitor counts as down.
	Retries int64
	// CertWarnDays 0 disables certificate warnings.
	CertWarnDays int64
}

type Outcome struct {
	model.CheckResult
	At int64
}

type AlertKind string

const (
	AlertDown         AlertKind = "down"
	AlertRecovered    AlertKind = "recovered"
	AlertCertExpiring AlertKind = "cert-expiring"
	AlertCertRenewed  AlertKind = "cert-renewed"
)

type Alert struct {
	Kind AlertKind
	// Message belongs to AlertDown.
	Message string
	// DurationMs belongs to AlertRecovered.
	DurationMs int64
	// DaysLeft belongs to AlertCertExpiring. Nil when the date is unknown.
	DaysLeft *int64
}

type Incident int

const (
	IncidentNone Incident = iota
	IncidentOpen
	IncidentClose
)

type Transition struct {
	State     Runtime
	Heartbeat string
	// Retry is true when the next attempt should use the retry interval.
	Retry bool
	// Incident opens (with Cause) or closes one, at the time of the result.
	Incident Incident
	Cause    string
	Alerts   []Alert
}

// CertThresholds are the alert thresholds in descending order: warnDays, 14, 7, 3, 1, only those
// not above warnDays.
func CertThresholds(warnDays int64) []int64 {
	if warnDays <= 0 {
		return nil
	}
	all := []int64{warnDays}
	for _, days := range []int64{14, 7, 3, 1} {
		if days < warnDays {
			all = append(all, days)
		}
	}
	slices.Sort(all)
	slices.Reverse(all)
	return all
}

// CrossedThreshold is the tightest threshold already reached with daysLeft remaining, or nil.
func CrossedThreshold(daysLeft, warnDays int64) *int64 {
	var crossed *int64
	for _, threshold := range CertThresholds(warnDays) {
		if daysLeft <= threshold {
			crossed = &threshold
		}
	}
	return crossed
}

func Next(current Input, result Outcome) Transition {
	base := current.Runtime
	movedLater := false
	if result.CertExpiresAt != nil {
		movedLater = current.CertExpiresAt != nil && *result.CertExpiresAt > *current.CertExpiresAt
		base.CertExpiresAt = result.CertExpiresAt
	}
	if movedLater {
		base.LastCertAlertDays = nil
	}
	if result.Status == "down" {
		return fail(current, result, base)
	}
	return succeed(current, result, base, movedLater)
}

func fail(current Input, result Outcome, next Runtime) Transition {
	next.ConsecutiveFailures = current.ConsecutiveFailures + 1
	if current.Status == "down" {
		return Transition{State: next, Heartbeat: "down"}
	}
	if next.ConsecutiveFailures <= current.Retries {
		return Transition{State: next, Heartbeat: "pending", Retry: true}
	}
	next.Status = "down"
	next.StatusSince = result.At
	return Transition{
		State:     next,
		Heartbeat: "down",
		Incident:  IncidentOpen,
		Cause:     result.Message,
		Alerts:    []Alert{{Kind: AlertDown, Message: result.Message}},
	}
}

func succeed(current Input, result Outcome, next Runtime, movedLater bool) Transition {
	next.Status = result.Status
	if current.Status != result.Status {
		next.StatusSince = result.At
	}
	next.ConsecutiveFailures = 0
	t := Transition{Heartbeat: result.Status}

	if current.Status == "down" {
		t.Incident = IncidentClose
		t.Alerts = append(t.Alerts, Alert{Kind: AlertRecovered, DurationMs: result.At - current.StatusSince})
	} else if current.Status == "warn" && result.Status == "up" && movedLater {
		// Without a later expiry date the warning only went away because the settings changed.
		t.Alerts = append(t.Alerts, Alert{Kind: AlertCertRenewed})
	}

	if result.Status == "warn" {
		var daysLeft, crossed *int64
		if next.CertExpiresAt != nil {
			daysLeft = model.Ptr(format.DaysUntil(*next.CertExpiresAt, result.At))
			crossed = CrossedThreshold(*daysLeft, current.CertWarnDays)
		}
		newThreshold := crossed != nil && (next.LastCertAlertDays == nil || *crossed < *next.LastCertAlertDays)
		// The up -> warn change always alerts. It usually crosses a threshold at the same moment, so
		// both rules share one message instead of notifying twice.
		if current.Status == "up" || newThreshold {
			t.Alerts = append(t.Alerts, Alert{Kind: AlertCertExpiring, DaysLeft: daysLeft})
		}
		if newThreshold {
			next.LastCertAlertDays = crossed
		}
	}
	t.State = next
	return t
}

// Pause closes an open incident silently and stops all alerts.
func Pause(current Runtime, at int64) (Runtime, Incident) {
	incident := IncidentNone
	if current.Status == "down" {
		incident = IncidentClose
	}
	current.Status, current.StatusSince, current.ConsecutiveFailures = "paused", at, 0
	return current, incident
}

func Resume(current Runtime, at int64) Runtime {
	current.Status, current.StatusSince, current.ConsecutiveFailures = "pending", at, 0
	return current
}
