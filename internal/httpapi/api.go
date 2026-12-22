package httpapi

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"time"

	"pk95uptime/internal/auth"
	"pk95uptime/internal/core"
	"pk95uptime/internal/events"
	"pk95uptime/internal/format"
	"pk95uptime/internal/js"
	"pk95uptime/internal/log"
	"pk95uptime/internal/model"
	"pk95uptime/internal/monitors"
	"pk95uptime/internal/notify"
	"pk95uptime/internal/scheduler"
	"pk95uptime/internal/statuspage"
	"pk95uptime/internal/validate"
)

func (s *Server) apiRoutes() []route {
	return []route{
		on("GET", "/api/health", func(c *request) error { return c.health("") }),
		on("GET", "/api/public/status", (*request).publicStatus),
		on("GET", "/api/public/status/:slug", (*request).publicStatus),
		on("GET", "/api/push/:token", (*request).push),
		on("POST", "/api/push/:token", (*request).push),

		on("GET", "/api/auth/state", (*request).authState),
		on("POST", "/api/auth/setup", (*request).setup),
		on("POST", "/api/auth/login", (*request).login),
		on("POST", "/api/auth/logout", (*request).logout),
		on("POST", "/api/auth/password", (*request).changePassword),

		on("GET", "/api/monitors", (*request).listMonitors),
		on("POST", "/api/monitors", (*request).createMonitor),
		on("POST", "/api/monitors/test", (*request).testMonitor),
		on("POST", "/api/monitors/groups/rename", (*request).renameGroup),
		on("GET", "/api/monitors/:id", withMonitor((*request).answerMonitor)),
		on("PUT", "/api/monitors/:id", withMonitor((*request).updateMonitor)),
		on("DELETE", "/api/monitors/:id", withMonitor((*request).deleteMonitor)),
		on("POST", "/api/monitors/:id/pause", withMonitor((*request).pauseMonitor)),
		on("POST", "/api/monitors/:id/resume", withMonitor((*request).resumeMonitor)),
		on("POST", "/api/monitors/:id/check-now", withMonitor((*request).checkMonitorNow)),
		on("GET", "/api/monitors/:id/history", withMonitor((*request).monitorHistory)),
		on("GET", "/api/monitors/:id/incidents", withMonitor((*request).monitorIncidents)),

		on("GET", "/api/channels", (*request).listChannels),
		on("POST", "/api/channels", (*request).createChannel),
		on("PUT", "/api/channels/:id", (*request).updateChannel),
		on("DELETE", "/api/channels/:id", (*request).deleteChannel),
		on("POST", "/api/channels/telegram/chats", (*request).telegramChats),
		on("POST", "/api/channels/:id/test", (*request).testChannel),

		on("GET", "/api/status-pages", (*request).listStatusPages),
		on("GET", "/api/status-pages/:id", withStatusPage((*request).answerStatusPage)),
		on("POST", "/api/status-pages", (*request).createStatusPage),
		on("PUT", "/api/status-pages/:id", withStatusPage((*request).updateStatusPage)),
		on("DELETE", "/api/status-pages/:id", withStatusPage((*request).deleteStatusPage)),

		on("GET", "/api/events", (*request).events),

		// PK95 Core (app protocol v1)
		on("GET", "/core/health", (*request).coreHealth),
		on("GET", "/core/manifest", withCore((*request).coreManifest)),
		on("POST", "/core/backup/prepare", withCore((*request).prepareBackup)),
	}
}

// ── Public ──────────────────────────────────────────────────────────────

func (c *request) health(version string) error {
	running := c.server.Scheduler.Running()
	var one int
	ok := running && c.server.DB.QueryRow("SELECT 1").Scan(&one) == nil
	status := 503
	if ok {
		status = 200
	}
	return c.json(status, struct {
		OK               bool   `json:"ok"`
		SchedulerRunning bool   `json:"schedulerRunning"`
		Version          string `json:"version,omitempty"`
	}{ok, running, version})
}

