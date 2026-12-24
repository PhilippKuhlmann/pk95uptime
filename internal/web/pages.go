package web

import (
	"cmp"
	"fmt"
	"html/template"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"

	"pk95uptime/internal/model"
)

// german sorts names the way people read them: ä next to a, case does not matter.
var german = collate.New(language.German, collate.IgnoreCase)

// ---------------------------------------------------------------- Monitore

// monitorDetail is GET /api/monitors/:id with the configuration readable.
type monitorDetail struct {
	model.MonitorSummary
	IntervalSeconds      int64               `json:"intervalSeconds"`
	TimeoutSeconds       int64               `json:"timeoutSeconds"`
	Retries              int64               `json:"retries"`
	RetryIntervalSeconds int64               `json:"retryIntervalSeconds"`
	Config               model.MonitorConfig `json:"config"`
	ChannelIDs           []string            `json:"channelIds"`
	PushURL              *string             `json:"pushUrl"`
	Uptime7d             *float64            `json:"uptime7d"`
	Uptime30d            *float64            `json:"uptime30d"`
	Uptime90d            *float64            `json:"uptime90d"`
	AvgLatency24hMs      *int64              `json:"avgLatency24hMs"`
	CreatedAt            int64               `json:"createdAt"`
}

type monitorRow struct {
	model.MonitorListItem
	Bars      []historyCell
	BarsLabel string
}

type monitorGroup struct {
	Name    string // "" is "Ohne Gruppe"
	Rows    []monitorRow
	Down    int
	Warn    int
	TableID string
}

// channelOption is a channel in the monitor form.
type channelOption struct {
	ID, Name, Type string
	Enabled        bool
	Default        bool
}

// monitorForm is what the dialog for a monitor needs.
type monitorForm struct {
	Types    []option
	Channels []channelOption
	Groups   []string
}

type option struct{ Value, Label string }

type monitorsView struct {
	Groups              []monitorGroup
	Total, Shown        int
	Up, Down, Warn      int
	Paused, Pending     int
	Search, Status      string
	Statuses            []option
	Offline             []model.MonitorListItem
	Form                monitorForm
	HasGroups           bool
	StatusLabel, Header string
}

var statusOrder = map[string]int{"down": 0, "warn": 1, "pending": 2, "up": 3, "paused": 4}

// statusFilters: the filter of the list (?status=).
var statusFilters = []option{
	{"", "Alle"}, {"down", "Offline"}, {"warn", "Warnung"}, {"up", "Online"}, {"pending", "Ausstehend"}, {"paused", "Pausiert"},
}

func matches(m model.MonitorSummary, needle string) bool {
	if needle == "" {
		return true
	}
	for _, s := range []string{m.Name, m.Target, m.Group} {
		if strings.Contains(strings.ToLower(s), needle) {
			return true
		}
	}
	return false
}

func (h *Handler) monitorForm(w http.ResponseWriter, r *http.Request, list []model.MonitorListItem) (monitorForm, error) {
	var channels []model.Channel
	if err := h.call(w, r, "/api/channels", &channels); err != nil {
		return monitorForm{}, err
	}
	f := monitorForm{}
	for _, t := range typeOrder {
		f.Types = append(f.Types, option{t, typeLabels[t]})
	}
	slices.SortFunc(channels, func(a, b model.Channel) int { return german.CompareString(a.Name, b.Name) })
	for _, c := range channels {
		f.Channels = append(f.Channels, channelOption{c.ID, c.Name, c.Config.Type, c.Enabled, c.DefaultForNewMonitors})
	}
	seen := map[string]bool{}
	for _, m := range list {
		if m.Group != "" && !seen[m.Group] {
			seen[m.Group] = true
			f.Groups = append(f.Groups, m.Group)
		}
	}
	slices.SortFunc(f.Groups, german.CompareString)
	return f, nil
}

