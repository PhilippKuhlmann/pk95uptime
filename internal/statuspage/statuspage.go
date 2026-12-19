// Package statuspage stores the status pages and builds what the public sees of them.
package statuspage

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"slices"
	"time"

	"github.com/google/uuid"

	"pk95uptime/internal/auth"
	"pk95uptime/internal/format"
	"pk95uptime/internal/js"
	"pk95uptime/internal/model"
	"pk95uptime/internal/monitors"
	"pk95uptime/internal/store"
)

const (
	MaxPages = 50

	keySecretKey              = "status_page_key_secret"
	publicCacheMs       int64 = 30_000
	hourMs              int64 = 60 * 60 * 1000
	minIncidentLookback       = 7 * format.DayMs
	maxPublicIncidents        = 20
	defaultRange              = "90d"
)

// span says how a range is cut: the short ones into hours or six-hour spans, the long ones into
// calendar days (hours 0).
type span struct{ count, hours, length int64 }

var ranges = map[string]span{
	"24h": {24, 1, format.DayMs},
	"7d":  {28, 6, 7 * format.DayMs},
	"30d": {30, 0, 30 * format.DayMs},
	"90d": {90, 0, 90 * format.DayMs},
}

type cached struct {
	expiresAt int64
	body      *model.PublicStatus
}

// Service belongs to the holder of the loop lock.
type Service struct {
	db       *store.DB
	monitors *monitors.Store
	now      func() int64
	cache    map[string]cached
}

func NewService(db *store.DB, m *monitors.Store, now func() int64) *Service {
	return &Service{db, m, now, map[string]cached{}}
}

const columns = "SELECT id, slug, enabled, title, description, period, monitors, created_at FROM status_pages"

func scan(r store.Scanner) (model.StatusPage, error) {
	var p model.StatusPage
	var list string
	if err := r.Scan(&p.ID, &p.Slug, &p.Enabled, &p.Title, &p.Description, &p.Range, &list, &p.CreatedAt); err != nil {
		return p, err
	}
	// A broken list shows as an empty page rather than taking the admin view down.
	if json.Unmarshal([]byte(list), &p.Monitors) != nil || p.Monitors == nil {
		p.Monitors = []model.StatusPageMonitor{}
	}
	if _, known := ranges[p.Range]; !known {
		p.Range = defaultRange
	}
	return p, nil
}

func (s *Service) List() ([]model.StatusPage, error) {
	list, err := store.All(s.db, scan, columns+" ORDER BY created_at, id")
	if list == nil {
		list = []model.StatusPage{}
	}
	return list, err
}

// Get returns nil for an unknown id.
func (s *Service) Get(id string) (*model.StatusPage, error) {
	return store.One(s.db, scan, columns+" WHERE id = ?", id)
}

func (s *Service) Count() (int, error) {
	var n int
	err := s.db.QueryRow("SELECT COUNT(*) FROM status_pages").Scan(&n)
	return n, err
}

// SlugTaken is true when another page already has this address. Addresses differ in more than case.
func (s *Service) SlugTaken(slug, exceptID string) (bool, error) {
	id, err := store.One(s.db, store.Value[string], "SELECT id FROM status_pages WHERE slug = ? COLLATE NOCASE", slug)
	return id != nil && *id != exceptID, err
}