func (c *request) publicStatus() error {
	c.header.Set("Cache-Control", "public, max-age=30")
	slug := ""
	if raw, named := c.params["slug"]; named {
		slug = validate.Lower(raw)
		// An address no page could have is answered like an unknown one, without a lookup.
		if !validate.IsSlug(slug) {
			return c.noStatusPage()
		}
	}
	page, err := c.server.Pages.Public(slug)
	if err != nil {
		return err
	}
	if page == nil {
		return c.noStatusPage()
	}
	return c.json(200, page)
}

func (c *request) noStatusPage() error {
	return c.json(200, struct {
		Enabled bool `json:"enabled"`
	}{})
}

const maxReportedLatencyMs = 3_600_000

var pushToken = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

func (c *request) push() error {
	s := c.server
	token := c.params["token"]
	if !pushToken.MatchString(token) {
		return notFound("Der Monitor")
	}
	if decision := s.PushLimiter.Consume(token); !decision.Allowed {
		return &httpError{status: 429, message: "Zu viele Anfragen für diesen Push-Monitor", retryAfterMs: decision.RetryAfterMs}
	}
	row, err := s.Monitors.GetByPushToken(token)
	if err != nil {
		return err
	}
	if row == nil {
		return notFound("Der Monitor")
	}
	signal := scheduler.Signal{Status: "up", Message: "Signal empfangen"}
	if status, given := c.query("status"); given {
		signal.Status = status
	}
	switch signal.Status {
	case "up":
	case "down":
		signal.Message = "Störung gemeldet"
	default:
		return fail(400, "status muss up oder down sein")
	}
	if row.Status == "paused" {
		return c.json(200, okAnswer{OK: true, Paused: true})
	}
	text, _ := c.query("msg")
	if message := format.Clean(text, 200); message != "" {
		signal.Message = message
	}
	if raw, given := c.query("ping"); given {
		// Anything but a number from 0 up is left out; infinity is none.
		if ping := js.Number(raw); ping >= 0 && ping <= 1.7976931348623157e308 {
			signal.LatencyMs = model.Ptr(js.Round(min(ping, maxReportedLatencyMs)))
		}
	}
	if err := s.Scheduler.RecordPush(row.ID, signal); err != nil {
		return err
	}
	return c.ok()
}

// ── Auth ────────────────────────────────────────────────────────────────

func (c *request) authState() error {
	s := c.server
	state := model.AuthState{Version: s.Version, Demo: s.Config.Demo}
	var err error
	if token := c.cookie(auth.SessionCookie); token != "" {
		if state.Username, err = s.Auth.PeekUsername(token); err != nil {
			return err
		}
	}
	state.Authenticated = state.Username != nil
	if s.Config.Core == nil {
		state.CSRFToken = model.Ptr(c.csrfCookie())
		if state.SetupRequired, err = s.Auth.SetupRequired(); err != nil {
			return err
		}
	}
	return c.json(200, state)
}

func (c *request) signedIn(username string) error {
	return c.json(200, model.AuthState{
		Authenticated: true,
		Username:      &username,
		CSRFToken:     model.Ptr(c.cookie(auth.CSRFCookie)),
		Version:       c.server.Version,
		Demo:          c.server.Config.Demo,
	})
}

func (c *request) setup() error {
	a := c.server.Auth
	required, err := a.SetupRequired()
	if err != nil {
		return err
	}
	if !required {
		return fail(403, "Die Einrichtung ist bereits abgeschlossen")
	}
	input, err := read(c, validate.Setup)
	if err != nil {
		return err
	}
	refund, err := c.reserveAttempt("setup")
	if err != nil {
		return err
	}
	if !a.CheckSetupToken(input.SetupToken) {
		return fail(401, "Der Setup-Token ist ungültig")
	}
	refund()
	token := a.ConsumeSetupToken()
	userID, err := a.CreateAdmin(input.Username, input.Password)
	if err != nil {
		a.RestoreSetupToken(token)
		return err
	}
	if err := c.startSession(userID, auth.SessionOptions{PasswordConfirmed: true}); err != nil {
		return err
	}
	log.Info("Ersteinrichtung abgeschlossen")
	return c.signedIn(input.Username)
}

