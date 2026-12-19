package app

import (
	"context"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
	_ "time/tzdata"

	"pk95uptime/internal/checks"
	"pk95uptime/internal/config"
	"pk95uptime/internal/core"
	"pk95uptime/internal/format"
	"pk95uptime/internal/model"
	"pk95uptime/internal/monitors"
	"pk95uptime/internal/retention"
	"pk95uptime/internal/scheduler"
	"pk95uptime/internal/state"
)

// Most tests run in a synctest bubble: hours pass at once, and Wait returns when everything rests.

var (
	tcp    = model.MonitorConfig{Type: "tcp", Host: "127.0.0.1", Port: 1}
	isUp   = model.CheckResult{Status: "up", LatencyMs: model.Ptr[int64](7), Message: "ok"}
	isDown = model.CheckResult{Status: "down", Message: "Statuscode 503"}
)

func push(graceSeconds int64) model.MonitorConfig {
	return model.MonitorConfig{Type: "push", GraceSeconds: graceSeconds}
}

func input(config model.MonitorConfig, change func(*model.MonitorInput)) model.MonitorInput {
	in := model.MonitorInput{Name: "Test", IntervalSeconds: 60, TimeoutSeconds: 5, RetryIntervalSeconds: 5, Config: config}
	if change != nil {
		change(&in)
	}
	return in
}

type testApp struct {
	*App
	t       *testing.T
	sent    []state.Alert
	stopped bool
}

