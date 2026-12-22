// Package scheduler decides when each monitor is checked and what follows from the result.
package scheduler

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"slices"
	"time"

	"pk95uptime/internal/channels"
	"pk95uptime/internal/checks"
	"pk95uptime/internal/events"
	"pk95uptime/internal/log"
	"pk95uptime/internal/loop"
	"pk95uptime/internal/model"
	"pk95uptime/internal/monitors"
	"pk95uptime/internal/notify"
	"pk95uptime/internal/state"
)

const (
	maxStartJitter      = 30 * time.Second
	maxConcurrentChecks = 20
	shutdownGrace       = 5 * time.Second
	retryAfterError     = time.Minute
	// How long a new or edited monitor waits for its check. The answer to the request, which still says
	// "pending", has to reach the browser before the result does on the live stream, or it wins there.
	changeDelay = 50 * time.Millisecond
)

type entry struct {
	id string
	// generation is bumped on every settings change. A result of an older generation is discarded.
	generation int
	timer      *time.Timer
	cancel     context.CancelFunc
	// inFlight is closed when the running check is over and the next one is planned.
	inFlight chan struct{}
	// nextDelay is decided by the last result; 0 falls back to the interval.
	nextDelay time.Duration
	// lastMissAt is when the last missed-signal heartbeat was written for a push monitor, 0 if never.
	lastMissAt int64
	// memory is the state while results cannot be written, see apply.
	memory *monitors.Memory
}

// Signal is what a push monitor's URL received.
type Signal struct {
	Status    string
	Message   string
	LatencyMs *int64
}

type Options struct {
	Check         checks.Checker
	MaxConcurrent int
	// StartJitter is the start offset for a monitor with this interval. Defaults to random.
	StartJitter   func(interval time.Duration) time.Duration
	ShutdownGrace time.Duration
	// AlertSink receives every alert instead of the notification channels. Set in Core mode, where
	// PK95 Core sends the notifications.
	AlertSink func(row *monitors.Row, alert state.Alert) error
}

// Scheduler belongs to the holder of the loop lock.
type Scheduler struct {
	loop     *loop.Loop
	monitors *monitors.Store
	channels *channels.Store
	notifier *notify.Notifier
	bus      *events.Bus
	now      func() int64
	options  Options

	entries   map[string]*entry
	free      int
	waiting   []chan struct{}
	started   bool
	startedAt int64
}

func New(l *loop.Loop, m *monitors.Store, c *channels.Store, n *notify.Notifier, b *events.Bus, now func() int64, options Options) *Scheduler {
	if options.Check == nil {
		options.Check = checks.Run
	}
	if options.MaxConcurrent == 0 {
		options.MaxConcurrent = maxConcurrentChecks
	}
	if options.StartJitter == nil {
		options.StartJitter = func(interval time.Duration) time.Duration {
			return rand.N(max(1, min(interval, maxStartJitter)))
		}
	}
	if options.ShutdownGrace == 0 {
		options.ShutdownGrace = shutdownGrace
	}
	return &Scheduler{loop: l, monitors: m, channels: c, notifier: n, bus: b, now: now, options: options, entries: map[string]*entry{}, free: options.MaxConcurrent}
}

// pushDeadline is the moment a push monitor misses its deadline. The clock never starts before the
// server did: while the server is down no signal can arrive, so without this floor every restart
// would raise false alarms.
func pushDeadline(row *monitors.Row, graceSeconds, startedAt, lastMissAt int64) int64 {
	base := max(startedAt, lastMissAt)
	if row.LastSignalAt != nil {
		base = max(base, *row.LastSignalAt)
	}
	if row.Status == "pending" {
		// A new or resumed monitor has not had its chance to send a signal yet.
		base = max(base, row.StatusSince)
	}
	return base + (row.IntervalSeconds+graceSeconds)*1000
}

func (s *Scheduler) Running() bool { return s.started }

func interval(row *monitors.Row) time.Duration {
	return time.Duration(row.IntervalSeconds) * time.Second
}

