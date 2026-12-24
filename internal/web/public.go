package web

import (
	"fmt"
	"html/template"
	"net/http"
	"net/url"
	"strings"

	"pk95uptime/internal/model"
)

// ---------------------------------------------------------------- the public status page

// The public page (/status, /status/<slug>) is seen by strangers: no sign-in, no menu, nothing but
// what GET /api/public/status returns, and it works without JavaScript. It reloads itself every
// minute.

var overallText = map[string]string{
	"operational": "Alle Dienste in Betrieb",
	"degraded":    "Einige Dienste eingeschränkt",
	"outage":      "Es gibt einen Ausfall",
	"paused":      "Überwachung pausiert",
	"unknown":     "Zustand wird ermittelt",
}

// overallLook: what the notice adds, and its tone.
var overallLook = map[string]look{
	"operational": {"", "green"},
	"degraded":    {"Mindestens ein Dienst ist eingeschränkt.", "yellow"},
	"outage":      {"Mindestens ein Dienst ist ausgefallen.", "red"},
	"paused":      {"", ""},
	"unknown":     {"", ""},
}

var serviceLooks = map[string]look{
	"operational": {"In Betrieb", "green"},
	"degraded":    {"Eingeschränkt", "yellow"},
	"outage":      {"Ausfall", "red"},
	"paused":      {"Pausiert", ""},
	"unknown":     {"Unbekannt", ""},
}

// rangeDative: "in den letzten …".
var rangeDative = map[string]string{"24h": "24 Stunden", "7d": "7 Tagen", "30d": "30 Tagen", "90d": "90 Tagen"}

const maxPublicIncidents = 8

type publicService struct {
	Name, Label, Tone, Uptime, Aria string
	Bars                            []historyCell
}

type publicGroup struct {
	Name     string
	Services []publicService
}

type publicIncident struct {
	Monitor, Text, Tip string
	Open               bool
}

type publicView struct {
	Version, Title, Description string
	Found, Failed               bool
	Overall, OverallTone        string
	OverallText                 string
	Groups                      []publicGroup
	Incidents                   []publicIncident
	Updated, UpdatedTip, Range  string
}

// grade of a span of the public bars; the block "Verlauf" also tells it by the height of the bar.
func grade(uptime *float64) (class, text string) {
	switch {
	case uptime == nil:
		return "", "Keine Messwerte"
	case *uptime >= 99.9:
		return "green", "In Betrieb"
	case *uptime >= 95:
		return "yellow", "Teilweise gestört"
	}
	return "red", "Ausfall"
}

// span: "3. Nov. 2026" for a whole day, "8. Nov., 14–15 Uhr" for hours. A day is read at its middle.
func span(start, end int64) string {
	if end-start >= 20*hour {
		return date(start + (end-start)/2)
	}
	t := local(start)
	to := local(end).Format("15")
	if to == "00" {
		to = "24"
	}
	return fmt.Sprintf("%d. %s, %s–%s%sUhr", t.Day(), months[t.Month()-1], t.Format("15"), to, nbsp)
}