func (h *Handler) monitorsPage(w http.ResponseWriter, r *http.Request) (page, error) {
	var list []model.MonitorListItem
	if err := h.call(w, r, "/api/monitors", &list); err != nil {
		return page{}, err
	}
	now := h.c.Now().UnixMilli()
	q := r.URL.Query()
	v := monitorsView{Total: len(list), Search: strings.TrimSpace(q.Get("suche")), Status: q.Get("status"), Statuses: statusFilters}
	if _, known := statusOrder[v.Status]; !known {
		v.Status = ""
	}
	for _, o := range statusFilters {
		if o.Value == v.Status {
			v.StatusLabel = o.Label
		}
	}
	needle := strings.ToLower(v.Search)
	slices.SortFunc(list, func(a, b model.MonitorListItem) int {
		return cmp.Or(cmp.Compare(statusOrder[a.Status], statusOrder[b.Status]), german.CompareString(a.Name, b.Name))
	})
	byGroup := map[string]*monitorGroup{}
	var names []string
	for _, m := range list {
		switch m.Status {
		case "up":
			v.Up++
		case "down":
			v.Down++
			v.Offline = append(v.Offline, m)
		case "warn":
			v.Warn++
		case "paused":
			v.Paused++
		case "pending":
			v.Pending++
		}
		if m.Group != "" {
			v.HasGroups = true
		}
		if !matches(m.MonitorSummary, needle) || (v.Status != "" && m.Status != v.Status) {
			continue
		}
		g := byGroup[m.Group]
		if g == nil {
			g = &monitorGroup{Name: m.Group}
			byGroup[m.Group] = g
			names = append(names, m.Group)
		}
		g.Rows = append(g.Rows, monitorRow{m, bars24h(m.Bars24h, now), barsLabel(m.Bars24h)})
		switch m.Status {
		case "down":
			g.Down++
		case "warn":
			g.Warn++
		}
		v.Shown++
	}
	slices.SortFunc(names, func(a, b string) int {
		switch {
		case a == b:
			return 0
		case a == "":
			return 1
		case b == "":
			return -1
		}
		return german.CompareString(a, b)
	})
	for i, name := range names {
		g := byGroup[name]
		g.TableID = fmt.Sprintf("monitors-%d", i+1)
		v.Groups = append(v.Groups, *g)
	}
	v.Header = fmt.Sprintf("%d Monitore · %d online · %d offline", len(list), v.Up, v.Down)
	if len(list) == 1 {
		v.Header = fmt.Sprintf("1 Monitor · %d online · %d offline", v.Up, v.Down)
	}
	if v.Warn > 0 {
		v.Header += fmt.Sprintf(" · %d mit Warnung", v.Warn)
	}
	if v.Paused > 0 {
		v.Header += fmt.Sprintf(" · %d pausiert", v.Paused)
	}
	var err error
	if v.Form, err = h.monitorForm(w, r, list); err != nil {
		return page{}, err
	}
	return page{"monitors", "monitors", "Monitore", v}, nil
}

// ---------------------------------------------------------------- one monitor

type historyRange struct{ Value, Label string }

var historyRanges = []historyRange{{"1h", "1 Stunde"}, {"24h", "24 Stunden"}, {"7d", "7 Tage"}, {"30d", "30 Tage"}}

type kv struct {
	Label, Value string
	Mono         bool
	Tip          string
}

type incidentView struct {
	model.Incident
	Start, Ago, Span string
	Open             bool
}

type segment struct {
	Value, Label string
	On           bool
}

type monitorView struct {
	M          monitorDetail
	Type       string
	Facts      []kv
	Uptimes    []kv
	Beats      []historyCell
	BeatsLabel string
	Bars       []historyCell
	BarsLabel  string
	Range      string
	Ranges     []segment
	Chart      template.JS
	HasChart   bool
	HistoryErr string
	Incidents  []incidentView
	Cron       string
	Form       monitorForm
}

func plural(n int64, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}