func (s *Scheduler) Start() error {
	rows, err := s.monitors.List()
	if err != nil {
		return err
	}
	s.started = true
	s.startedAt = s.now()
	for i := range rows {
		row := &rows[i]
		if row.Status == "paused" {
			continue
		}
		e := s.ensure(row.ID)
		if row.Type != "push" {
			s.arm(e, s.options.StartJitter(interval(row)))
		} else if err := s.armPush(e, row); err != nil {
			s.planningFailed(e, err)
		}
	}
	return nil
}

func (s *Scheduler) planningFailed(e *entry, err error) {
	log.Error("Monitor "+e.id+": Planung fehlgeschlagen", err)
	s.arm(e, retryAfterError)
}

// MonitorChanged is called after a monitor was created, edited or resumed. The check follows almost at once.
func (s *Scheduler) MonitorChanged(id string) error {
	if !s.started {
		return nil
	}
	row, err := s.monitors.Get(id)
	if err != nil {
		return err
	}
	if row == nil || row.Status == "paused" {
		s.MonitorStopped(id)
		return nil
	}
	e := s.ensure(id)
	e.generation++
	e.memory = nil // the settings changed, the next result starts from what is stored
	e.nextDelay = 0
	e.lastMissAt = 0
	clearTimer(e)
	switch {
	case e.inFlight != nil:
		// Never overlap: settle sees the new generation and starts over straight away.
		e.cancel()
	case row.Type == "push":
		return s.armPush(e, row)
	default:
		s.arm(e, changeDelay)
	}
	return nil
}

// MonitorStopped is called after a monitor was paused or deleted. Any running check is abandoned.
func (s *Scheduler) MonitorStopped(id string) {
	e := s.entries[id]
	if e == nil {
		return
	}
	e.generation++
	clearTimer(e)
	if e.cancel != nil {
		e.cancel()
	}
	delete(s.entries, id)
}

// CheckNow runs a check, or waits for the one already running.
func (s *Scheduler) CheckNow(id string) {
	if e := s.entries[id]; e != nil {
		s.runActive(e)
		done := e.inFlight
		s.loop.Await(func() { <-done })
	}
}

// RecordPush records a signal received on a push monitor's URL.
func (s *Scheduler) RecordPush(id string, signal Signal) error {
	// A signal is a statement, not an attempt, so the retry budget does not apply.
	options := monitors.ApplyOptions{Signal: true, IgnoreRetries: true}
	e := s.entries[id]
	if e != nil {
		options.From = e.memory // a missed signal reported from memory, see apply
	}
	applied, err := s.monitors.ApplyResult(id, state.Outcome{
		CheckResult: model.CheckResult{Status: signal.Status, LatencyMs: signal.LatencyMs, Message: signal.Message},
		At:          s.now(),
	}, options)
	if err != nil || applied == nil {
		return err // the sender learns that it did not count and can try again
	}
	if e != nil {
		e.memory = nil
	}
	s.publishResult(id, applied)
	if e != nil {
		e.lastMissAt = 0
		return s.armPush(e, applied.Row)
	}
	return nil
}

// Stop ends the timers, gives running checks a moment to finish, then abandons the rest.
func (s *Scheduler) Stop() {
	s.started = false
	var running []chan struct{}
	for _, e := range s.entries {
		clearTimer(e)
		if e.inFlight != nil {
			running = append(running, e.inFlight)
		}
	}
	s.loop.Await(func() {
		grace := time.After(s.options.ShutdownGrace)
		for _, done := range running {
			select {
			case <-done:
			case <-grace:
				return
			}
		}
	})
	for _, e := range s.entries {
		e.generation++
		if e.cancel != nil {
			e.cancel()
		}
	}
	s.loop.Await(func() {
		for _, done := range running {
			<-done
		}
	})
	clear(s.entries)
}

func (s *Scheduler) ensure(id string) *entry {
	e := s.entries[id]
	if e == nil {
		e = &entry{id: id}
		s.entries[id] = e
	}
	return e
}

func clearTimer(e *entry) {
	if e.timer != nil {
		e.timer.Stop()
		e.timer = nil
	}
}