func (h *Handler) publicStatus(w http.ResponseWriter, r *http.Request) {
	v := publicView{Version: h.c.Version, Title: "Status"}
	path := "/api/public/status"
	if m := publicPage.FindStringSubmatch(r.URL.EscapedPath()); m != nil {
		slug, err := url.PathUnescape(m[1])
		if err != nil {
			h.render(w, r, h.public, "public", http.StatusNotFound, v)
			return
		}
		path += "/" + url.PathEscape(slug)
	}
	var data model.PublicStatus
	err := h.call(w, r, path, &data)
	w.Header().Del("Set-Cookie") // a stranger gets no cookie
	switch {
	case err != nil && statusOf(err) == http.StatusNotFound:
		h.render(w, r, h.public, "public", http.StatusNotFound, v)
		return
	case err != nil:
		v.Failed = true
		h.render(w, r, h.public, "public", http.StatusServiceUnavailable, v)
		return
	case !data.Enabled:
		h.render(w, r, h.public, "public", http.StatusNotFound, v)
		return
	}
	now := h.c.Now().UnixMilli()
	v.Found, v.Title, v.Description = true, data.Title, data.Description
	v.Overall = overallText[data.Overall]
	l := overallLook[data.Overall]
	v.OverallText, v.OverallTone = l.Label, l.Tone
	v.Range = rangeDative[data.Range]
	for _, g := range data.Groups {
		pg := publicGroup{Name: g.Name}
		for _, m := range g.Monitors {
			s := serviceLooks[m.Status]
			ps := publicService{Name: m.Name, Label: s.Label, Tone: s.Tone, Uptime: percent(m.Uptime),
				Aria: "Verfügbarkeit von " + m.Name + " in den letzten " + v.Range + ": " + percent(m.Uptime)}
			for _, b := range m.Bars {
				class, text := grade(b.Uptime)
				tip := span(b.Start, b.End) + ": " + text
				if b.Uptime != nil {
					tip = span(b.Start, b.End) + ": " + percent(b.Uptime) + " Uptime, " + text
				}
				ps.Bars = append(ps.Bars, historyCell{class, tip})
			}
			pg.Services = append(pg.Services, ps)
		}
		v.Groups = append(v.Groups, pg)
	}
	for i, inc := range data.Incidents {
		if i == maxPublicIncidents {
			break
		}
		pi := publicIncident{Monitor: inc.MonitorName, Tip: absolute(inc.StartedAt), Open: inc.ResolvedAt == nil}
		if inc.ResolvedAt == nil {
			pi.Text = "Ausfall seit " + spanDative(now-inc.StartedAt)
		} else {
			pi.Text = "Ausfall " + relative(inc.StartedAt, now) + ", Dauer " + duration(*inc.ResolvedAt-inc.StartedAt)
		}
		v.Incidents = append(v.Incidents, pi)
	}
	v.Updated, v.UpdatedTip = clock(data.UpdatedAt), absolute(data.UpdatedAt)
	h.render(w, r, h.public, "public", http.StatusOK, v)
}

// ---------------------------------------------------------------- template functions

func (h *Handler) funcs(icons map[string]bool) template.FuncMap {
	version := template.HTMLEscapeString(h.c.Version)
	return template.FuncMap{
		// icon: a symbol of ui/icons.svg (site/bausteine/symbole.html)
		"icon": func(name string) (template.HTML, error) {
			if !icons[name] {
				return "", fmt.Errorf("icon %q is not in ui/icons.svg", name)
			}
			return template.HTML(`<svg class="pk-icon" aria-hidden="true"><use href="/ui/icons.svg?v=` + version + `#` + name + `"/></svg>`), nil
		},
		"badge":    badge,
		"percent":  percent,
		"latency":  latency,
		"absolute": absolute,
		"short":    shortDateTime,
		"date":     date,
		"relative": func(at *int64, now int64) string {
			if at == nil {
				return "noch nie"
			}
			return relative(*at, now)
		},
		"interval":      interval,
		"typeLabel":     func(t string) string { return typeLabels[t] },
		"channelType":   func(t string) string { return channelTypes[t] },
		"channelTarget": channelTarget,
		"delivery":      delivery,
		"json":          jsonText,
		"jsonScript": func(v any) (template.JS, error) {
			text, err := jsonText(v)
			return template.JS(text), err
		},
		"path":  url.PathEscape,
		"lower": strings.ToLower,
		"deref": deref,
		"has": func(list []string, v string) bool {
			for _, x := range list {
				if x == v {
					return true
				}
			}
			return false
		},
		"pct": func(v *float64) float64 {
			if v == nil {
				return -1
			}
			return *v
		},
		"add": func(a, b int) int { return a + b },
		"num": func(v *int64) int64 {
			if v == nil {
				return -1
			}
			return *v
		},
		"dict": func(kv ...any) (map[string]any, error) {
			if len(kv)%2 != 0 {
				return nil, fmt.Errorf("dict: odd arguments")
			}
			m := map[string]any{}
			for i := 0; i < len(kv); i += 2 {
				k, ok := kv[i].(string)
				if !ok {
					return nil, fmt.Errorf("dict: key %v", kv[i])
				}
				m[k] = kv[i+1]
			}
			return m, nil
		},
	}
}