func (h *Handler) monitorPage(w http.ResponseWriter, r *http.Request, rawID string) (page, error) {
	id, err := url.PathUnescape(rawID)
	if err != nil {
		return page{}, errNotFound
	}
	path := "/api/monitors/" + url.PathEscape(id)
	var m monitorDetail
	if err := h.call(w, r, path, &m); err != nil {
		return page{}, err
	}
	now := h.c.Now().UnixMilli()
	v := monitorView{M: m, Type: typeLabels[m.Type]}

	last := "noch nie"
	if m.LastCheckAt != nil {
		last = relative(*m.LastCheckAt, now)
	}
	v.Facts = []kv{
		{Label: "Ziel", Value: m.Target, Mono: true},
		{Label: "Status seit", Value: absolute(m.StatusSince) + " (seit " + spanDative(now-m.StatusSince) + ")"},
		{Label: "Letzte Prüfung", Value: last},
		{Label: "Meldung", Value: deref(m.LastMessage, "–")},
		{Label: "Letzte Antwortzeit", Value: latency(m.LastLatencyMs)},
		{Label: "Intervall", Value: fmt.Sprintf("%d s, Zeitlimit %d s, %s", m.IntervalSeconds, m.TimeoutSeconds, plural(m.Retries, "Wiederholung", "Wiederholungen"))},
	}
	if m.Group != "" {
		v.Facts = append(v.Facts, kv{Label: "Gruppe", Value: m.Group})
	}
	if m.CertExpiresAt != nil {
		left := daysUntil(*m.CertExpiresAt, now)
		text := date(*m.CertExpiresAt)
		if left >= 0 {
			text += ", noch " + plural(left, "Tag", "Tage")
		} else {
			text += ", abgelaufen"
		}
		v.Facts = append(v.Facts, kv{Label: "Zertifikat bis", Value: text})
	}
	v.Uptimes = []kv{
		{Label: "24 Stunden", Value: percent(m.Uptime24h), Tip: "Anteil erfolgreicher Prüfungen der letzten 24 Stunden"},
		{Label: "7 Tage", Value: percent(m.Uptime7d), Tip: "Anteil erfolgreicher Prüfungen der letzten 7 Tage"},
		{Label: "30 Tage", Value: percent(m.Uptime30d), Tip: "Anteil erfolgreicher Prüfungen der letzten 30 Tage"},
		{Label: "90 Tage", Value: percent(m.Uptime90d), Tip: "Anteil erfolgreicher Prüfungen der letzten 90 Tage"},
		{Label: "Ø Antwortzeit 24 h", Value: latency(m.AvgLatency24hMs), Tip: "Letzte Antwortzeit: " + latency(m.LastLatencyMs)},
	}
	if m.PushURL != nil {
		v.Cron = fmt.Sprintf(`* * * * * curl -fsS -m 10 --retry 3 "%s" > /dev/null`, *m.PushURL)
	}
	v.Beats = beatCells(m.Beats)
	v.BeatsLabel = beatsLabel(m.Beats)

	// The 24-hour bars come with the list.
	var list []model.MonitorListItem
	if err := h.call(w, r, "/api/monitors", &list); err != nil {
		return page{}, err
	}
	for _, item := range list {
		if item.ID == m.ID {
			v.Bars, v.BarsLabel = bars24h(item.Bars24h, now), barsLabel(item.Bars24h)
		}
	}

	v.Range = r.URL.Query().Get("zeitraum")
	if !slices.ContainsFunc(historyRanges, func(x historyRange) bool { return x.Value == v.Range }) {
		v.Range = "24h"
	}
	for _, x := range historyRanges {
		v.Ranges = append(v.Ranges, segment{x.Value, x.Label, x.Value == v.Range})
	}
	var points []model.HistoryPoint
	if err := h.call(w, r, path+"/history?range="+v.Range, &points); err != nil {
		if statusOf(err) == http.StatusUnauthorized {
			return page{}, err
		}
		v.HistoryErr = err.Error()
	} else {
		v.Chart, v.HasChart = latencyChart(points, v.Range)
	}

	var incidents []model.Incident
	if err := h.call(w, r, path+"/incidents?limit=50", &incidents); err != nil {
		return page{}, err
	}
	for _, i := range incidents {
		iv := incidentView{Incident: i, Start: absolute(i.StartedAt), Ago: relative(i.StartedAt, now), Open: i.ResolvedAt == nil}
		if i.ResolvedAt != nil {
			iv.Span = "behoben nach " + duration(*i.ResolvedAt-i.StartedAt)
		} else {
			iv.Span = "bisher " + duration(now-i.StartedAt)
		}
		v.Incidents = append(v.Incidents, iv)
	}
	if v.Form, err = h.monitorForm(w, r, list); err != nil {
		return page{}, err
	}
	return page{"monitor", "monitors", m.Name, v}, nil
}

