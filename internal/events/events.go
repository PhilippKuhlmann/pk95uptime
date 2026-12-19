// Package events is the in-process fan-out to the open live connections.
package events

import "pk95uptime/internal/model"

type Event struct {
	Name string
	Data any
}

func Monitor(data model.MonitorSummary) Event { return Event{"monitor", data} }
func Deleted(id string) Event                 { return Event{"deleted", model.DeletedEvent{ID: id}} }
func Ping() Event                             { return Event{"ping", struct{}{}} }

type subscriber struct {
	onEvent func(Event)
	onClose func()
}

// Bus belongs to the holder of the loop lock. Neither callback may block.
type Bus struct {
	next        int
	subscribers map[int]subscriber
}

func NewBus() *Bus { return &Bus{subscribers: map[int]subscriber{}} }

func (b *Bus) Size() int { return len(b.subscribers) }

func (b *Bus) Subscribe(onEvent func(Event), onClose func()) (unsubscribe func()) {
	b.next++
	id := b.next
	b.subscribers[id] = subscriber{onEvent, onClose}
	return func() { delete(b.subscribers, id) }
}

func (b *Bus) Publish(event Event) {
	for _, s := range b.subscribers {
		s.onEvent(event)
	}
}

// CloseAll ends all streams, so that the HTTP server can shut down.
func (b *Bus) CloseAll() {
	for id, s := range b.subscribers {
		delete(b.subscribers, id)
		s.onClose()
	}
}