func (s *Scheduler) arm(e *entry, delay time.Duration) {
	clearTimer(e)
	var timer *time.Timer
	timer = time.AfterFunc(max(0, delay), func() {
		s.loop.Lock()
		defer s.loop.Unlock()
		// Stop does not reach a timer that already fired and waits for the lock.
		if e.timer == timer {
			s.onTimer(e)
		}
	})
	e.timer = timer
}

func (s *Scheduler) armPush(e *entry, row *monitors.Row) error {
	config, err := row.ParseConfig()
	if err != nil {
		return err
	}
	deadline := pushDeadline(row, config.GraceSeconds, s.startedAt, e.lastMissAt)
	s.arm(e, time.Duration(deadline-s.now())*time.Millisecond)
	return nil
}

func (s *Scheduler) onTimer(e *entry) {
	e.timer = nil
	row, err := s.monitors.Get(e.id)
	switch {
	case err != nil:
	case row == nil || row.Status == "paused":
		delete(s.entries, e.id)
	case row.Type == "push":
		err = s.onPushDeadline(e, row)
	default:
		s.runActive(e)
	}
	if err != nil {
		log.Error("Monitor "+e.id+": Zeitgeber fehlgeschlagen", err)
		if s.started && s.entries[e.id] == e {
			s.arm(e, retryAfterError)
		}
	}
}

func (s *Scheduler) onPushDeadline(e *entry, row *monitors.Row) error {
	config, err := row.ParseConfig()
	if err != nil {
		return err
	}
	now := s.now()
	if now < pushDeadline(row, config.GraceSeconds, s.startedAt, e.lastMissAt) {
		return s.armPush(e, row)
	}
	applied, err := s.apply(e, row, state.Outcome{
		CheckResult: model.CheckResult{Status: "down", Message: fmt.Sprintf("Kein Signal innerhalb von %d s", row.IntervalSeconds+config.GraceSeconds)},
		At:          now,
	}, monitors.ApplyOptions{IgnoreRetries: true})
	if err != nil {
		return err
	}
	e.lastMissAt = now
	if applied == nil {
		return nil
	}
	s.publishResult(e.id, applied)
	return s.armPush(e, applied.Row)
}

func (s *Scheduler) runActive(e *entry) {
	if e.inFlight != nil {
		return
	}
	clearTimer(e)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	e.cancel, e.inFlight = cancel, done
	generation := e.generation
	go func() {
		defer close(done)
		defer cancel()
		s.loop.Lock()
		defer s.loop.Unlock()
		err := s.execute(ctx, e, generation)
		if err != nil && ctx.Err() == nil {
			log.Error("Monitor "+e.id+": Prüfung fehlgeschlagen", err)
		}
		e.inFlight, e.cancel = nil, nil
		s.settle(e, generation)
	}()
}

// acquire takes a place among the running checks. A waiter that is cancelled leaves the queue
// instead.
func (s *Scheduler) acquire(ctx context.Context) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if s.free > 0 {
		s.free--
		return nil
	}
	turn := make(chan struct{})
	s.waiting = append(s.waiting, turn)
	s.loop.Await(func() {
		select {
		case <-turn:
		case <-ctx.Done():
		}
	})
	if i := slices.Index(s.waiting, turn); i >= 0 {
		s.waiting = slices.Delete(s.waiting, i, i+1)
		return ctx.Err()
	}
	return nil
}

func (s *Scheduler) release() {
	if len(s.waiting) == 0 {
		s.free++
		return
	}
	next := s.waiting[0]
	s.waiting = s.waiting[1:]
	close(next)
}

