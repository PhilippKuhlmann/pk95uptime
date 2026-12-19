// Package model holds the JSON shapes of the API. They are the Go side of shared/api.ts, which the
// interface uses; field order follows the answers of versions up to 1.8.
package model

type MonitorSummary struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Type   string `json:"type"`
	Target string `json:"target"`
	Group  string `json:"group"`
	Status string `json:"status"`
	// StatusSince is when the current status began, in epoch milliseconds like every time here.
	StatusSince int64 `json:"statusSince"`
	// Retrying counts failed attempts in a row while still inside the retry budget.
	Retrying      int64    `json:"retrying"`
	LastCheckAt   *int64   `json:"lastCheckAt"`
	LastLatencyMs *int64   `json:"lastLatencyMs"`
	LastMessage   *string  `json:"lastMessage"`
	CertExpiresAt *int64   `json:"certExpiresAt"`
	Uptime24h     *float64 `json:"uptime24h"`
	// Beats are up to 60 latest checks, oldest first.
	Beats []Beat `json:"beats"`
}

type Beat struct {
	At        int64   `json:"at"`
	Status    string  `json:"status"`
	LatencyMs *int64  `json:"latencyMs"`
	Message   *string `json:"message"`
}

type MonitorDetail struct {
	MonitorSummary
	IntervalSeconds      int64     `json:"intervalSeconds"`
	TimeoutSeconds       int64     `json:"timeoutSeconds"`
	Retries              int64     `json:"retries"`
	RetryIntervalSeconds int64     `json:"retryIntervalSeconds"`
	Config               RawConfig `json:"config"`
	ChannelIDs           []string  `json:"channelIds"`
	PushURL              *string   `json:"pushUrl"`
	Uptime7d             *float64  `json:"uptime7d"`
	Uptime30d            *float64  `json:"uptime30d"`
	Uptime90d            *float64  `json:"uptime90d"`
	AvgLatency24hMs      *int64    `json:"avgLatency24hMs"`
	CreatedAt            int64     `json:"createdAt"`
}

// RawConfig is a configuration as it is stored, passed through unchanged.
type RawConfig string

func (c RawConfig) MarshalJSON() ([]byte, error) { return []byte(c), nil }

type HistoryPoint struct {
	At    int64  `json:"at"`
	AvgMs *int64 `json:"avgMs"`
	MinMs *int64 `json:"minMs"`
	MaxMs *int64 `json:"maxMs"`
	// Up includes Warn.
	Up   int64 `json:"up"`
	Warn int64 `json:"warn"`
	Down int64 `json:"down"`
}

// StatusBar is one section of the 24-hour bars in the monitor list.
type StatusBar struct {
	At   int64 `json:"at"`
	End  int64 `json:"end"`
	Up   int64 `json:"up"`
	Warn int64 `json:"warn"`
	Down int64 `json:"down"`
}

type MonitorListItem struct {
	MonitorSummary
	Bars24h []StatusBar `json:"bars24h"`
}

type Incident struct {
	ID         string `json:"id"`
	MonitorID  string `json:"monitorId"`
	StartedAt  int64  `json:"startedAt"`
	ResolvedAt *int64 `json:"resolvedAt"`
	Cause      string `json:"cause"`
}

type CheckResult struct {
	Status        string `json:"status"`
	LatencyMs     *int64 `json:"latencyMs"`
	Message       string `json:"message"`
	CertExpiresAt *int64 `json:"certExpiresAt"`
}

type MonitorInput struct {
	Name                 string
	IntervalSeconds      int64
	TimeoutSeconds       int64
	Retries              int64
	RetryIntervalSeconds int64
	Config               MonitorConfig
	ChannelIDs           []string
	// Group is nil when the field was left out.
	Group *string
}

type GroupRenameResult struct {
	Group    string           `json:"group"`
	Monitors []MonitorSummary `json:"monitors"`
}

type ChannelInput struct {
	Name                  string
	Enabled               bool
	DefaultForNewMonitors bool
	Config                ChannelConfig
}

// Channel never contains a secret: SecretsSet names the ones that are stored.
type Channel struct {
	ID                    string        `json:"id"`
	Name                  string        `json:"name"`
	Enabled               bool          `json:"enabled"`
	DefaultForNewMonitors bool          `json:"defaultForNewMonitors"`
	Config                ChannelConfig `json:"config"`
	SecretsSet            []string      `json:"secretsSet"`
	LastSuccessAt         *int64        `json:"lastSuccessAt"`
	LastErrorAt           *int64        `json:"lastErrorAt"`
	LastError             *string       `json:"lastError"`
}

type TelegramChat struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Kind string `json:"kind"`
}

type StatusPageMonitor struct {
	MonitorID  string `json:"monitorId"`
	PublicName string `json:"publicName"`
	Group      string `json:"group"`
}

type StatusPageInput struct {
	Slug        string              `json:"slug"`
	Enabled     bool                `json:"enabled"`
	Title       string              `json:"title"`
	Description string              `json:"description"`
	Range       string              `json:"range"`
	Monitors    []StatusPageMonitor `json:"monitors"`
}

type StatusPage struct {
	ID string `json:"id"`
	StatusPageInput
	CreatedAt int64 `json:"createdAt"`
}

type PublicBar struct {
	Start  int64    `json:"start"`
	End    int64    `json:"end"`
	Uptime *float64 `json:"uptime"`
}

type PublicMonitor struct {
	Key    string      `json:"key"`
	Name   string      `json:"name"`
	Status string      `json:"status"`
	Uptime *float64    `json:"uptime"`
	Bars   []PublicBar `json:"bars"`
}

type PublicGroup struct {
	Name     string          `json:"name"`
	Monitors []PublicMonitor `json:"monitors"`
}

type PublicIncident struct {
	MonitorName string `json:"monitorName"`
	StartedAt   int64  `json:"startedAt"`
	ResolvedAt  *int64 `json:"resolvedAt"`
}

// PublicStatus is the entire public surface of a page: it must never contain URLs, hosts, ports,
// error messages, latencies or internal ids.
type PublicStatus struct {
	Enabled     bool             `json:"enabled"`
	Title       string           `json:"title"`
	Description string           `json:"description"`
	Range       string           `json:"range"`
	Overall     string           `json:"overall"`
	UpdatedAt   int64            `json:"updatedAt"`
	Groups      []PublicGroup    `json:"groups"`
	Incidents   []PublicIncident `json:"incidents"`
}

type AuthState struct {
	SetupRequired bool    `json:"setupRequired"`
	Authenticated bool    `json:"authenticated"`
	Username      *string `json:"username"`
	CSRFToken     *string `json:"csrfToken"`
	Version       string  `json:"version"`
	Demo          bool    `json:"demo"`
}

type DeletedEvent struct {
	ID string `json:"id"`
}

// Ptr returns a pointer to a copy of v.
func Ptr[T any](v T) *T { return &v }