func (c *request) login() error {
	input, err := read(c, validate.Login)
	if err != nil {
		return err
	}
	var userID string
	refund, err := c.checkPassword("login", func() (err error) {
		userID, err = c.server.Auth.VerifyLogin(input.Username, input.Password, networkOf(c.clientIP()))
		return err
	})
	if err != nil {
		return err
	}
	if userID == "" {
		// The address that counts for the rate limit. Never the username or the password.
		log.Warn("Anmeldung fehlgeschlagen von " + format.Clean(c.clientIP(), 64))
		return fail(401, "Benutzername oder Passwort ist falsch")
	}
	refund()
	if err := c.startSession(userID, auth.SessionOptions{Persistent: input.Remember, PasswordConfirmed: true}); err != nil {
		return err
	}
	return c.signedIn(input.Username)
}

func (c *request) logout() error {
	if err := c.server.Auth.DeleteSession(c.session.TokenHash); err != nil {
		return err
	}
	c.setCookie(auth.SessionCookie, "", 0)
	return c.ok()
}

func (c *request) changePassword() error {
	type change struct{ current, next string }
	input, err := read(c, func(body any, fields validate.Fields) change {
		current, next := validate.PasswordChange(body, fields)
		return change{current, next}
	})
	if err != nil {
		return err
	}
	correct := false
	refund, err := c.checkPassword("password", func() (err error) {
		correct, err = c.server.Auth.VerifyCurrentPassword(c.session.UserID, input.current)
		return err
	})
	if err != nil {
		return err
	}
	if !correct {
		return fieldError(map[string]string{"currentPassword": "Das aktuelle Passwort ist falsch"})
	}
	refund()
	if err := c.server.Auth.ChangePassword(c.session.UserID, input.next, c.session.TokenHash); err != nil {
		return err
	}
	return c.ok()
}

// ── Monitors ────────────────────────────────────────────────────────────

func withMonitor(handle func(c *request, row *monitors.Row) error) handler {
	return func(c *request) error {
		row, err := c.server.Monitors.Get(c.params["id"])
		if err != nil {
			return err
		}
		if row == nil {
			return notFound("Der Monitor")
		}
		return handle(c, row)
	}
}

func (c *request) detail(row *monitors.Row) (*model.MonitorDetail, error) {
	return c.server.Monitors.Detail(row, c.server.Now(), c.baseURL())
}

func (c *request) answerDetail(status int, row *monitors.Row) error {
	detail, err := c.detail(row)
	if err != nil {
		return err
	}
	return c.json(status, detail)
}

func (c *request) answerMonitor(row *monitors.Row) error { return c.answerDetail(200, row) }

func (c *request) publish(row *monitors.Row) error {
	summary, err := c.server.Monitors.Summary(row, c.server.Now())
	if err == nil {
		c.server.Bus.Publish(events.Monitor(summary))
	}
	return err
}

func (c *request) requireChannels(ids []string) error {
	fields := map[string]string{}
	for i, id := range ids {
		exists, err := c.server.Channels.Exists(id)
		if err != nil {
			return err
		}
		if !exists {
			fields[fmt.Sprintf("channelIds.%d", i)] = "Dieser Kanal existiert nicht"
		}
	}
	if len(fields) > 0 {
		return fieldError(fields)
	}
	return nil
}

func (c *request) listMonitors() error {
	s := c.server
	at := s.Now()
	bars, err := s.Monitors.StatusBars(at)
	if err != nil {
		return err
	}
	rows, err := s.Monitors.List()
	if err != nil {
		return err
	}
	list := make([]model.MonitorListItem, len(rows))
	for i := range rows {
		if list[i].MonitorSummary, err = s.Monitors.Summary(&rows[i], at); err != nil {
			return err
		}
		if list[i].Bars24h = bars[rows[i].ID]; list[i].Bars24h == nil {
			list[i].Bars24h = monitors.EmptyStatusBars(at)
		}
	}
	return c.json(200, list)
}