func deref(s *string, fallback string) string {
	if s == nil || *s == "" {
		return fallback
	}
	return *s
}

func beatsLabel(beats []model.Beat) string {
	if len(beats) == 0 {
		return "Noch keine Prüfung"
	}
	var failed int
	for _, b := range beats {
		if b.Status == "down" {
			failed++
		}
	}
	return fmt.Sprintf("Letzte %d Prüfungen, davon %d fehlgeschlagen", len(beats), failed)
}

// latencyChart: the response time as lines (site/bausteine/diagramme.html); pk95-ui.js shows the exact
// values as a table beside it.
func latencyChart(points []model.HistoryPoint, span string) (template.JS, bool) {
	type series struct {
		Name   string   `json:"name"`
		Color  string   `json:"color"`
		Values []*int64 `json:"values"`
	}
	chart := struct {
		Type       string   `json:"type"`
		Label      string   `json:"label"`
		LabelsName string   `json:"labelsName"`
		Unit       string   `json:"unit"`
		Labels     []string `json:"labels"`
		Series     []series `json:"series"`
	}{Type: "lines", Label: "Antwortzeit", LabelsName: "Zeit", Unit: "ms", Labels: []string{}}
	avg := series{Name: "Ø Antwortzeit", Color: "blue", Values: []*int64{}}
	high := series{Name: "Höchste", Color: "gray", Values: []*int64{}}
	has := false
	for _, p := range points {
		label := clock(p.At)
		if span == "7d" || span == "30d" {
			label = dayAndClock(p.At)
		}
		chart.Labels = append(chart.Labels, label)
		avg.Values = append(avg.Values, p.AvgMs)
		high.Values = append(high.Values, p.MaxMs)
		if p.AvgMs != nil {
			has = true
		}
	}
	chart.Series = []series{avg, high}
	text, err := jsonText(chart)
	if err != nil {
		return "", false
	}
	return template.JS(text), has
}

// ---------------------------------------------------------------- Statusseiten

type statusPagesView struct {
	Pages []model.StatusPage
}

func (h *Handler) statusPagesPage(w http.ResponseWriter, r *http.Request) (page, error) {
	var pages []model.StatusPage
	if err := h.call(w, r, "/api/status-pages", &pages); err != nil {
		return page{}, err
	}
	slices.SortFunc(pages, func(a, b model.StatusPage) int { return german.CompareString(a.Slug, b.Slug) })
	return page{"status-pages", "status-pages", "Statusseiten", statusPagesView{Pages: pages}}, nil
}

type editorMonitor struct {
	model.StatusPageMonitor
	Name, Type, Target string
}

type statusEditorView struct {
	New     bool
	Page    model.StatusPage
	Entries []editorMonitor
	Others  []model.MonitorListItem // monitors not on the page yet
	Ranges  []option
	Groups  []string
}

