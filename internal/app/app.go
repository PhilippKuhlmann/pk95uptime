// Package app wires all services together.
package app

import (
	"time"

	"pk95uptime/internal/auth"
	"pk95uptime/internal/channels"
	"pk95uptime/internal/checks"
	"pk95uptime/internal/config"
	"pk95uptime/internal/core"
	"pk95uptime/internal/demo"
	"pk95uptime/internal/events"
	"pk95uptime/internal/httpapi"
	"pk95uptime/internal/loop"
	"pk95uptime/internal/monitors"
	"pk95uptime/internal/notify"
	"pk95uptime/internal/passkeys"
	"pk95uptime/internal/ratelimit"
	"pk95uptime/internal/retention"
	"pk95uptime/internal/scheduler"
	"pk95uptime/internal/state"
	"pk95uptime/internal/statuspage"
	"pk95uptime/internal/store"
	"pk95uptime/internal/web"
)

const (
	drainTimeout = 3 * time.Second

	// One password check takes about 100 ms of a CPU and 32 MiB of memory.
	concurrentPasswordChecks = 2
	queuedPasswordChecks     = 16
	passwordRetryAfter       = 3 * time.Second
)

// Options replace parts in tests. The zero value is the real app.
type Options struct {
	Version   string
	Now       func() int64
	Notifier  notify.Options
	Scheduler scheduler.Options
	Core      core.Options
	// Server changes the HTTP server before its first request.
	Server func(*httpapi.Server)
}

type App struct {
	Loop      *loop.Loop
	Config    *config.Config
	DB        *store.DB
	Monitors  *monitors.Store
	Channels  *channels.Store
	Bus       *events.Bus
	Notifier  *notify.Notifier
	Core      *core.Events
	Scheduler *scheduler.Scheduler
	Auth      *auth.Service
	Pages     *statuspage.Service
	Passkeys  *passkeys.Service
	HTTP      *httpapi.Server

	now           func() int64
	stopRetention func()
	removeData    func()
	stopped       bool
}

// Open prepares the app without starting checks. In demo mode it runs on a fresh database in a
// temporary directory, never in DATA_DIR, filled with the sample data.
func Open(cfg *config.Config, options Options) (_ *App, err error) {
	a := &App{Loop: loop.New(), Config: cfg, now: options.Now, removeData: func() {}}
	if a.now == nil {
		a.now = func() int64 { return time.Now().UnixMilli() }
	}
	dataDir := cfg.DataDir
	var demoCheck checks.Checker
	if cfg.Demo {
		if dataDir, a.removeData, err = demo.DataDir(); err != nil {
			return nil, err
		}
		demoCheck = demo.Checker(a.now(), a.now)
		options.Notifier.Offline = demo.NotSent
	}
	defer func() {
		if err != nil {
			if a.DB != nil {
				_ = a.DB.Close()
			}
			a.removeData()
		}
	}()
	if a.DB, err = store.Open(dataDir); err != nil {
		return nil, err
	}

	a.Monitors = monitors.NewStore(a.DB)
	a.Channels = channels.NewStore(a.DB)
	a.Bus = events.NewBus()
	a.Notifier = notify.New(a.Loop, a.DB, a.Channels, a.now, options.Notifier)
	if cfg.Core != nil {
		// PK95 Core owns the notification channels, so alerts go there.
		a.Core = core.NewEvents(a.Loop, *cfg.Core, a.now, options.Core)
		options.Scheduler.AlertSink = func(row *monitors.Row, alert state.Alert) error {
			event, err := core.AlertEvent(row, alert, a.now())
			if err == nil {
				a.Core.Send(event)
			}
			return err
		}
	}
	if options.Scheduler.Check == nil {
		options.Scheduler.Check = demoCheck
	}
	a.Scheduler = scheduler.New(a.Loop, a.Monitors, a.Channels, a.Notifier, a.Bus, a.now, options.Scheduler)
	a.Auth = auth.NewService(a.DB, a.now, ratelimit.NewGate(a.Loop, concurrentPasswordChecks, queuedPasswordChecks, passwordRetryAfter))
	a.Pages = statuspage.NewService(a.DB, a.Monitors, a.now)
	a.Passkeys = passkeys.NewService(a.DB, a.now)
	a.HTTP = &httpapi.Server{
		Loop: a.Loop, Config: cfg, Version: options.Version, DB: a.DB, Monitors: a.Monitors, Channels: a.Channels,
		Notifier: a.Notifier, Scheduler: a.Scheduler, Bus: a.Bus, Auth: a.Auth, Pages: a.Pages, Passkeys: a.Passkeys,
		Now: a.now, Check: demoCheck,
	}
	a.HTTP.Interface, err = web.New(web.Config{API: a.HTTP, Version: options.Version, Demo: cfg.Demo, Core: cfg.Core != nil,
		Now: func() time.Time { return time.UnixMilli(a.now()) }})
	if err != nil {
		return nil, err
	}
	if options.Server != nil {
		options.Server(a.HTTP)
	}
	if err = a.HTTP.Init(); err != nil {
		return nil, err
	}
	if cfg.Demo {
		a.Loop.Do(func() {
			err = demo.Seed(demo.Target{DB: a.DB, Monitors: a.Monitors, Channels: a.Channels, Pages: a.Pages, Auth: a.Auth}, a.now())
		})
		if err != nil {
			return nil, err
		}
	}
	return a, nil
}

// Start begins checking and cleaning up.
func (a *App) Start() (err error) {
	a.Loop.Do(func() {
		if err = a.Monitors.RebuildBuckets(a.now()); err != nil {
			return
		}
		a.stopRetention = retention.Start(a.Loop, a.DB, int64(a.Config.RetentionDays), a.now)
		if err = a.Scheduler.Start(); err == nil && a.Core == nil {
			err = a.Notifier.Start()
		}
	})
	return err
}

// Stop ends the live streams, the checks and the deliveries, each within a few seconds. Requests still
// running may use the database until close is called.
func (a *App) Stop() {
	a.Loop.Do(func() {
		if a.stopped {
			return
		}
		a.stopped = true
		if a.stopRetention != nil {
			a.stopRetention()
		}
		a.Bus.CloseAll()
		a.Scheduler.Stop()
		a.Notifier.Drain(drainTimeout)
		if a.Core != nil {
			a.Core.Drain(drainTimeout)
		}
	})
}

// Close closes the database, and in demo mode removes it.
func (a *App) Close() (err error) {
	a.Loop.Do(func() { err = a.DB.Close() })
	a.removeData()
	return err
}