func (c *request) createMonitor() error {
	input, err := read(c, validate.Monitor)
	if err != nil {
		return err
	}
	if err := c.requireChannels(input.ChannelIDs); err != nil {
		return err
	}
	row, err := c.server.Monitors.Create(input, c.server.Now())
	if err != nil {
		return err
	}
	if err := c.publish(row); err != nil {
		return err
	}
	if err := c.server.Scheduler.MonitorChanged(row.ID); err != nil {
		return err
	}
	return c.answerDetail(201, row)
}

func (c *request) testMonitor() error {
	input, err := read(c, validate.MonitorTest)
	if err != nil {
		return err
	}
	if input.Config.Type == "push" {
		return fail(400, "Push-Monitore lassen sich nicht aktiv testen: Sie warten auf ein Signal von außen")
	}
	return c.json(200, c.check(input.Config, input.TimeoutSeconds))
}

func (c *request) check(config model.MonitorConfig, timeoutSeconds int64) (result model.CheckResult) {
	c.server.Loop.Await(func() {
		result = c.server.Check(context.Background(), config, time.Duration(timeoutSeconds)*time.Second)
	})
	return result
}

func (c *request) renameGroup() error {
	type rename struct{ from, to string }
	input, err := read(c, func(body any, fields validate.Fields) rename {
		from, to := validate.GroupRename(body, fields)
		return rename{from, to}
	})
	if err != nil {
		return err
	}
	group, rows, found, err := c.server.Monitors.RenameGroup(input.from, input.to)
	if err != nil {
		return err
	}
	if !found {
		return notFound("Die Gruppe")
	}
	at := c.server.Now()
	summaries := make([]model.MonitorSummary, len(rows))
	for i := range rows {
		if summaries[i], err = c.server.Monitors.Summary(&rows[i], at); err != nil {
			return err
		}
	}
	for _, summary := range summaries {
		c.server.Bus.Publish(events.Monitor(summary))
	}
	return c.json(200, model.GroupRenameResult{Group: group, Monitors: summaries})
}

// changed publishes a monitor after an edit, a pause or a resume and answers with it.
func (c *request) changed(row *monitors.Row, reschedule bool) error {
	if row == nil {
		return notFound("Der Monitor")
	}
	c.server.Pages.Invalidate()
	if err := c.publish(row); err != nil {
		return err
	}
	if reschedule {
		if err := c.server.Scheduler.MonitorChanged(row.ID); err != nil {
			return err
		}
	}
	return c.answerMonitor(row)
}

func (c *request) updateMonitor(row *monitors.Row) error {
	input, err := read(c, validate.Monitor)
	if err != nil {
		return err
	}
	if err := c.requireChannels(input.ChannelIDs); err != nil {
		return err
	}
	updated, err := c.server.Monitors.Update(row.ID, input, c.server.Now())
	if err != nil {
		return err
	}
	return c.changed(updated, true)
}

func (c *request) deleteMonitor(row *monitors.Row) error {
	s := c.server
	s.Scheduler.MonitorStopped(row.ID)
	if _, err := s.Monitors.Delete(row.ID); err != nil {
		return err
	}
	if err := s.Pages.RemoveMonitor(row.ID); err != nil {
		return err
	}
	s.Bus.Publish(events.Deleted(row.ID))
	return c.ok()
}

func (c *request) pauseMonitor(row *monitors.Row) error {
	c.server.Scheduler.MonitorStopped(row.ID)
	paused, err := c.server.Monitors.Pause(row.ID, c.server.Now())
	if err != nil {
		return err
	}
	return c.changed(paused, false)
}

func (c *request) resumeMonitor(row *monitors.Row) error {
	resumed, err := c.server.Monitors.Resume(row.ID, c.server.Now())
	if err != nil {
		return err
	}
	return c.changed(resumed, true)
}

