// Package monitors stores monitors, their checks and incidents, and builds what the API shows.
package monitors

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/google/uuid"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
	"golang.org/x/text/unicode/norm"

	"pk95uptime/internal/format"
	"pk95uptime/internal/js"
	"pk95uptime/internal/model"
	"pk95uptime/internal/state"
	"pk95uptime/internal/store"
	"pk95uptime/internal/weburl"
)

type Row struct {
	ID                   string
	Name                 string
	Type                 string
	Config               string
	IntervalSeconds      int64
	TimeoutSeconds       int64
	Retries              int64
	RetryIntervalSeconds int64
	PushToken            *string
	Status               string
	StatusSince          int64
	ConsecutiveFailures  int64
	LastCheckAt          *int64
	LastLatencyMs        *int64
	LastMessage          *string
	LastSignalAt         *int64
	CertExpiresAt        *int64
	LastCertAlertDays    *int64
	CreatedAt            int64
	GroupName            string
}

const columns = `id, name, type, config, interval_seconds, timeout_seconds, retries, retry_interval_seconds,
  push_token, status, status_since, consecutive_failures, last_check_at, last_latency_ms, last_message,
  last_signal_at, cert_expires_at, last_cert_alert_days, created_at, group_name`

func scanRow(s store.Scanner) (Row, error) {
	var r Row
	err := s.Scan(&r.ID, &r.Name, &r.Type, &r.Config, &r.IntervalSeconds, &r.TimeoutSeconds, &r.Retries,
		&r.RetryIntervalSeconds, &r.PushToken, &r.Status, &r.StatusSince, &r.ConsecutiveFailures, &r.LastCheckAt,
		&r.LastLatencyMs, &r.LastMessage, &r.LastSignalAt, &r.CertExpiresAt, &r.LastCertAlertDays, &r.CreatedAt, &r.GroupName)
	return r, err
}

// ParseConfig reads the stored configuration.
func (r *Row) ParseConfig() (model.MonitorConfig, error) {
	var c model.MonitorConfig
	if err := json.Unmarshal([]byte(r.Config), &c); err != nil {
		return c, fmt.Errorf("configuration of monitor %s: %w", r.ID, err)
	}
	return c, nil
}

func (r *Row) runtime() state.Runtime {
	return state.Runtime{
		Status:              r.Status,
		StatusSince:         r.StatusSince,
		ConsecutiveFailures: r.ConsecutiveFailures,
		CertExpiresAt:       r.CertExpiresAt,
		LastCertAlertDays:   r.LastCertAlertDays,
	}
}

type Applied struct {
	Row    *Row
	Alerts []state.Alert
	Retry  bool
}

const (
	hourMs            int64 = 60 * 60 * 1000
	maxHistoryBuckets int64 = 300
	beatPoints              = 60
	// StatusBarCount sections of StatusBarMs make the 24-hour bars. With the usual 60 s interval each
	// section holds about 30 checks, and a 5-minute outage is still its own section, while 24 hourly
	// bars would hide it. The sections start at multiples of 30 minutes since the epoch, so they stay
	// put between requests and fall on full and half hours in every common time zone.
	StatusBarCount       = 48
	StatusBarMs    int64 = 30 * 60 * 1000
)

var rangeMs = map[string]int64{"1h": hourMs, "24h": format.DayMs, "7d": 7 * format.DayMs, "30d": 30 * format.DayMs}

func certWarnDays(c model.MonitorConfig) int64 {
	switch c.Type {
	case "http":
		return c.CertWarnDays
	case "certificate":
		return c.WarnDays
	}
	return 0
}

func hostAndPort(host, port string) string {
	if js.IsIP(host) == 6 {
		return "[" + host + "]:" + port
	}
	return host + ":" + port
}

// certTarget is where the certificate state of a monitor comes from, or "" without a certificate.
func certTarget(c model.MonitorConfig) string {
	switch c.Type {
	case "certificate":
		return hostAndPort(strings.ToLower(c.Host), fmt.Sprint(c.Port))
	case "http":
		u, err := weburl.Parse(c.URL)
		if err != nil || u.Protocol() != "https:" {
			return ""
		}
		port := u.Port()
		if port == "" {
			port = "443"
		}
		return u.Hostname() + ":" + port
	}
	return ""
}

