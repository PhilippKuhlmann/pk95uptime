package notify

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"pk95uptime/internal/channels"
	"pk95uptime/internal/format"
	"pk95uptime/internal/log"
	"pk95uptime/internal/loop"
	"pk95uptime/internal/model"
	"pk95uptime/internal/state"
	"pk95uptime/internal/store"
)

const maxQueuedPerChannel = 200

// defaultBackoff are the waits between attempts; the last one repeats until maxAge.
var defaultBackoff = []time.Duration{
	2 * time.Second, 8 * time.Second, 30 * time.Second, 2 * time.Minute, 5 * time.Minute, 15 * time.Minute, 30 * time.Minute, time.Hour,
}

const (
	// maxAge is how long a message is retried before it is given up.
	maxAge = 24 * time.Hour
	// lateAfter: a message delivered this long after its event says when it happened.
	lateAfter = time.Minute
	// retryAfterError is the wait after the database could not be read.
	retryAfterError = time.Minute
)

type Options struct {
	Deps Deps
	// Backoff holds the waits between attempts. The last one repeats until a message is a day old.
	Backoff []time.Duration
	// Offline is for the demo: nothing is sent, every channel records this text instead.
	Offline string
}

// Notifier belongs to the holder of the loop lock. Every message is stored (table outbox) before the
// first attempt and removed once it is delivered, refused for good or a day old. Each channel works
// through its messages in order, one at a time, so that "down" never arrives after "up". The stored
// message holds no secrets: every attempt uses the current settings of the channel.
type Notifier struct {
	loop     *loop.Loop
	db       *store.DB
	channels *channels.Store
	now      func() int64
	options  Options
	// workers has the wake-up signal of every channel that is working through its messages.
	workers map[string]chan struct{}
	// held are messages that could not be stored (a full disk). They are sent from memory, so they do
	// not survive a restart, but they are not lost while the program runs.
	held   map[string][]*queued
	stop   chan struct{}
	idle   chan struct{}
	closed bool
}

func New(l *loop.Loop, db *store.DB, list *channels.Store, now func() int64, options Options) *Notifier {
	if options.Deps.HTTP == nil {
		options.Deps.HTTP = NewTransport()
	}
	if options.Deps.SendMail == nil {
		options.Deps.SendMail = SendMail
	}
	if len(options.Backoff) == 0 {
		options.Backoff = defaultBackoff
	}
	return &Notifier{loop: l, db: db, channels: list, now: now, options: options, workers: map[string]chan struct{}{}, held: map[string][]*queued{}, stop: make(chan struct{})}
}

// Start resumes the messages a previous run could not deliver.
func (n *Notifier) Start() error {
	ids, err := store.All(n.db, store.Value[string], "SELECT DISTINCT channel_id FROM outbox")
	if err != nil {
		return err
	}
	for _, id := range ids {
		n.wake(id)
	}
	return nil
}

// Dispatch stores the alert for each channel and returns, so a slow channel never holds up a check.
// at is when the alert happened.
func (n *Notifier) Dispatch(list []channels.Stored, monitorID string, alert Alert, at int64) {
	payload, err := json.Marshal(alert)
	if err != nil {
		log.Error("Monitor "+monitorID+": Benachrichtigung nicht gespeichert", err)
		return
	}
	for _, channel := range list {
		queued, err := store.One(n.db, store.Value[int], "SELECT COUNT(*) FROM outbox WHERE channel_id = ?", channel.ID)
		if err == nil && *queued >= maxQueuedPerChannel {
			n.recordError(channel, "Warteschlange voll, Nachricht verworfen")
			continue
		}
		if err == nil {
			err = n.db.Run("INSERT INTO outbox (channel_id, monitor_id, occurred_at, alert, next_at) VALUES (?, ?, ?, ?, ?)",
				channel.ID, monitorID, at, string(payload), n.now())
		}
		if err != nil {
			n.hold(channel, monitorID, string(payload), at, err)
		}
		n.wake(channel.ID)
	}
}

// hold keeps a message in memory that could not be stored. It goes out after the stored messages of
// the channel that were there before it, so the order stays.
func (n *Notifier) hold(channel channels.Stored, monitorID, payload string, at int64, err error) {
	log.Error("Kanal "+channel.ID+": Benachrichtigung nicht gespeichert, sie wird aus dem Speicher gesendet", err)
	if len(n.held[channel.ID]) >= maxQueuedPerChannel {
		n.recordError(channel, "Warteschlange voll, Nachricht verworfen")
		return
	}
	var after int64
	if last, err := store.One(n.db, store.Value[int64], "SELECT COALESCE(MAX(id), 0) FROM outbox WHERE channel_id = ?", channel.ID); err == nil {
		after = *last
	}
	n.held[channel.ID] = append(n.held[channel.ID], &queued{after: after, monitorID: monitorID, occurredAt: at, alert: payload, nextAt: n.now()})
}