func (s *Service) Create(input model.StatusPageInput, now int64) (*model.StatusPage, error) {
	list, err := js.JSON(input.Monitors)
	if err != nil {
		return nil, err
	}
	id := uuid.NewString()
	err = s.db.Run("INSERT INTO status_pages (id, slug, enabled, title, description, period, monitors, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		id, input.Slug, input.Enabled, input.Title, input.Description, input.Range, string(list), now)
	if err != nil {
		return nil, err
	}
	s.Invalidate()
	return s.Get(id)
}

// Update returns nil for an unknown id.
func (s *Service) Update(id string, input model.StatusPageInput) (*model.StatusPage, error) {
	list, err := js.JSON(input.Monitors)
	if err != nil {
		return nil, err
	}
	err = s.db.Run("UPDATE status_pages SET slug = ?, enabled = ?, title = ?, description = ?, period = ?, monitors = ? WHERE id = ?",
		input.Slug, input.Enabled, input.Title, input.Description, input.Range, string(list), id)
	if err != nil {
		return nil, err
	}
	s.Invalidate()
	return s.Get(id)
}

func (s *Service) Delete(id string) error {
	s.Invalidate()
	return s.db.Run("DELETE FROM status_pages WHERE id = ?", id)
}

// RemoveMonitor takes a deleted monitor off every page, so it does not linger as a dead entry.
func (s *Service) RemoveMonitor(monitorID string) error {
	s.Invalidate()
	pages, err := s.List()
	if err != nil {
		return err
	}
	for _, page := range pages {
		rest := slices.DeleteFunc(slices.Clone(page.Monitors), func(m model.StatusPageMonitor) bool { return m.MonitorID == monitorID })
		if len(rest) == len(page.Monitors) {
			continue
		}
		list, err := js.JSON(rest)
		if err != nil {
			return err
		}
		if err := s.db.Run("UPDATE status_pages SET monitors = ? WHERE id = ?", string(list), page.ID); err != nil {
			return err
		}
	}
	return nil
}

// Invalidate makes the next public request see the current state.
func (s *Service) Invalidate() { clear(s.cache) }

func publicStatus(status string) string {
	switch status {
	case "up":
		return "operational"
	case "warn":
		return "degraded"
	case "down":
		return "outage"
	case "paused":
		return "paused"
	}
	return "unknown"
}

func overall(statuses []string) string {
	for _, status := range []string{"outage", "degraded", "operational"} {
		if slices.Contains(statuses, status) {
			return status
		}
	}
	if len(statuses) == 0 || slices.Contains(statuses, "unknown") {
		return "unknown"
	}
	return "paused"
}

func (s *Service) keySecret() (string, error) {
	const query = "SELECT value FROM settings WHERE key = ?"
	secret, err := store.One(s.db, store.Value[string], query, keySecretKey)
	if err != nil {
		return "", err
	}
	if secret != nil && *secret != "" {
		return *secret, nil
	}
	created := auth.RandomToken(32)
	return created, s.db.Run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", keySecretKey, created)
}

// publicKey is a stable, opaque key per entry. Without the secret it cannot be tied to a monitor id.
func publicKey(secret, monitorID string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(monitorID))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))[:16]
}

// dayStart is local midnight offset days from the day of at, stepping by calendar so that daylight
// saving does not shift it.
func dayStart(at int64, offset int) int64 {
	y, m, d := time.UnixMilli(at).Date()
	return time.Date(y, m, d+offset, 0, 0, 0, 0, time.Local).UnixMilli()
}

// hourSpanStart is the start of the span of hours that contains at, on the local clock (0, 6, 12, 18
// for six).
func hourSpanStart(at, hours int64) int64 {
	t := time.UnixMilli(at)
	y, m, d := t.Date()
	if hours == 1 {
		return at - int64(t.Minute())*60_000 - int64(t.Second())*1000 - int64(t.Nanosecond()/1e6)
	}
	return time.Date(y, m, d, t.Hour()-t.Hour()%int(hours), 0, 0, 0, time.Local).UnixMilli()
}