// Target is the human readable target, e.g. the URL or host:port. Never shown publicly.
func Target(c model.MonitorConfig) string {
	switch c.Type {
	case "http":
		u, err := weburl.Parse(c.URL)
		if err != nil {
			return ""
		}
		return u.WithoutCredentials()
	case "tcp", "certificate":
		return hostAndPort(c.Host, fmt.Sprint(c.Port))
	case "ping":
		return c.Host
	case "dns":
		return c.Host + " (" + c.RecordType + ")"
	case "push":
		return "Push"
	}
	return ""
}

// CertHost is the host a certificate belongs to, for alert texts.
func CertHost(c model.MonitorConfig, fallback string) string {
	switch c.Type {
	case "certificate":
		return c.Host
	case "http":
		if u, err := weburl.Parse(c.URL); err == nil {
			return u.Hostname()
		}
	}
	return fallback
}

// groupKey normalises to NFC as well, so the same umlaut typed on another system is the same name.
func groupKey(name string) string {
	return cases.Lower(language.German).String(norm.NFC.String(name))
}

type Store struct{ db *store.DB }

func NewStore(db *store.DB) *Store { return &Store{db} }

func (s *Store) List() ([]Row, error) {
	return store.All(s.db, scanRow, "SELECT "+columns+" FROM monitors ORDER BY name COLLATE NOCASE, id")
}

// Get returns nil for an unknown id.
func (s *Store) Get(id string) (*Row, error) {
	return store.One(s.db, scanRow, "SELECT "+columns+" FROM monitors WHERE id = ?", id)
}

func (s *Store) GetByPushToken(token string) (*Row, error) {
	return store.One(s.db, scanRow, "SELECT "+columns+" FROM monitors WHERE push_token = ?", token)
}

func newPushToken() string {
	raw := make([]byte, 32)
	_, _ = rand.Read(raw) // never fails, see crypto/rand
	return base64.RawURLEncoding.EncodeToString(raw)
}

