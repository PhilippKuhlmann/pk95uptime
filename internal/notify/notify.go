package notify

import (
	"errors"
	"time"

	"pk95uptime/internal/channels"
	"pk95uptime/internal/log"
	"pk95uptime/internal/loop"
	"pk95uptime/internal/model"
)

const maxQueuedPerChannel = 200

var defaultBackoff = []time.Duration{2 * time.Second, 8 * time.Second}

type Options struct {
	Deps Deps
	// Backoff holds the waits between attempts. Its length + 1 is the number of attempts.
	Backoff []time.Duration
	// Offline is for the demo: nothing is sent, every channel records this text instead.
	Offline string
}

type job struct {
	channel channels.Stored
	message Message
}

// Notifier belongs to the holder of the loop lock.
type Notifier struct {
	loop     *loop.Loop
	channels *channels.Store
	now      func() int64
	options  Options
	// queues has one line per channel, so that "down" and "up" never arrive in the wrong order. The
	// first job of a queue is the one being delivered.
	queues map[string][]job
	idle   chan struct{}
	closed bool
}

func New(l *loop.Loop, store *channels.Store, now func() int64, options Options) *Notifier {
	if options.Deps.HTTP == nil {
		options.Deps.HTTP = NewTransport()
	}
	if options.Deps.SendMail == nil {
		options.Deps.SendMail = SendMail
	}
	if options.Backoff == nil {
		options.Backoff = defaultBackoff
	}
	return &Notifier{loop: l, channels: store, now: now, options: options, queues: map[string][]job{}}
}

// Dispatch returns immediately, so a slow channel never holds up a check.
func (n *Notifier) Dispatch(list []channels.Stored, message Message) {
	for _, channel := range list {
		queue := n.queues[channel.ID]
		if len(queue) >= maxQueuedPerChannel {
			n.recordError(channel, "Warteschlange voll, Nachricht verworfen")
			continue
		}
		n.queues[channel.ID] = append(queue, job{channel, message})
		if len(queue) == 0 {
			go n.work(channel.ID)
		}
	}
}

func (n *Notifier) work(id string) {
	n.loop.Lock()
	defer n.loop.Unlock()
	for len(n.queues[id]) > 0 {
		next := n.queues[id][0]
		n.deliver(next.channel, next.message)
		n.queues[id] = n.queues[id][1:]
	}
	delete(n.queues, id)
	if len(n.queues) == 0 && n.idle != nil {
		close(n.idle)
		n.idle = nil
	}
}

func (n *Notifier) deliver(channel channels.Stored, message Message) {
	for attempt := 0; ; attempt++ {
		err := n.send(channel, message)
		if err == nil {
			n.recordSuccess(channel)
			return
		}
		var delivery *DeliveryError
		permanent := errors.As(err, &delivery) && delivery.Permanent
		if permanent || attempt >= len(n.options.Backoff) || n.closed {
			n.recordError(channel, failureText(channel, err))
			return
		}
		n.loop.Await(func() { time.Sleep(n.options.Backoff[attempt]) })
	}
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

// Drain waits for queued deliveries, at most timeout, and stops further retries.
func (n *Notifier) Drain(timeout time.Duration) {
	n.closed = true
	if len(n.queues) == 0 {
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