// Retry sends the waiting messages of a channel at once, e.g. after its settings were corrected.
func (n *Notifier) Retry(channelID string) {
	if err := n.db.Run("UPDATE outbox SET next_at = ? WHERE channel_id = ?", n.now(), channelID); err != nil {
		log.Error("Kanal "+channelID+": Warteschlange nicht geändert", err)
	}
	for _, q := range n.held[channelID] {
		q.nextAt = n.now()
	}
	n.wake(channelID)
}

// wake starts the worker of a channel, or makes it look at its queue again.
func (n *Notifier) wake(id string) {
	if n.closed {
		return
	}
	if signal, running := n.workers[id]; running {
		select {
		case signal <- struct{}{}:
		default:
		}
		return
	}
	signal := make(chan struct{}, 1)
	n.workers[id] = signal
	go n.work(id, signal)
}

// queued is a stored message, or with id 0 one held in memory.
type queued struct {
	id int64
	// after is, for a held message, the last stored message of the channel that goes out before it.
	after      int64
	monitorID  string
	occurredAt int64
	alert      string
	attempts   int
	nextAt     int64
}

func (n *Notifier) head(channelID string) (*queued, error) {
	return store.One(n.db, func(r store.Scanner) (queued, error) {
		var q queued
		err := r.Scan(&q.id, &q.monitorID, &q.occurredAt, &q.alert, &q.attempts, &q.nextAt)
		return q, err
	}, "SELECT id, monitor_id, occurred_at, alert, attempts, next_at FROM outbox WHERE channel_id = ? ORDER BY id LIMIT 1", channelID)
}

func (n *Notifier) work(id string, signal chan struct{}) {
	n.loop.Lock()
	defer n.loop.Unlock()
	defer func() {
		delete(n.workers, id)
		if len(n.workers) == 0 && n.idle != nil {
			close(n.idle)
			n.idle = nil
		}
	}()
	longest := n.options.Backoff[len(n.options.Backoff)-1]
	for !n.closed {
		next, err := n.head(id)
		held := n.held[id]
		if len(held) > 0 && (err != nil || next == nil || next.id > held[0].after) {
			next, err = held[0], nil
		}
		if err != nil {
			log.Error("Kanal "+id+": Warteschlange nicht gelesen", err)
			n.wait(signal, retryAfterError)
			continue
		}
		if next == nil {
			return
		}
		// A clock set back must not hold a message for longer than the longest pause.
		if wait := time.Duration(next.nextAt-n.now()) * time.Millisecond; wait > 0 && wait <= longest {
			n.wait(signal, wait)
			continue
		}
		pause, done := n.attempt(id, next)
		if done {
			return
		}
		if pause > 0 {
			n.wait(signal, pause)
		}
	}
}

// wait releases the lock for at most d, or until the worker is woken or the notifier stops.
func (n *Notifier) wait(signal chan struct{}, d time.Duration) {
	n.loop.Await(func() {
		timer := time.NewTimer(d)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-signal:
		case <-n.stop:
		}
	})
}

// attempt delivers one message and decides what happens to it. pause is a wait before the next one
// when the database could not record the outcome, so that it is not sent again at once. done ends
// the worker.
func (n *Notifier) attempt(channelID string, next *queued) (pause time.Duration, done bool) {
	channel, err := n.channels.GetStored(channelID)
	if err != nil {
		log.Error("Kanal "+channelID+": nicht gelesen", err)
		return retryAfterError, false
	}
	if channel == nil || !channel.Enabled {
		// Switched off or deleted meanwhile: its messages are no longer wanted.
		delete(n.held, channelID)
		return n.forget("DELETE FROM outbox WHERE channel_id = ?", channelID), true
	}
	var alert Alert
	if err := json.Unmarshal([]byte(next.alert), &alert); err != nil {
		log.Error("Kanal "+channelID+": gespeicherte Nachricht unlesbar", err)
		return n.remove(channelID, next), false
	}
	err = n.send(*channel, alert.Render(n.late(next, alert)))
	now := n.now()
	var delivery *DeliveryError
	switch {
	case err == nil:
		n.recordSuccess(*channel)
	case errors.As(err, &delivery) && delivery.Permanent:
		n.recordError(*channel, failureText(*channel, err))
	case time.Duration(now-next.occurredAt)*time.Millisecond >= maxAge:
		n.recordError(*channel, failureText(*channel, err)+". Nach 24 Stunden aufgegeben.")
	default:
		wait := n.options.Backoff[min(next.attempts, len(n.options.Backoff)-1)]
		n.recordError(*channel, failureText(*channel, err)+". Neuer Versuch "+format.Moment(now+wait.Milliseconds())+".")
		if next.id == 0 {
			next.attempts, next.nextAt = next.attempts+1, now+wait.Milliseconds()
			return 0, false
		}
		if err := n.db.Run("UPDATE outbox SET attempts = attempts + 1, next_at = ? WHERE id = ?", now+wait.Milliseconds(), next.id); err != nil {
			log.Error("Kanal "+channelID+": Warteschlange nicht geändert", err)
			return max(wait, retryAfterError), false
		}
		return 0, false
	}
	return n.remove(channelID, next), false
}