func (s *Store) Create(input model.MonitorInput, now int64) (*Row, error) {
	id := uuid.NewString()
	config, err := js.JSON(input.Config)
	if err != nil {
		return nil, err
	}
	var token *string
	if input.Config.Type == "push" {
		token = model.Ptr(newPushToken())
	}
	err = s.db.Transaction(func() error {
		group := ""
		if input.Group != nil {
			if group, err = s.spelling(*input.Group, "id", id); err != nil {
				return err
			}
		}
		err := s.db.Run(`INSERT INTO monitors (id, name, type, config, interval_seconds, timeout_seconds, retries,
			  retry_interval_seconds, push_token, status, status_since, created_at, group_name)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
			id, input.Name, input.Config.Type, string(config), input.IntervalSeconds, input.TimeoutSeconds, input.Retries,
			input.RetryIntervalSeconds, token, now, now, group)
		if err != nil {
			return err
		}
		return s.setChannels(id, input.ChannelIDs)
	})
	if err != nil {
		return nil, err
	}
	return s.Get(id)
}

// Update returns nil for an unknown id.
func (s *Store) Update(id string, input model.MonitorInput, now int64) (*Row, error) {
	existing, err := s.Get(id)
	if err != nil || existing == nil {
		return nil, err
	}
	old, err := existing.ParseConfig()
	if err != nil {
		return nil, err
	}
	config, err := js.JSON(input.Config)
	if err != nil {
		return nil, err
	}
	typeChanged := input.Config.Type != existing.Type
	// Certificate state belongs to the old target. Any other edit (keyword, accepted codes) keeps it,
	// or the alarms already sent would all be sent again.
	certExpiresAt, lastCertAlertDays := existing.CertExpiresAt, existing.LastCertAlertDays
	if typeChanged || certTarget(input.Config) != certTarget(old) {
		certExpiresAt, lastCertAlertDays = nil, nil
	}
	var token *string
	if input.Config.Type == "push" {
		if token = existing.PushToken; token == nil {
			token = model.Ptr(newPushToken())
		}
	}

	err = s.db.Transaction(func() error {
		group := existing.GroupName
		if input.Group != nil {
			if group, err = s.spelling(*input.Group, "id", id); err != nil {
				return err
			}
		}
		err := s.db.Run(`UPDATE monitors SET name = ?, type = ?, config = ?, interval_seconds = ?, timeout_seconds = ?,
			  retries = ?, retry_interval_seconds = ?, push_token = ?, consecutive_failures = 0,
			  cert_expires_at = ?, last_cert_alert_days = ?, group_name = ?
			WHERE id = ?`,
			input.Name, input.Config.Type, string(config), input.IntervalSeconds, input.TimeoutSeconds, input.Retries,
			input.RetryIntervalSeconds, token, certExpiresAt, lastCertAlertDays, group, id)
		if err != nil {
			return err
		}
		if err := s.setChannels(id, input.ChannelIDs); err != nil {
			return err
		}
		if typeChanged {
			return s.startOver(existing, now)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return s.Get(id)
}

// startOver: after a type change nothing known about the monitor still applies, so it counts as new.
// A push monitor gets its chance to send a first signal, instead of a false alarm for a signal it
// never knew to send. An open incident ends silently, as with pausing.
func (s *Store) startOver(existing *Row, now int64) error {
	status, since := "pending", now
	if existing.Status == "paused" {
		status, since = "paused", existing.StatusSince
	}
	err := s.db.Run(`UPDATE monitors SET status = ?, status_since = ?, last_check_at = NULL, last_latency_ms = NULL,
		last_message = NULL, last_signal_at = NULL WHERE id = ?`, status, since, existing.ID)
	if err != nil {
		return err
	}
	return s.applyIncident(existing.ID, state.IncidentClose, now, "")
}

func (s *Store) Delete(id string) (bool, error) {
	result, err := s.db.Exec("DELETE FROM monitors WHERE id = ?", id)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n > 0, err
}

// ── Groups ─────────────────────────────────────────────────────────────

// spelling gives name the spelling of an existing group that differs only in case: "homelab" joins
// "HomeLab". An exact match always wins. Groups are looked up among the monitors whose column is not
// except: a monitor's own old name must not bind a case fix.
func (s *Store) spelling(name, column, except string) (string, error) {
	if name == "" {
		return "", nil
	}
	existing, err := store.All(s.db, store.Value[string],
		"SELECT DISTINCT group_name FROM monitors WHERE group_name != '' AND "+column+" != ? ORDER BY group_name", except)
	if err != nil || slices.Contains(existing, name) {
		return name, err
	}
	key := groupKey(name)
	for _, group := range existing {
		if groupKey(group) == key {
			return group, nil
		}
	}
	return name, nil
}

// RenameGroup renames a group, merging it into an existing one of that name. found is false when no
// monitor uses from. Only the group changes: a running retry or an open incident is not affected.
func (s *Store) RenameGroup(from, to string) (group string, rows []Row, found bool, err error) {
	err = s.db.Transaction(func() error {
		members, err := store.All(s.db, store.Value[string], "SELECT id FROM monitors WHERE group_name = ?", from)
		if err != nil || len(members) == 0 {
			return err
		}
		found = true
		if group, err = s.spelling(to, "group_name", from); err != nil || group == from {
			return err
		}
		if err := s.db.Run("UPDATE monitors SET group_name = ? WHERE group_name = ?", group, from); err != nil {
			return err
		}
		for _, id := range members {
			row, err := s.Get(id)
			if err != nil {
				return err
			}
			rows = append(rows, *row)
		}
		return nil
	})
	return group, rows, found, err
}

func (s *Store) ChannelIDs(id string) ([]string, error) {
	ids, err := store.All(s.db, store.Value[string], "SELECT channel_id FROM monitor_channels WHERE monitor_id = ?", id)
	if ids == nil {
		ids = []string{}
	}
	return ids, err
}

func (s *Store) setChannels(id string, channelIDs []string) error {
	if err := s.db.Run("DELETE FROM monitor_channels WHERE monitor_id = ?", id); err != nil {
		return err
	}
	for _, channelID := range channelIDs {
		if err := s.db.Run("INSERT OR IGNORE INTO monitor_channels (monitor_id, channel_id) VALUES (?, ?)", id, channelID); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) writeRuntime(id string, r state.Runtime) error {
	return s.db.Run(`UPDATE monitors SET status = ?, status_since = ?, consecutive_failures = ?,
		cert_expires_at = ?, last_cert_alert_days = ? WHERE id = ?`,
		r.Status, r.StatusSince, r.ConsecutiveFailures, r.CertExpiresAt, r.LastCertAlertDays, id)
}

func (s *Store) applyIncident(id string, incident state.Incident, at int64, cause string) error {
	switch incident {
	case state.IncidentOpen:
		return s.db.Run("INSERT INTO incidents (id, monitor_id, started_at, resolved_at, cause) VALUES (?, ?, ?, NULL, ?)",
			uuid.NewString(), id, at, cause)
	case state.IncidentClose:
		return s.db.Run("UPDATE incidents SET resolved_at = ? WHERE monitor_id = ? AND resolved_at IS NULL", at, id)
	}
	return nil
}

type ApplyOptions struct {
	// Signal marks a signal received from a push monitor.
	Signal bool
	// IgnoreRetries makes a failure count at once.
	IgnoreRetries bool
	// From is the state to go on from instead of the stored one, see Memory.
	From *Memory
}

// Memory is the state of a monitor while its results could not be written (a full disk): what was
// reported from memory. Cause belongs to an outage that began then.
type Memory struct {
	Runtime state.Runtime
	Cause   string
}

// catchUp brings the stored state to what was reported from memory: the runtime, and the incident that
// memory opened or ended meanwhile.
func (s *Store) catchUp(id string, from *Memory) error {
	if err := s.writeRuntime(id, from.Runtime); err != nil {
		return err
	}
	open, err := store.One(s.db, store.Value[int], "SELECT COUNT(*) FROM incidents WHERE monitor_id = ? AND resolved_at IS NULL", id)
	if err != nil {
		return err
	}
	switch down := from.Runtime.Status == "down"; {
	case down && *open == 0:
		return s.applyIncident(id, state.IncidentOpen, from.Runtime.StatusSince, from.Cause)
	case !down && *open > 0:
		return s.applyIncident(id, state.IncidentClose, from.Runtime.StatusSince, "")
	}
	return nil
}

// Next is the transition ApplyResult would write, worked out from base without the database.
func Next(row *Row, base state.Runtime, result state.Outcome, options ApplyOptions) (state.Transition, error) {
	config, err := row.ParseConfig()
	if err != nil {
		return state.Transition{}, err
	}
	input := state.Input{Runtime: base, Retries: row.Retries, CertWarnDays: certWarnDays(config)}
	if options.IgnoreRetries {
		input.Retries = 0
	}
	return state.Next(input, result), nil
}

// Runtime is the part of the row the state machine works on.
func (r *Row) Runtime() state.Runtime { return r.runtime() }

// WithResult is a copy of the row as ApplyResult would leave it, for when it could not be written.
func (r *Row) WithResult(next state.Runtime, result state.Outcome) *Row {
	c := *r
	c.Status, c.StatusSince, c.ConsecutiveFailures = next.Status, next.StatusSince, next.ConsecutiveFailures
	c.CertExpiresAt, c.LastCertAlertDays = next.CertExpiresAt, next.LastCertAlertDays
	c.LastCheckAt, c.LastLatencyMs, c.LastMessage = &result.At, result.LatencyMs, &result.Message
	return &c
}

// ApplyResult runs the state machine for one check result and persists the outcome atomically. It
// returns nil when the monitor is gone or paused, so a late result changes nothing.
func (s *Store) ApplyResult(id string, result state.Outcome, options ApplyOptions) (*Applied, error) {
	var applied *Applied
	err := s.db.Transaction(func() error {
		row, err := s.Get(id)
		if err != nil || row == nil || row.Status == "paused" {
			return err
		}
		base := row.runtime()
		if options.From != nil {
			if err := s.catchUp(id, options.From); err != nil {
				return err
			}
			base = options.From.Runtime
		}
		next, err := Next(row, base, result, options)
		if err != nil {
			return err
		}

		if err := s.writeRuntime(id, next.State); err != nil {
			return err
		}
		err = s.db.Run(`UPDATE monitors SET last_check_at = ?, last_latency_ms = ?, last_message = ?,
			  last_signal_at = CASE WHEN ? THEN ? ELSE last_signal_at END
			WHERE id = ?`, result.At, result.LatencyMs, result.Message, options.Signal, result.At, id)
		if err != nil {
			return err
		}
		message := &result.Message
		if next.Heartbeat == "up" {
			message = nil
		}
		err = s.db.Run("INSERT INTO heartbeats (monitor_id, at, status, latency_ms, message) VALUES (?, ?, ?, ?, ?)",
			id, result.At, next.Heartbeat, result.LatencyMs, message)
		if err != nil {
			return err
		}
		if err := s.countBucket(id, result.At, next.Heartbeat); err != nil {
			return err
		}
		// Attempts inside the retry budget do not count towards uptime.
		if next.Heartbeat != "pending" {
			if err := s.countDay(id, next.Heartbeat != "down", result); err != nil {
				return err
			}
		}
		if err := s.applyIncident(id, next.Incident, result.At, next.Cause); err != nil {
			return err
		}
		applied = &Applied{Alerts: next.Alerts, Retry: next.Retry}
		applied.Row, err = s.Get(id)
		return err
	})
	if err != nil {
		return nil, err
	}
	return applied, nil
}

func (s *Store) countDay(id string, up bool, result state.Outcome) error {
	var ups, downs, latency, latencies int64
	if up {
		ups = 1
		if result.LatencyMs != nil {
			latency, latencies = *result.LatencyMs, 1
		}
	} else {
		downs = 1
	}
	return s.db.Run(`INSERT INTO daily_stats (monitor_id, day, up_checks, down_checks, latency_sum, latency_count)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (monitor_id, day) DO UPDATE SET
		  up_checks = up_checks + excluded.up_checks,
		  down_checks = down_checks + excluded.down_checks,
		  latency_sum = latency_sum + excluded.latency_sum,
		  latency_count = latency_count + excluded.latency_count`,
		id, format.DayKey(result.At, 0), ups, downs, latency, latencies)
}

// Pause returns nil for an unknown id, and an already paused monitor unchanged.
func (s *Store) Pause(id string, at int64) (*Row, error) {
	return s.change(id, func(row *Row) error {
		if row.Status == "paused" {
			return nil
		}
		next, incident := state.Pause(row.runtime(), at)
		if err := s.writeRuntime(id, next); err != nil {
			return err
		}
		return s.applyIncident(id, incident, at, "")
	})
}

func (s *Store) Resume(id string, at int64) (*Row, error) {
	return s.change(id, func(row *Row) error {
		if row.Status != "paused" {
			return nil
		}
		return s.writeRuntime(id, state.Resume(row.runtime(), at))
	})
}

func (s *Store) change(id string, fn func(*Row) error) (changed *Row, err error) {
	err = s.db.Transaction(func() error {
		row, err := s.Get(id)
		if err != nil || row == nil {
			return err
		}
		if err := fn(row); err != nil {
			return err
		}
		changed, err = s.Get(id)
		return err
	})
	return changed, err
}

// ── Read models ────────────────────────────────────────────────────────

type Count struct{ Good, Bad int64 }

func scanCount(s store.Scanner) (Count, error) {
	var c Count
	err := s.Scan(&c.Good, &c.Bad)
	return c, err
}

// uptimeSince counts the checks after since: whole half hours from status_buckets, and the checks of
// the half hour since falls into one by one.
func (s *Store) uptimeSince(id string, since int64) (*float64, error) {
	edge := (since/StatusBarMs + 1) * StatusBarMs
	c, err := scanCount(s.db.QueryRow(`SELECT
		  (SELECT COALESCE(SUM(up + warn), 0) FROM status_buckets WHERE monitor_id = :id AND start >= :edge) +
		  (SELECT COALESCE(SUM(status IN ('up', 'warn')), 0) FROM heartbeats WHERE monitor_id = :id AND at > :since AND at < :edge),
		  (SELECT COALESCE(SUM(down), 0) FROM status_buckets WHERE monitor_id = :id AND start >= :edge) +
		  (SELECT COALESCE(SUM(status = 'down'), 0) FROM heartbeats WHERE monitor_id = :id AND at > :since AND at < :edge)`,
		sql.Named("id", id), sql.Named("since", since), sql.Named("edge", edge)))
	return format.Percent(c.Good, c.Good+c.Bad), err
}

// countBucket adds a check to the running totals of its half hour.
func (s *Store) countBucket(id string, at int64, status string) error {
	var up, warn, down int
	switch status {
	case "up":
		up = 1
	case "warn":
		warn = 1
	case "down":
		down = 1
	default:
		return nil
	}
	return s.db.Run(`INSERT INTO status_buckets (monitor_id, start, up, warn, down) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (monitor_id, start) DO UPDATE SET up = up + excluded.up, warn = warn + excluded.warn, down = down + excluded.down`,
		id, at/StatusBarMs*StatusBarMs, up, warn, down)
}

// bucketDays is how far back the running totals go: a day, and a day of margin for clocks.
const bucketDays = 2

// RebuildBuckets counts the running totals anew from the heartbeats. On every start, because a version
// that does not keep them may have run on this database, and demo data is written directly.
func (s *Store) RebuildBuckets(now int64) error {
	return s.db.Transaction(func() error {
		if err := s.db.Run("DELETE FROM status_buckets"); err != nil {
			return err
		}
		return s.db.Run(`INSERT INTO status_buckets (monitor_id, start, up, warn, down)
			SELECT h.monitor_id, h.at / :width * :width, SUM(h.status = 'up'), SUM(h.status = 'warn'), SUM(h.status = 'down')
			FROM monitors m CROSS JOIN heartbeats h ON h.monitor_id = m.id AND h.at >= :from
			WHERE h.status IN ('up', 'warn', 'down')
			GROUP BY h.monitor_id, h.at / :width`,
			sql.Named("width", StatusBarMs), sql.Named("from", (now-bucketDays*format.DayMs)/StatusBarMs*StatusBarMs))
	})
}

// PruneBuckets drops the running totals nobody asks for any more.
func (s *Store) PruneBuckets(now int64) error {
	return s.db.Run("DELETE FROM status_buckets WHERE start < ?", now-bucketDays*format.DayMs)
}

// UptimeDays is the uptime over the last days calendar days, today included, from the daily totals.
func (s *Store) UptimeDays(id string, days int, now int64) (*float64, error) {
	c, err := scanCount(s.db.QueryRow(`SELECT COALESCE(SUM(up_checks), 0), COALESCE(SUM(down_checks), 0)
		FROM daily_stats WHERE monitor_id = ? AND day >= ?`, id, format.DayKey(now, -(days-1))))
	return format.Percent(c.Good, c.Good+c.Bad), err
}

func (s *Store) beats(id string) ([]model.Beat, error) {
	beats, err := store.All(s.db, func(r store.Scanner) (model.Beat, error) {
		var b model.Beat
		err := r.Scan(&b.At, &b.Status, &b.LatencyMs, &b.Message)
		switch b.Status {
		case "up":
			b.Message = nil
		case "warn", "pending", "down":
		default:
			b.Status = "down"
		}
		return b, err
	}, "SELECT at, status, latency_ms, message FROM heartbeats WHERE monitor_id = ? ORDER BY at DESC, id DESC LIMIT ?", id, beatPoints)
	if beats == nil {
		beats = []model.Beat{}
	}
	slices.Reverse(beats)
	return beats, err
}

func (s *Store) Summary(row *Row, now int64) (model.MonitorSummary, error) {
	config, err := row.ParseConfig()
	if err != nil {
		return model.MonitorSummary{}, err
	}
	uptime, err := s.uptimeSince(row.ID, now-format.DayMs)
	if err != nil {
		return model.MonitorSummary{}, err
	}
	beats, err := s.beats(row.ID)
	if err != nil {
		return model.MonitorSummary{}, err
	}
	retrying := row.ConsecutiveFailures
	if row.Status == "down" {
		retrying = 0
	}
	return model.MonitorSummary{
		ID: row.ID, Name: row.Name, Type: row.Type, Target: Target(config), Group: row.GroupName,
		Status: row.Status, StatusSince: row.StatusSince, Retrying: retrying,
		LastCheckAt: row.LastCheckAt, LastLatencyMs: row.LastLatencyMs, LastMessage: row.LastMessage,
		CertExpiresAt: row.CertExpiresAt, Uptime24h: uptime, Beats: beats,
	}, nil
}

func (s *Store) Detail(row *Row, now int64, baseURL string) (*model.MonitorDetail, error) {
	summary, err := s.Summary(row, now)
	if err != nil {
		return nil, err
	}
	d := &model.MonitorDetail{
		MonitorSummary:  summary,
		IntervalSeconds: row.IntervalSeconds, TimeoutSeconds: row.TimeoutSeconds,
		Retries: row.Retries, RetryIntervalSeconds: row.RetryIntervalSeconds,
		Config: model.RawConfig(row.Config), CreatedAt: row.CreatedAt,
	}
	var avg sql.NullFloat64
	err = s.db.QueryRow(`SELECT AVG(latency_ms) FROM heartbeats
		WHERE monitor_id = ? AND at > ? AND status IN ('up', 'warn')`, row.ID, now-format.DayMs).Scan(&avg)
	if err != nil {
		return nil, err
	}
	d.AvgLatency24hMs = rounded(avg)
	if d.ChannelIDs, err = s.ChannelIDs(row.ID); err != nil {
		return nil, err
	}
	if row.PushToken != nil && *row.PushToken != "" {
		d.PushURL = model.Ptr(baseURL + "/api/push/" + *row.PushToken)
	}
	for days, target := range map[int]**float64{7: &d.Uptime7d, 30: &d.Uptime30d, 90: &d.Uptime90d} {
		if *target, err = s.UptimeDays(row.ID, days, now); err != nil {
			return nil, err
		}
	}
	return d, nil
}

func rounded(v sql.NullFloat64) *int64 {
	if !v.Valid {
		return nil
	}
	return model.Ptr(js.Round(v.Float64))
}

// History has at most 300 buckets, oldest first. name is one of 1h, 24h, 7d, 30d.
func (s *Store) History(id, name string, now int64) ([]model.HistoryPoint, error) {
	span := rangeMs[name]
	width := (span + maxHistoryBuckets - 1) / maxHistoryBuckets
	from := now - span
	points, err := store.All(s.db, func(r store.Scanner) (model.HistoryPoint, error) {
		var p model.HistoryPoint
		var bucket int64
		var avg sql.NullFloat64
		err := r.Scan(&bucket, &avg, &p.MinMs, &p.MaxMs, &p.Up, &p.Warn, &p.Down)
		p.At = from + bucket*width
		p.AvgMs = rounded(avg)
		return p, err
	}, `SELECT CAST((at - :from - 1) / :width AS INTEGER) AS bucket,
		  AVG(CASE WHEN status IN ('up', 'warn') THEN latency_ms END),
		  MIN(CASE WHEN status IN ('up', 'warn') THEN latency_ms END),
		  MAX(CASE WHEN status IN ('up', 'warn') THEN latency_ms END),
		  SUM(status IN ('up', 'warn')), SUM(status = 'warn'), SUM(status = 'down')
		FROM heartbeats
		WHERE monitor_id = :id AND at > :from AND at <= :now AND status != 'pending'
		GROUP BY bucket ORDER BY bucket`,
		sql.Named("id", id), sql.Named("from", from), sql.Named("width", width), sql.Named("now", now))
	if points == nil {
		points = []model.HistoryPoint{}
	}
	return points, err
}

// StatusBars are the 24-hour bars of every monitor, in one query. Monitors without checks in the
// window are missing from the map; EmptyStatusBars gives them the all-zero sections.
func (s *Store) StatusBars(now int64) (map[string][]model.StatusBar, error) {
	first := statusBarStart(now)
	end := first + StatusBarCount*StatusBarMs
	type row struct {
		id     string
		bucket int64
		bar    model.StatusBar
	}
	rows, err := store.All(s.db, func(r store.Scanner) (row, error) {
		var v row
		err := r.Scan(&v.id, &v.bucket, &v.bar.Up, &v.bar.Warn, &v.bar.Down)
		return v, err
	}, `SELECT b.monitor_id, (b.start - :first) / :width, b.up, b.warn, b.down
		FROM monitors m CROSS JOIN status_buckets b ON b.monitor_id = m.id AND b.start >= :first AND b.start < :end`,
		sql.Named("first", first), sql.Named("end", end), sql.Named("width", StatusBarMs))
	if err != nil {
		return nil, err
	}
	bars := map[string][]model.StatusBar{}
	for _, v := range rows {
		list := bars[v.id]
		if list == nil {
			list = EmptyStatusBars(now)
			bars[v.id] = list
		}
		if v.bucket < 0 || v.bucket >= int64(len(list)) {
			continue
		}
		bar := &list[v.bucket]
		bar.Up, bar.Warn, bar.Down = v.bar.Up, v.bar.Warn, v.bar.Down
	}
	return bars, nil
}

func (s *Store) Incidents(id string, limit int) ([]model.Incident, error) {
	list, err := store.All(s.db, func(r store.Scanner) (model.Incident, error) {
		var i model.Incident
		err := r.Scan(&i.ID, &i.MonitorID, &i.StartedAt, &i.ResolvedAt, &i.Cause)
		return i, err
	}, `SELECT id, monitor_id, started_at, resolved_at, cause FROM incidents
		WHERE monitor_id = ? ORDER BY started_at DESC, id LIMIT ?`, id, limit)
	if list == nil {
		list = []model.Incident{}
	}
	return list, err
}

// DailyStats are the totals per day from fromDay on, keyed by day.
func (s *Store) DailyStats(id, fromDay string) (map[string]Count, error) {
	out := map[string]Count{}
	_, err := store.All(s.db, func(r store.Scanner) (struct{}, error) {
		var day string
		var c Count
		err := r.Scan(&day, &c.Good, &c.Bad)
		out[day] = c
		return struct{}{}, err
	}, "SELECT day, up_checks, down_checks FROM daily_stats WHERE monitor_id = ? AND day >= ?", id, fromDay)
	return out, err
}

// SpanStats counts checks per span of size ms from start, keyed by the span's index. Attempts inside
// the retry budget count for neither side, as in the daily totals.
func (s *Store) SpanStats(id string, start, size, count int64) (map[int64]Count, error) {
	out := map[int64]Count{}
	_, err := store.All(s.db, func(r store.Scanner) (struct{}, error) {
		var span int64
		var c Count
		err := r.Scan(&span, &c.Good, &c.Bad)
		out[span] = c
		return struct{}{}, err
	}, `SELECT CAST((at - ?) / ? AS INTEGER) AS span, SUM(status IN ('up', 'warn')), SUM(status = 'down')
		FROM heartbeats WHERE monitor_id = ? AND at >= ? AND at < ? GROUP BY span`, start, size, id, start, start+size*count)
	return out, err
}

type PublicIncident struct {
	MonitorID  string
	StartedAt  int64
	ResolvedAt *int64
}

// RecentIncidents are the newest incidents across several monitors, for the public page.
func (s *Store) RecentIncidents(ids []string, since int64, limit int) ([]PublicIncident, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	args := make([]any, 0, len(ids)+2)
	for _, id := range ids {
		args = append(args, id)
	}
	args = append(args, since, limit)
	return store.All(s.db, func(r store.Scanner) (PublicIncident, error) {
		var i PublicIncident
		err := r.Scan(&i.MonitorID, &i.StartedAt, &i.ResolvedAt)
		return i, err
	}, `SELECT monitor_id, started_at, resolved_at FROM incidents
		WHERE monitor_id IN (`+strings.TrimSuffix(strings.Repeat("?, ", len(ids)), ", ")+`) AND started_at >= ?
		ORDER BY started_at DESC LIMIT ?`, args...)
}

// statusBarStart is the start of the oldest of the 48 sections whose last one contains now.
func statusBarStart(now int64) int64 {
	return (now/StatusBarMs - (StatusBarCount - 1)) * StatusBarMs
}

// EmptyStatusBars are the 48 sections up to now with all counts 0.
func EmptyStatusBars(now int64) []model.StatusBar {
	first := statusBarStart(now)
	bars := make([]model.StatusBar, StatusBarCount)
	for i := range bars {
		at := first + int64(i)*StatusBarMs
		bars[i] = model.StatusBar{At: at, End: at + StatusBarMs}
	}
	return bars
}