func (c *request) checkMonitorNow(row *monitors.Row) error {
	s := c.server
	if row.Status == "paused" {
		return fail(409, "Der Monitor ist pausiert")
	}
	if row.Type == "push" {
		return fail(400, "Push-Monitore lassen sich nicht aktiv prüfen: Sie warten auf ein Signal von außen")
	}
	if s.Config.Demo {
		// Read-only: the visitor sees an invented result, the stored history stays as it is.
		detail, err := c.detail(row)
		if err != nil {
			return err
		}
		config, err := row.ParseConfig()
		if err != nil {
			return err
		}
		result := c.check(config, row.TimeoutSeconds)
		detail.LastCheckAt = model.Ptr(s.Now())
		detail.LastLatencyMs = result.LatencyMs
		detail.LastMessage = &result.Message
		return c.json(200, detail)
	}
	s.Scheduler.CheckNow(row.ID)
	updated, err := s.Monitors.Get(row.ID)
	if err != nil {
		return err
	}
	if updated == nil {
		return notFound("Der Monitor")
	}
	return c.answerMonitor(updated)
}

func (c *request) monitorHistory(row *monitors.Row) error {
	name, given := c.query("range")
	if !given {
		name = "24h"
	}
	switch name {
	case "1h", "24h", "7d", "30d":
	default:
		return fail(400, "Ungültiger Zeitraum")
	}
	points, err := c.server.Monitors.History(row.ID, name, c.server.Now())
	if err != nil {
		return err
	}
	return c.json(200, points)
}

func (c *request) monitorIncidents(row *monitors.Row) error {
	limit := 50.0
	if raw, given := c.query("limit"); given {
		limit = js.Number(raw)
	}
	if !js.IsInteger(limit) || limit < 1 || limit > 500 {
		return fail(400, "limit muss zwischen 1 und 500 liegen")
	}
	incidents, err := c.server.Monitors.Incidents(row.ID, int(limit))
	if err != nil {
		return err
	}
	return c.json(200, incidents)
}

// ── Channels ────────────────────────────────────────────────────────────

func (c *request) listChannels() error {
	list, err := c.server.Channels.List()
	if err != nil {
		return err
	}
	return c.json(200, list)
}

func (c *request) createChannel() error {
	input, err := read(c, validate.Channel)
	if err != nil {
		return err
	}
	channel, err := c.server.Channels.Create(input, c.server.Now())
	if err != nil {
		return err
	}
	return c.json(201, channel)
}

func (c *request) updateChannel() error {
	input, err := read(c, validate.Channel)
	if err != nil {
		return err
	}
	channel, err := c.server.Channels.Update(c.params["id"], input)
	if err != nil {
		return err
	}
	if channel == nil {
		return notFound("Der Kanal")
	}
	// Corrected settings get a chance at once, instead of after the pause.
	c.server.Notifier.Retry(channel.ID)
	return c.json(200, channel)
}

func (c *request) deleteChannel() error {
	deleted, err := c.server.Channels.Delete(c.params["id"])
	if err != nil {
		return err
	}
	if !deleted {
		return notFound("Der Kanal")
	}
	return c.ok()
}

func (c *request) telegramChats() error {
	type source struct{ token, channelID string }
	input, err := read(c, func(body any, fields validate.Fields) source {
		token, channelID := validate.TelegramChats(body, fields)
		return source{token, channelID}
	})
	if err != nil {
		return err
	}
	if input.token == "" && input.channelID != "" {
		stored, err := c.server.Channels.GetStored(input.channelID)
		if err != nil {
			return err
		}
		if stored == nil {
			return notFound("Der Kanal")
		}
		input.token = stored.Config.BotToken
	}
	if input.token == "" {
		return fieldError(map[string]string{"config.botToken": "Bitte zuerst den Bot-Token eintragen"})
	}
	chats, err := c.server.Notifier.TelegramChats(input.token)
	var delivery *notify.DeliveryError
	switch {
	case errors.Is(err, notify.ErrInvalidToken):
		return fieldError(map[string]string{"config.botToken": err.Error()})
	case errors.As(err, &delivery):
		return fail(502, delivery.Message)
	case err != nil:
		return err
	}
	return c.json(200, chats)
}

func (c *request) testChannel() error {
	stored, err := c.server.Channels.GetStored(c.params["id"])
	if err != nil {
		return err
	}
	if stored == nil {
		return notFound("Der Kanal")
	}
	if problem := c.server.Notifier.SendTest(*stored, notify.TestMessage(stored.Name)); problem != "" {
		return fail(502, problem)
	}
	channel, err := c.server.Channels.Get(stored.ID)
	if err != nil {
		return err
	}
	if channel == nil {
		return notFound("Der Kanal")
	}
	// Corrected settings get a chance at once, instead of after the pause.
	c.server.Notifier.Retry(channel.ID)
	return c.json(200, channel)
}