func open(t *testing.T, dir string, check checks.Checker) *testApp {
	t.Helper()
	if check == nil {
		check = func(context.Context, model.MonitorConfig, time.Duration) model.CheckResult {
			panic("push monitors must not be checked")
		}
	}
	a := &testApp{t: t}
	var err error
	a.App, err = Open(&config.Config{DataDir: dir, RetentionDays: 30}, Options{
		Version: "1.2.3",
		Scheduler: scheduler.Options{
			Check:         check,
			StartJitter:   func(time.Duration) time.Duration { return 0 },
			ShutdownGrace: 200 * time.Millisecond,
			AlertSink:     func(_ *monitors.Row, alert state.Alert) error { a.sent = append(a.sent, alert); return nil },
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Start(); err != nil {
		t.Fatal(err)
	}
	return a
}

func (a *testApp) stop() {
	if a.stopped {
		return
	}
	a.stopped = true
	a.Stop()
	if err := a.Close(); err != nil {
		a.t.Error(err)
	}
}

func (a *testApp) must(err error) {
	a.t.Helper()
	if err != nil {
		a.t.Fatal(err)
	}
}

// add returns when the first check has started.
func (a *testApp) add(in model.MonitorInput) (id string) {
	a.t.Helper()
	defer time.Sleep(50 * time.Millisecond)
	a.Loop.Do(func() {
		row, err := a.Monitors.Create(in, a.now())
		a.must(err)
		a.must(a.Scheduler.MonitorChanged(row.ID))
		id = row.ID
	})
	return id
}

func (a *testApp) update(id string, in model.MonitorInput) (row *monitors.Row) {
	a.t.Helper()
	a.Loop.Do(func() {
		var err error
		row, err = a.Monitors.Update(id, in, a.now())
		a.must(err)
		a.must(a.Scheduler.MonitorChanged(id))
	})
	return row
}

func (a *testApp) row(id string) (row *monitors.Row) {
	a.t.Helper()
	a.Loop.Do(func() {
		var err error
		row, err = a.Monitors.Get(id)
		a.must(err)
	})
	return row
}

func (a *testApp) expect(id, status string) *monitors.Row {
	a.t.Helper()
	synctest.Wait()
	row := a.row(id)
	if row.Status != status {
		a.t.Fatalf("status %s, want %s", row.Status, status)
	}
	return row
}

func (a *testApp) incidents(id string) (list []model.Incident) {
	a.t.Helper()
	a.Loop.Do(func() {
		var err error
		list, err = a.Monitors.Incidents(id, 10)
		a.must(err)
	})
	return list
}

// alerts are the ones sent so far.
func (a *testApp) alerts() (list []state.Alert) {
	a.Loop.Do(func() { list = slices.Clone(a.sent) })
	return list
}

func (a *testApp) count(query string, args ...any) (n int) {
	a.t.Helper()
	a.Loop.Do(func() { a.must(a.DB.QueryRow(query, args...).Scan(&n)) })
	return n
}

func (a *testApp) exec(query string, args ...any) {
	a.t.Helper()
	a.Loop.Do(func() { a.must(a.DB.Run(query, args...)) })
}

func (a *testApp) checkNow(id string) { a.Loop.Do(func() { a.Scheduler.CheckNow(id) }) }

func (a *testApp) signal(id, status, message string) {
	a.t.Helper()
	a.Loop.Do(func() { a.must(a.Scheduler.RecordPush(id, scheduler.Signal{Status: status, Message: message})) })
}

// answers gives these results in turn, then up.
func answers(results ...model.CheckResult) (checks.Checker, *atomic.Int64) {
	var calls atomic.Int64
	return func(context.Context, model.MonitorConfig, time.Duration) model.CheckResult {
		if n := int(calls.Add(1)); n <= len(results) {
			return results[n-1]
		}
		return isUp
	}, &calls
}

// gate holds every check until the test lets it go, or it is cancelled.
type gate struct {
	started   chan model.MonitorConfig
	results   chan model.CheckResult
	cancelled atomic.Int64
}

func newGate() *gate {
	return &gate{started: make(chan model.MonitorConfig, 100), results: make(chan model.CheckResult)}
}

func (g *gate) check(ctx context.Context, config model.MonitorConfig, _ time.Duration) model.CheckResult {
	g.started <- config
	select {
	case result := <-g.results:
		return result
	case <-ctx.Done():
		g.cancelled.Add(1)
		return isDown
	}
}

func bubble(t *testing.T, name string, test func(t *testing.T)) {
	t.Run(name, func(t *testing.T) { synctest.Test(t, test) })
}

func TestSchedule(t *testing.T) {
	bubble(t, "checks again after every interval", func(t *testing.T) {
		check, calls := answers()
		a := open(t, t.TempDir(), check)
		defer a.stop()
		id := a.add(input(tcp, nil))
		a.expect(id, "up")
		time.Sleep(2*time.Minute + time.Second)
		synctest.Wait()
		if calls.Load() != 3 {
			t.Errorf("%d checks", calls.Load())
		}
	})

	// Otherwise the interface could show the result first and the older answer "pending" over it.
	bubble(t, "a new monitor is not checked before the request is answered", func(t *testing.T) {
		check, calls := answers()
		a := open(t, t.TempDir(), check)
		defer a.stop()
		a.Loop.Do(func() {
			row, err := a.Monitors.Create(input(tcp, nil), a.now())
			a.must(err)
			a.must(a.Scheduler.MonitorChanged(row.ID))
		})
		time.Sleep(40 * time.Millisecond)
		if synctest.Wait(); calls.Load() != 0 {
			t.Error("checked too early")
		}
		time.Sleep(20 * time.Millisecond)
		if synctest.Wait(); calls.Load() != 1 {
			t.Error("not checked")
		}
	})

	bubble(t, "retries sooner, then opens and closes an incident", func(t *testing.T) {
		check, calls := answers(isDown, isDown)
		a := open(t, t.TempDir(), check)
		defer a.stop()
		id := a.add(input(tcp, func(in *model.MonitorInput) { in.Retries = 1 }))
		a.expect(id, "pending")
		time.Sleep(5 * time.Second)
		a.expect(id, "down")
		if list := a.incidents(id); len(list) != 1 || list[0].ResolvedAt != nil || list[0].Cause != "Statuscode 503" {
			t.Errorf("got %+v", list)
		}
		time.Sleep(59 * time.Second)
		synctest.Wait()
		if calls.Load() != 2 {
			t.Error("once down, the next check waits for the full interval")
		}
		a.checkNow(id)
		a.expect(id, "up")
		if list := a.incidents(id); list[0].ResolvedAt == nil {
			t.Error("the incident is still open")
		}
		if len(a.alerts()) != 2 || a.alerts()[0].Kind != state.AlertDown || a.alerts()[1].Kind != state.AlertRecovered || a.alerts()[1].DurationMs != 59_000 {
			t.Errorf("got %+v", a.alerts())
		}
	})

	bubble(t, "failed attempts inside the budget do not count", func(t *testing.T) {
		check, _ := answers(isDown)
		a := open(t, t.TempDir(), check)
		defer a.stop()
		id := a.add(input(tcp, func(in *model.MonitorInput) { in.Retries, in.RetryIntervalSeconds = 3, 60 }))
		a.expect(id, "pending")
		a.checkNow(id)
		a.checkNow(id)
		a.Loop.Do(func() {
			row, err := a.Monitors.Get(id)
			a.must(err)
			summary, err := a.Monitors.Summary(row, a.now())
			a.must(err)
			if summary.Uptime24h == nil || *summary.Uptime24h != 100 {
				t.Errorf("uptime %v", summary.Uptime24h)
			}
			if b := summary.Beats; len(b) != 3 || b[0].Status != "pending" || b[0].Message == nil || b[1].Status != "up" || b[2].Status != "up" {
				t.Errorf("beats %+v", b)
			}
		})
		if a.count("SELECT up_checks * 1000 + down_checks * 100 + latency_sum FROM daily_stats") != 2014 || a.count("SELECT latency_count FROM daily_stats") != 2 {
			t.Error("wrong daily totals")
		}
	})

	bubble(t, "one check per monitor, 20 in all", func(t *testing.T) {
		var active, peak atomic.Int64
		check := func(context.Context, model.MonitorConfig, time.Duration) model.CheckResult {
			peak.Store(max(peak.Load(), active.Add(1)))
			time.Sleep(time.Second)
			active.Add(-1)
			return isUp
		}
		a := open(t, t.TempDir(), check)
		defer a.stop()
		id := a.add(input(tcp, nil))
		for range 3 {
			go a.checkNow(id)
		}
		time.Sleep(10 * time.Second)
		if peak.Load() != 1 {
			t.Errorf("%d checks of one monitor at once", peak.Load())
		}
		for range 45 {
			a.add(input(tcp, nil))
		}
		time.Sleep(10 * time.Second)
		if peak.Load() != 20 {
			t.Errorf("%d checks at once", peak.Load())
		}
		if a.count("SELECT COUNT(*) FROM monitors WHERE status = 'up'") != 46 {
			t.Error("not all were checked")
		}
	})

	bubble(t, "a crash in one check stops nothing", func(t *testing.T) {
		var bad, good atomic.Int64
		check := func(_ context.Context, config model.MonitorConfig, _ time.Duration) model.CheckResult {
			if config.Port == 666 {
				bad.Add(1)
				panic("kaputt")
			}
			good.Add(1)
			return isUp
		}
		a := open(t, t.TempDir(), check)
		defer a.stop()
		crashing := tcp
		crashing.Port = 666
		id := a.add(input(crashing, nil))
		a.add(input(tcp, nil))
		time.Sleep(2*time.Minute + time.Second)
		a.expect(id, "pending") // an internal error is no outage
		if bad.Load() != 3 || good.Load() != 3 {
			t.Errorf("%d and %d checks", bad.Load(), good.Load())
		}
	})
}

func TestChangesTakeEffectAtOnce(t *testing.T) {
	start := func(t *testing.T) (*testApp, *gate, string) {
		g := newGate()
		a := open(t, t.TempDir(), g.check)
		id := a.add(input(tcp, nil))
		<-g.started
		return a, g, id
	}

	bubble(t, "deleted during a check", func(t *testing.T) {
		a, g, id := start(t)
		defer a.stop()
		a.Loop.Do(func() {
			a.Scheduler.MonitorStopped(id)
			_, err := a.Monitors.Delete(id)
			a.must(err)
		})
		time.Sleep(time.Hour)
		if g.cancelled.Load() != 1 || len(g.started) != 0 || a.count("SELECT COUNT(*) FROM heartbeats") != 0 {
			t.Error("the check went on")
		}
	})

	bubble(t, "paused during a check, resumed later", func(t *testing.T) {
		a, g, id := start(t)
		defer a.stop()
		a.Loop.Do(func() {
			a.Scheduler.MonitorStopped(id)
			_, err := a.Monitors.Pause(id, a.now())
			a.must(err)
		})
		time.Sleep(time.Hour)
		a.expect(id, "paused")
		if len(g.started) != 0 || len(a.incidents(id)) != 0 || len(a.alerts()) != 0 {
			t.Error("the check counted")
		}
		a.Loop.Do(func() {
			_, err := a.Monitors.Resume(id, a.now())
			a.must(err)
			a.must(a.Scheduler.MonitorChanged(id))
		})
		a.expect(id, "pending")
		g.results <- isUp
		a.expect(id, "up")
	})

	bubble(t, "edited during a check", func(t *testing.T) {
		a, g, id := start(t)
		defer a.stop()
		other := tcp
		other.Port = 2
		a.update(id, input(other, nil))
		if config := <-g.started; config.Port != 2 {
			t.Errorf("checked port %d", config.Port)
		}
		synctest.Wait()
		if g.cancelled.Load() != 1 || a.row(id).LastCheckAt != nil {
			t.Error("the old check counted")
		}
		g.results <- isUp
		a.expect(id, "up")
	})

	bubble(t, "deleted while waiting for a slot", func(t *testing.T) {
		g := newGate()
		a := open(t, t.TempDir(), g.check)
		defer a.stop()
		var id string
		for range 21 {
			id = a.add(input(tcp, nil))
			synctest.Wait()
		}
		a.Loop.Do(func() {
			a.Scheduler.MonitorStopped(id)
			_, err := a.Monitors.Delete(id)
			a.must(err)
		})
		for range 20 {
			g.results <- isUp
		}
		synctest.Wait()
		if len(g.started) != 20 {
			t.Errorf("%d checks started", len(g.started))
		}
	})

	bubble(t, "stopping cancels a check that takes too long", func(t *testing.T) {
		a, g, _ := start(t)
		defer a.stop()
		began := time.Now()
		a.Stop()
		if g.cancelled.Load() != 1 || time.Since(began) > 2*time.Second {
			t.Errorf("stopped after %v", time.Since(began))
		}
	})

	bubble(t, "stopping records a check that ends in time", func(t *testing.T) {
		a, g, id := start(t)
		defer a.stop()
		go func() {
			time.Sleep(50 * time.Millisecond)
			g.results <- isUp
		}()
		a.Stop()
		a.expect(id, "up")
	})
}

func TestPush(t *testing.T) {
	bubble(t, "down without a signal, up with the next", func(t *testing.T) {
		a := open(t, t.TempDir(), nil)
		defer a.stop()
		id := a.add(input(push(30), nil))
		time.Sleep(89 * time.Second)
		a.expect(id, "pending")
		time.Sleep(2 * time.Second)
		if row := a.expect(id, "down"); !strings.Contains(*row.LastMessage, "Kein Signal") {
			t.Errorf("got %q", *row.LastMessage)
		}
		for range 4 {
			a.signal(id, "up", "ok")
			time.Sleep(80 * time.Second)
			a.expect(id, "up")
		}
		time.Sleep(11 * time.Second)
		a.expect(id, "down")
		a.signal(id, "up", "ok")
		a.expect(id, "up")
		for _, incident := range a.incidents(id) {
			if incident.ResolvedAt == nil {
				t.Error("an incident is still open")
			}
		}
	})

	bubble(t, "a reported failure ignores the retries", func(t *testing.T) {
		a := open(t, t.TempDir(), nil)
		defer a.stop()
		id := a.add(input(push(0), func(in *model.MonitorInput) { in.Retries = 5 }))
		a.signal(id, "down", "Backup fehlgeschlagen")
		a.expect(id, "down")
		if list := a.incidents(id); len(list) != 1 || list[0].Cause != "Backup fehlgeschlagen" {
			t.Errorf("got %+v", list)
		}
	})

	bubble(t, "a restart starts the time anew", func(t *testing.T) {
		dir := t.TempDir()
		first := open(t, dir, nil)
		up, down := first.add(input(push(0), nil)), first.add(input(push(0), nil))
		first.signal(up, "up", "ok")
		first.signal(down, "down", "kaputt")
		first.stop()

		time.Sleep(24 * time.Hour)
		second := open(t, dir, nil)
		defer second.stop()
		time.Sleep(59 * time.Second)
		second.expect(up, "up")
		if len(second.incidents(up)) != 0 {
			t.Error("a false alarm after the restart")
		}
		time.Sleep(2 * time.Second)
		second.expect(up, "down")
		second.expect(down, "down")
		if list := second.incidents(down); len(list) != 1 || list[0].ResolvedAt != nil {
			t.Errorf("got %+v", list)
		}
	})
}

func TestChangingTheType(t *testing.T) {
	bubble(t, "to push waits for the first signal", func(t *testing.T) {
		check, _ := answers()
		a := open(t, t.TempDir(), check)
		defer a.stop()
		id := a.add(input(tcp, nil))
		a.expect(id, "up")
		time.Sleep(time.Hour)
		row := a.update(id, input(push(60), nil))
		if row.Status != "pending" || row.StatusSince != a.now() || row.LastSignalAt != nil || row.LastCheckAt != nil || row.PushToken == nil {
			t.Errorf("got %+v", row)
		}
		time.Sleep(119 * time.Second)
		a.expect(id, "pending")
		if len(a.alerts()) != 0 {
			t.Errorf("got %+v", a.alerts())
		}
		time.Sleep(2 * time.Second)
		a.expect(id, "down")
		if len(a.alerts()) != 1 {
			t.Errorf("got %+v", a.alerts())
		}
	})

	bubble(t, "closes an incident silently", func(t *testing.T) {
		a := open(t, t.TempDir(), func(context.Context, model.MonitorConfig, time.Duration) model.CheckResult { return isDown })
		defer a.stop()
		id := a.add(input(tcp, nil))
		a.expect(id, "down")
		time.Sleep(time.Hour)
		a.update(id, input(push(60), nil))
		a.expect(id, "pending")
		if list := a.incidents(id); len(a.alerts()) != 1 || len(list) != 1 || *list[0].ResolvedAt != a.now() {
			t.Errorf("got %+v and %+v", a.alerts(), list)
		}
	})

	bubble(t, "leaves a pause alone", func(t *testing.T) {
		check, _ := answers()
		a := open(t, t.TempDir(), check)
		defer a.stop()
		id := a.add(input(tcp, nil))
		synctest.Wait()
		a.Loop.Do(func() {
			a.Scheduler.MonitorStopped(id)
			_, err := a.Monitors.Pause(id, a.now())
			a.must(err)
		})
		since := a.now()
		time.Sleep(time.Hour)
		if row := a.update(id, input(push(60), nil)); row.Status != "paused" || row.StatusSince != since {
			t.Errorf("got %+v", row)
		}
	})

	bubble(t, "the same type keeps the status", func(t *testing.T) {
		check, _ := answers()
		a := open(t, t.TempDir(), check)
		defer a.stop()
		id := a.add(input(tcp, nil))
		since := a.expect(id, "up").StatusSince
		time.Sleep(time.Hour)
		other := tcp
		other.Port = 2
		if row := a.update(id, input(other, nil)); row.Status != "up" || row.StatusSince != since || row.LastCheckAt == nil {
			t.Errorf("got %+v", row)
		}
	})
}

// warned has a certificate with 9 days left, and the alarm for it has gone out.
func warned(t *testing.T, config model.MonitorConfig) (a *testApp, id string, apply func(status string, expiresAt *int64) []state.Alert, expires int64) {
	t.Helper()
	a = open(t, t.TempDir(), func(ctx context.Context, _ model.MonitorConfig, _ time.Duration) model.CheckResult {
		<-ctx.Done()
		return isUp
	})
	expires = a.now() + 9*format.DayMs + 1000
	id = a.add(input(config, nil))
	apply = func(status string, expiresAt *int64) (alerts []state.Alert) {
		t.Helper()
		a.Loop.Do(func() {
			applied, err := a.Monitors.ApplyResult(id, state.Outcome{CheckResult: model.CheckResult{Status: status, Message: "ok", CertExpiresAt: expiresAt}, At: a.now()}, monitors.ApplyOptions{})
			a.must(err)
			alerts = applied.Alerts
		})
		return alerts
	}
	apply("up", &expires)
	if got := apply("warn", &expires); len(got) != 1 {
		t.Fatalf("got %+v", got)
	}
	return a, id, apply, expires
}

func TestCertificateStateAcrossEdits(t *testing.T) {
	web := func(url string, change func(*model.MonitorConfig)) model.MonitorConfig {
		c := model.MonitorConfig{Type: "http", URL: url, Method: "GET", AcceptedStatus: "200-299", FollowRedirects: true, CertWarnDays: 14}
		if change != nil {
			change(&c)
		}
		return c
	}
	const site = "https://example.test/"

	bubble(t, "other settings do not alarm again", func(t *testing.T) {
		a, id, apply, expires := warned(t, web(site, nil))
		defer a.stop()
		for _, config := range []model.MonitorConfig{
			web(site, func(c *model.MonitorConfig) { c.Keyword = "hallo" }), web(site, func(c *model.MonitorConfig) { c.FollowRedirects = false }),
			web("https://example.test/anderer/pfad?x=1", nil), web("https://EXAMPLE.test:443/", nil),
		} {
			if row := a.update(id, input(config, nil)); row.CertExpiresAt == nil || *row.CertExpiresAt != expires || *row.LastCertAlertDays != 14 {
				t.Errorf("%+v: got %+v", config, row)
			}
			if got := apply("warn", &expires); len(got) != 0 {
				t.Errorf("%+v: alarmed %+v", config, got)
			}
		}
		later := expires + 90*format.DayMs
		if got := apply("up", &later); len(got) != 1 || got[0].Kind != state.AlertCertRenewed {
			t.Errorf("got %+v", got)
		}
	})

	for _, url := range []string{"https://other.test/", "https://example.test:8443/", "http://example.test/"} {
		bubble(t, "another place starts over: "+url, func(t *testing.T) {
			a, id, apply, _ := warned(t, web(site, nil))
			defer a.stop()
			if row := a.update(id, input(web(url, nil), nil)); row.CertExpiresAt != nil || row.LastCertAlertDays != nil {
				t.Errorf("got %+v", row)
			}
			far := a.now() + 300*format.DayMs
			if got := apply("up", &far); len(got) != 0 {
				t.Errorf("an edit is no renewal: %+v", got)
			}
		})
	}

	bubble(t, "warnings turned off are no renewal", func(t *testing.T) {
		a, id, apply, expires := warned(t, web(site, nil))
		defer a.stop()
		a.update(id, input(web(site, func(c *model.MonitorConfig) { c.CertWarnDays = 0 }), nil))
		if got := apply("up", &expires); len(got) != 0 {
			t.Errorf("got %+v", got)
		}
	})

	bubble(t, "certificate monitors", func(t *testing.T) {
		config := model.MonitorConfig{Type: "certificate", Host: "example.test", Port: 443, WarnDays: 14}
		a, id, _, expires := warned(t, config)
		defer a.stop()
		config.WarnDays = 30
		if row := a.update(id, input(config, nil)); row.CertExpiresAt == nil || *row.CertExpiresAt != expires {
			t.Errorf("got %+v", row)
		}
		config.Host = "other.test"
		if row := a.update(id, input(config, nil)); row.CertExpiresAt != nil {
			t.Errorf("got %+v", row)
		}
	})
}

func TestRetention(t *testing.T) {
	bubble(t, "deletes what is old", func(t *testing.T) {
		check, _ := answers()
		a := open(t, t.TempDir(), check)
		defer a.stop()
		id := a.add(input(tcp, nil))
		synctest.Wait()
		a.exec("DELETE FROM heartbeats")
		a.exec("DELETE FROM daily_stats")
		now, day := a.now(), format.DayMs
		const incident = "INSERT INTO incidents (id, monitor_id, started_at, resolved_at, cause) VALUES (?, ?, ?, ?, 'x')"
		a.exec(incident, "old", id, now-500*day, now-401*day)
		a.exec(incident, "recent", id, now-500*day, now-399*day)
		a.exec(incident, "open", id, now-500*day, nil)
		a.exec("INSERT INTO heartbeats (monitor_id, at, status) VALUES (?, ?, 'up'), (?, ?, 'up')", id, now-31*day, id, now-29*day)
		a.exec("INSERT INTO daily_stats (monitor_id, day, up_checks) VALUES (?, ?, 1), (?, ?, 1)", id, format.DayKey(now, -401), id, format.DayKey(now, -399))
		a.exec("INSERT INTO users (id, username, password_hash, created_at) VALUES ('u', 'a', 'x', 0)")
		a.exec("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('old', 'u', 0, ?), ('live', 'u', 0, ?)", now-1, now+1000)
		a.Loop.Do(func() { a.must(retention.Prune(a.DB, 30, now)) })
		for query, want := range map[string]int{
			"SELECT COUNT(*) FROM incidents WHERE id IN ('recent', 'open')": 2, "SELECT COUNT(*) FROM incidents": 2, "SELECT COUNT(*) FROM heartbeats": 1,
			"SELECT COUNT(*) FROM daily_stats": 1, "SELECT COUNT(*) FROM sessions WHERE token_hash = 'live'": 1, "SELECT COUNT(*) FROM sessions": 1,
		} {
			if got := a.count(query); got != want {
				t.Errorf("%s: %d", query, got)
			}
		}
	})
}

func TestAlertEvents(t *testing.T) {
	row := &monitors.Row{ID: "m1", Name: "Shop", Type: "certificate", Config: `{"type":"certificate","host":"shop.example","port":443,"warnDays":14}`}
	at := time.Date(2026, 11, 8, 10, 41, 0, 0, time.UTC).UnixMilli()
	for _, c := range []struct {
		alert                 state.Alert
		kind, severity, title string
	}{
		{state.Alert{Kind: state.AlertDown, Message: "Verbindung abgelehnt"}, "monitor.down", "critical", "Shop ist ausgefallen: Verbindung abgelehnt"},
		{state.Alert{Kind: state.AlertRecovered, DurationMs: 60_000}, "monitor.up", "", ""},
		{state.Alert{Kind: state.AlertCertExpiring, DaysLeft: model.Ptr[int64](3)}, "certificate.expiring", "warning", "Zertifikat von shop.example läuft in 3 Tagen ab"},
		{state.Alert{Kind: state.AlertCertRenewed}, "certificate.renewed", "", ""},
	} {
		event, err := core.AlertEvent(row, c.alert, at)
		if err != nil || event.Type != c.kind || c.severity != "" && event.Severity != c.severity || c.title != "" && event.Title != c.title || event.OccurredAt != "2026-11-08T10:41:00.000Z" {
			t.Errorf("got %+v, %v", event, err)
		}
	}
}