var pageRanges = []option{{"24h", "24 Stunden"}, {"7d", "7 Tage"}, {"30d", "30 Tage"}, {"90d", "90 Tage"}}

func (h *Handler) statusPageEditor(w http.ResponseWriter, r *http.Request, rawID string) (page, error) {
	id, err := url.PathUnescape(rawID)
	if err != nil {
		return page{}, errNotFound
	}
	var list []model.MonitorListItem
	if err := h.call(w, r, "/api/monitors", &list); err != nil {
		return page{}, err
	}
	slices.SortFunc(list, func(a, b model.MonitorListItem) int { return german.CompareString(a.Name, b.Name) })
	v := statusEditorView{Ranges: pageRanges}
	if id == "neu" {
		v.New = true
		v.Page = model.StatusPage{StatusPageInput: model.StatusPageInput{Range: "90d", Monitors: []model.StatusPageMonitor{}}}
	} else if err := h.call(w, r, "/api/status-pages/"+url.PathEscape(id), &v.Page); err != nil {
		return page{}, err
	}
	byID := map[string]model.MonitorListItem{}
	for _, m := range list {
		byID[m.ID] = m
	}
	on := map[string]bool{}
	groups := map[string]bool{}
	for _, e := range v.Page.Monitors {
		m, known := byID[e.MonitorID]
		if !known {
			continue // deleted meanwhile; saving drops it
		}
		on[e.MonitorID] = true
		v.Entries = append(v.Entries, editorMonitor{e, m.Name, typeLabels[m.Type], m.Target})
		if e.Group != "" && !groups[e.Group] {
			groups[e.Group] = true
			v.Groups = append(v.Groups, e.Group)
		}
	}
	for _, m := range list {
		if !on[m.ID] {
			v.Others = append(v.Others, m)
		}
	}
	title := "Neue Statusseite"
	if !v.New {
		title = "Statusseite „" + v.Page.Title + "“"
	}
	return page{"status-page", "status-pages", title, v}, nil
}

// ---------------------------------------------------------------- Benachrichtigungen

type channelsView struct {
	Channels []model.Channel
}

var channelTypes = map[string]string{"telegram": "Telegram", "discord": "Discord", "slack": "Slack", "email": "E-Mail"}

func (h *Handler) channelsPage(w http.ResponseWriter, r *http.Request) (page, error) {
	var channels []model.Channel
	if err := h.call(w, r, "/api/channels", &channels); err != nil {
		return page{}, err
	}
	slices.SortFunc(channels, func(a, b model.Channel) int { return german.CompareString(a.Name, b.Name) })
	return page{"channels", "channels", "Benachrichtigungen", channelsView{channels}}, nil
}

// channelTarget: where a channel delivers, without its secret.
func channelTarget(c model.Channel) string {
	cfg := c.Config
	switch cfg.Type {
	case "telegram":
		return "Chat " + cfg.ChatID
	case "email":
		return fmt.Sprintf("%s:%d an %s", cfg.Host, cfg.Port, cfg.To)
	case "discord":
		return "Discord-Webhook"
	case "slack":
		return "Slack-Webhook"
	}
	return ""
}

// deliveryState is the last delivery of a channel: an error newer than the last success is red.
type deliveryState struct{ Text, Tone string }

func delivery(c model.Channel, now int64) deliveryState {
	errorLatest := c.LastError != nil && *c.LastError != "" && (c.LastSuccessAt == nil || (c.LastErrorAt != nil && *c.LastErrorAt >= *c.LastSuccessAt))
	switch {
	case errorLatest:
		text := "Fehler"
		if c.LastErrorAt != nil {
			text += " " + relative(*c.LastErrorAt, now)
		}
		return deliveryState{text + ": " + *c.LastError, "red"}
	case c.LastSuccessAt != nil:
		return deliveryState{"Zuletzt zugestellt " + relative(*c.LastSuccessAt, now), "green"}
	}
	return deliveryState{"Noch nichts zugestellt", ""}
}