// ── Status pages ────────────────────────────────────────────────────────

func withStatusPage(handle func(c *request, page *model.StatusPage) error) handler {
	return func(c *request) error {
		page, err := c.server.Pages.Get(c.params["id"])
		if err != nil {
			return err
		}
		if page == nil {
			return notFound("Die Statusseite")
		}
		return handle(c, page)
	}
}

func (c *request) checkStatusPage(input model.StatusPageInput, exceptID string) error {
	fields := map[string]string{}
	taken, err := c.server.Pages.SlugTaken(input.Slug, exceptID)
	if err != nil {
		return err
	}
	if taken {
		fields["slug"] = "Diese Adresse hat schon eine andere Statusseite"
	}
	seen := map[string]bool{}
	for i, entry := range input.Monitors {
		row, err := c.server.Monitors.Get(entry.MonitorID)
		if err != nil {
			return err
		}
		path := fmt.Sprintf("monitors.%d.monitorId", i)
		if row == nil {
			fields[path] = "Dieser Monitor existiert nicht"
		} else if seen[entry.MonitorID] {
			fields[path] = "Dieser Monitor ist bereits ausgewählt"
		}
		seen[entry.MonitorID] = true
	}
	if len(fields) > 0 {
		return fieldError(fields)
	}
	return nil
}

func (c *request) listStatusPages() error {
	pages, err := c.server.Pages.List()
	if err != nil {
		return err
	}
	return c.json(200, pages)
}

func (c *request) answerStatusPage(page *model.StatusPage) error { return c.json(200, page) }

func (c *request) createStatusPage() error {
	input, err := read(c, validate.StatusPage)
	if err != nil {
		return err
	}
	count, err := c.server.Pages.Count()
	if err != nil {
		return err
	}
	if count >= statuspage.MaxPages {
		return fail(400, fmt.Sprintf("Mehr als %d Statusseiten sind nicht möglich", statuspage.MaxPages))
	}
	if err := c.checkStatusPage(input, ""); err != nil {
		return err
	}
	page, err := c.server.Pages.Create(input, c.server.Now())
	if err != nil {
		return err
	}
	return c.json(201, page)
}

func (c *request) updateStatusPage(page *model.StatusPage) error {
	input, err := read(c, validate.StatusPage)
	if err != nil {
		return err
	}
	if err := c.checkStatusPage(input, page.ID); err != nil {
		return err
	}
	updated, err := c.server.Pages.Update(page.ID, input)
	if err != nil {
		return err
	}
	if updated == nil {
		return notFound("Die Statusseite")
	}
	return c.json(200, updated)
}

func (c *request) deleteStatusPage(page *model.StatusPage) error {
	if err := c.server.Pages.Delete(page.ID); err != nil {
		return err
	}
	return c.ok()
}

// ── PK95 Core ───────────────────────────────────────────────────────────

const notUnderCore = "Diese Instanz läuft nicht unter PK95 Core"

func withCore(handle handler) handler {
	return func(c *request) error {
		settings := c.server.Config.Core
		if settings == nil {
			return fail(404, notUnderCore)
		}
		if !core.BearerMatches(c.r.Header.Get("Authorization"), settings.Token) {
			return fail(401, "Ungültiger Service-Token")
		}
		return handle(c)
	}
}

// coreHealth also names the version, unlike the public /api/health: Core reads it after an update.
func (c *request) coreHealth() error {
	if c.server.Config.Core == nil {
		return fail(404, notUnderCore)
	}
	return c.health(c.server.Version)
}

func (c *request) coreManifest() error { return c.json(200, core.NewManifest(c.server.Version)) }

// prepareBackup makes the database file consistent before PK95 Core copies it.
func (c *request) prepareBackup() error {
	if err := c.server.DB.Checkpoint(); err != nil {
		return err
	}
	return c.noContent()
}