func (s *Service) bars(monitorID string, cut span, now int64) (bars []model.PublicBar, uptime *float64, err error) {
	var sum monitors.Count
	add := func(start, end int64, c monitors.Count) {
		sum.Good += c.Good
		sum.Bad += c.Bad
		// A span without a single conclusive check has nothing to say.
		bars = append(bars, model.PublicBar{Start: start, End: end, Uptime: format.Percent(c.Good, c.Good+c.Bad)})
	}
	if cut.hours == 0 {
		first := -int(cut.count - 1)
		stats, err := s.monitors.DailyStats(monitorID, format.DayKey(now, first))
		if err != nil {
			return nil, nil, err
		}
		for offset := first; offset <= 0; offset++ {
			add(dayStart(now, offset), dayStart(now, offset+1), stats[format.DayKey(now, offset)])
		}
	} else {
		size := cut.hours * hourMs
		first := hourSpanStart(now, cut.hours) - (cut.count-1)*size
		stats, err := s.monitors.SpanStats(monitorID, first, size, cut.count)
		if err != nil {
			return nil, nil, err
		}
		for i := range cut.count {
			add(first+i*size, first+(i+1)*size, stats[i])
		}
	}
	return bars, format.Percent(sum.Good, sum.Good+sum.Bad), nil
}

// build works field by field from the page and aggregates: nothing from the monitor row (target,
// message, latency, id) has a path into the result.
func (s *Service) build(page *model.StatusPage, now int64) (*model.PublicStatus, error) {
	cut := ranges[page.Range]
	secret, err := s.keySecret()
	if err != nil {
		return nil, err
	}
	body := &model.PublicStatus{
		Enabled:     true,
		Title:       page.Title,
		Description: page.Description,
		Range:       page.Range,
		UpdatedAt:   now,
		Groups:      []model.PublicGroup{},
		Incidents:   []model.PublicIncident{},
	}
	names := map[string]string{}
	var ids, statuses []string
	for _, entry := range page.Monitors {
		row, err := s.monitors.Get(entry.MonitorID)
		if err != nil {
			return nil, err
		}
		if row == nil {
			continue
		}
		status := publicStatus(row.Status)
		statuses = append(statuses, status)
		if _, seen := names[row.ID]; !seen {
			ids = append(ids, row.ID)
		}
		names[row.ID] = entry.PublicName
		i := slices.IndexFunc(body.Groups, func(g model.PublicGroup) bool { return g.Name == entry.Group })
		if i < 0 {
			i = len(body.Groups)
			body.Groups = append(body.Groups, model.PublicGroup{Name: entry.Group})
		}
		bars, uptime, err := s.bars(row.ID, cut, now)
		if err != nil {
			return nil, err
		}
		body.Groups[i].Monitors = append(body.Groups[i].Monitors,
			model.PublicMonitor{Key: publicKey(secret, row.ID), Name: entry.PublicName, Status: status, Uptime: uptime, Bars: bars})
	}
	body.Overall = overall(statuses)
	incidents, err := s.monitors.RecentIncidents(ids, now-max(cut.length, minIncidentLookback), maxPublicIncidents)
	if err != nil {
		return nil, err
	}
	for _, incident := range incidents {
		body.Incidents = append(body.Incidents, model.PublicIncident{MonitorName: names[incident.MonitorID], StartedAt: incident.StartedAt, ResolvedAt: incident.ResolvedAt})
	}
	return body, nil
}

// Public returns the enabled page at this address, or nil. An empty slug means the first enabled
// page, for links to plain /status.
func (s *Service) Public(slug string) (*model.PublicStatus, error) {
	var page *model.StatusPage
	var err error
	if slug == "" {
		page, err = store.One(s.db, scan, columns+" WHERE enabled = 1 ORDER BY created_at, id LIMIT 1")
	} else {
		page, err = store.One(s.db, scan, columns+" WHERE slug = ? COLLATE NOCASE", slug)
	}
	if err != nil || page == nil || !page.Enabled {
		return nil, err
	}
	now := s.now()
	if hit, ok := s.cache[page.ID]; ok && hit.expiresAt > now {
		return hit.body, nil
	}
	body, err := s.build(page, now)
	if err != nil {
		return nil, err
	}
	s.cache[page.ID] = cached{now + publicCacheMs, body}
	return body, nil
}