func (s *Scheduler) execute(ctx context.Context, e *entry, generation int) error {
	if err := s.acquire(ctx); err != nil {
		return err
	}
	defer s.release()
	row, err := s.monitors.Get(e.id)
	if err != nil || row == nil || row.Status == "paused" || generation != e.generation {
		return err
	}
	config, err := row.ParseConfig()
	if err != nil {
		return err
	}
	var result model.CheckResult
	s.loop.Await(func() {
		err = loop.Protect(func() { result = s.options.Check(ctx, config, time.Duration(row.TimeoutSeconds)*time.Second) })
	})
	if err != nil {
		return err
	}
	// Edited, paused or deleted while the check ran: the answer is about the past.
	if generation != e.generation {
		return nil
	}
	applied, err := s.apply(e, row, state.Outcome{CheckResult: result, At: s.now()}, monitors.ApplyOptions{})
	if err != nil || applied == nil {
		return err
	}
	e.nextDelay = interval(applied.Row)
	if applied.Retry {
		e.nextDelay = time.Duration(applied.Row.RetryIntervalSeconds) * time.Second
	}
	s.publishResult(e.id, applied)
	return nil
}

// apply writes a result. If the database cannot be written (a full disk), the result is applied to a
// copy of the state in memory instead: the alert still goes out, once, and the next check goes on from
// that copy instead of reporting the same change again. Once writing works again, the stored state is
// brought to that copy first, so that alerts, incident and history go on from what was reported.
func (s *Scheduler) apply(e *entry, row *monitors.Row, outcome state.Outcome, options monitors.ApplyOptions) (*monitors.Applied, error) {
	options.From = e.memory
	applied, err := s.monitors.ApplyResult(e.id, outcome, options)
	if err == nil {
		e.memory = nil
		return applied, nil
	}
	log.Error("Monitor "+e.id+": Ergebnis nicht gespeichert, es gilt der Stand im Speicher", err)
	memory := monitors.Memory{Runtime: row.Runtime()}
	if e.memory != nil {
		memory = *e.memory
	}
	next, nextErr := monitors.Next(row, memory.Runtime, outcome, options)
	if nextErr != nil {
		return nil, errors.Join(err, nextErr)
	}
	memory.Runtime = next.State
	if next.Incident == state.IncidentOpen {
		memory.Cause = next.Cause
	}
	e.memory = &memory
	return &monitors.Applied{Row: row.WithResult(next.State, outcome), Alerts: next.Alerts, Retry: next.Retry}, nil
}

// settle schedules what comes after a finished check.
func (s *Scheduler) settle(e *entry, generation int) {
	if !s.started || s.entries[e.id] != e {
		return
	}
	delay := e.nextDelay
	e.nextDelay = 0
	row, err := s.monitors.Get(e.id)
	switch {
	case err != nil:
	case row == nil || row.Status == "paused":
		delete(s.entries, e.id)
	case row.Type == "push":
		err = s.armPush(e, row)
	case generation != e.generation:
		s.arm(e, changeDelay)
	case delay > 0:
		s.arm(e, delay)
	default:
		s.arm(e, interval(row))
	}
	if err != nil {
		s.planningFailed(e, err)
	}
}

// publishResult sends the live update and alerts. A failure here must not affect the check loop.
func (s *Scheduler) publishResult(id string, applied *monitors.Applied) {
	if err := s.distribute(id, applied); err != nil {
		log.Error("Monitor "+id+": Ergebnis nicht verteilt", err)
	}
}

func (s *Scheduler) distribute(id string, applied *monitors.Applied) error {
	summary, err := s.monitors.Summary(applied.Row, s.now())
	if err != nil {
		return err
	}
	s.bus.Publish(events.Monitor(summary))
	if len(applied.Alerts) == 0 {
		return nil
	}
	if s.options.AlertSink != nil {
		for _, alert := range applied.Alerts {
			if err := s.options.AlertSink(applied.Row, alert); err != nil {
				return err
			}
		}
		return nil
	}
	targets, err := s.channels.EnabledForMonitor(id)
	if err != nil {
		return err
	}
	at := s.now()
	if applied.Row.LastCheckAt != nil {
		at = *applied.Row.LastCheckAt
	}
	for _, alert := range applied.Alerts {
		queued, err := notify.NewAlert(applied.Row, alert)
		if err != nil {
			return err
		}
		if len(targets) > 0 {
			s.notifier.Dispatch(targets, id, queued, at)
		}
	}
	return nil
}