// remove ends a message that was delivered or given up.
func (n *Notifier) remove(channelID string, next *queued) time.Duration {
	if next.id == 0 {
		n.held[channelID] = n.held[channelID][1:]
		if len(n.held[channelID]) == 0 {
			delete(n.held, channelID)
		}
		return 0
	}
	return n.forget("DELETE FROM outbox WHERE id = ?", next.id)
}

// late is nil for a message that goes out in time. A late outage message says whether the outage is
// over by now, so that it does not read as if the monitor were still down.
func (n *Notifier) late(next *queued, alert Alert) *Late {
	if next.attempts == 0 && time.Duration(n.now()-next.occurredAt)*time.Millisecond < lateAfter {
		return nil
	}
	late := &Late{At: next.occurredAt}
	if alert.Kind == state.AlertDown {
		resolved, err := store.One(n.db, store.Value[bool], `SELECT resolved_at IS NOT NULL FROM incidents
			WHERE monitor_id = ? AND started_at <= ? ORDER BY started_at DESC LIMIT 1`, next.monitorID, next.occurredAt)
		if err != nil {
			log.Error("Monitor "+next.monitorID+": Vorfall nicht gelesen", err)
		}
		late.Over = resolved != nil && *resolved
	}
	return late
}

// forget removes messages. If that fails, the worker waits before it looks at the queue again.
func (n *Notifier) forget(query string, args ...any) time.Duration {
	if err := n.db.Run(query, args...); err != nil {
		log.Error("Warteschlange der Benachrichtigungen nicht geändert", err)
		return retryAfterError
	}
	return 0
}

func (n *Notifier) send(channel channels.Stored, message Message) (err error) {
	if n.options.Offline != "" {
		return &DeliveryError{n.options.Offline, true}
	}
	n.loop.Await(func() {
		if crash := loop.Protect(func() { err = n.options.Deps.send(channel.Config, message) }); crash != nil {
			err = crash
		}
	})
	return err
}

// SendTest makes one attempt for the "Testen" button, so the result is immediate. It returns the
// scrubbed error text, or "" when the message was delivered.
func (n *Notifier) SendTest(channel channels.Stored, message Message) string {
	if err := n.send(channel, message); err != nil {
		return n.recordError(channel, failureText(channel, err))
	}
	n.recordSuccess(channel)
	return ""
}

// TelegramChats is for the "Chat-ID ermitteln" button. Its error is a *DeliveryError with a text for
// the user.
func (n *Notifier) TelegramChats(botToken string) (chats []model.TelegramChat, err error) {
	if n.options.Offline != "" {
		return nil, &DeliveryError{n.options.Offline, true}
	}
	n.loop.Await(func() { chats, err = n.options.Deps.findTelegramChats(botToken) })
	return chats, err
}

// failureText is the text for lastError. An unexpected error is for the log; the UI gets a plain
// sentence.
func failureText(channel channels.Stored, err error) string {
	var delivery *DeliveryError
	if errors.As(err, &delivery) {
		return delivery.Message
	}
	log.Warn("Kanal " + channel.ID + ": unerwarteter Fehler: " + scrub(err.Error(), secretsOf(channel.Config)))
	return "Versand fehlgeschlagen, Details stehen im Server-Log"
}

func (n *Notifier) recordSuccess(channel channels.Stored) {
	if err := n.channels.RecordSuccess(channel.ID, n.now()); err != nil {
		log.Error("Kanal "+channel.ID+": Status nicht gespeichert", err)
	}
}

func (n *Notifier) recordError(channel channels.Stored, raw string) string {
	scrubbed := scrub(raw, secretsOf(channel.Config))
	log.Warn("Kanal " + channel.ID + ": " + scrubbed)
	if err := n.channels.RecordError(channel.ID, n.now(), scrubbed); err != nil {
		log.Error("Kanal "+channel.ID+": Status nicht gespeichert", err)
	}
	return scrubbed
}

// Drain stops the deliveries and waits for the attempts that are under way, at most timeout. What is
// not delivered stays stored for the next start.
func (n *Notifier) Drain(timeout time.Duration) {
	if n.closed {
		return
	}
	n.closed = true
	close(n.stop)
	for id, held := range n.held {
		log.Warn(fmt.Sprintf("Kanal %s: %d nicht gespeicherte Benachrichtigungen gehen beim Beenden verloren", id, len(held)))
	}
	if len(n.workers) == 0 {
		return
	}
	idle := make(chan struct{})
	n.idle = idle
	n.loop.Await(func() {
		select {
		case <-idle:
		case <-time.After(timeout):
		}
	})
}
