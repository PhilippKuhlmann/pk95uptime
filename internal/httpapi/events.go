package httpapi

import (
	"net/http"
	"time"

	"pk95uptime/internal/events"
	"pk95uptime/internal/js"
	"pk95uptime/internal/log"
)

const (
	maxQueuedEvents = 1000
	// farewell is how long the last bytes of an ended stream may take.
	farewell = time.Second
)

// events is the live stream (SSE) of the interface.
func (c *request) events() error {
	c.status = 200
	c.header.Set("Content-Type", "text/event-stream")
	if c.r.Method == "HEAD" {
		return nil
	}
	c.header.Set("Cache-Control", "no-cache")
	c.header.Set("Connection", "keep-alive")

	s, session := c.server, c.session
	queue := []events.Event{events.Ping()}
	closed := false
	// wake holds at most one signal: there is something to write, or the stream has ended.
	wake := make(chan struct{}, 1)
	signal := func() {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
	connection := http.NewResponseController(c.w)
	end := func() {
		closed = true
		// Frees a write that is stuck on a client that stopped reading.
		_ = connection.SetWriteDeadline(time.Now().Add(farewell))
		signal()
	}
	push := func(event events.Event) {
		if len(queue) >= maxQueuedEvents {
			// The client stopped reading. It reconnects and reloads when it comes back.
			end()
			return
		}
		queue = append(queue, event)
		signal()
	}
	// Core's service token is no stored session: it stays valid as long as the instance runs.
	ping := func() {
		if session != coreSession {
			active, err := s.Auth.SessionActive(session.TokenHash)
			if err != nil {
				log.Error("Sitzung nicht geprüft", err)
			}
			if !active {
				end()
				return
			}
		}
		push(events.Ping())
	}
	unsubscribe := s.Bus.Subscribe(push, end)
	// Logging out or changing the password ends streams already open, at once.
	stopWatching := s.Auth.OnSessionEnded(session.TokenHash, end)

	c.stream = func() {
		defer s.Loop.Do(func() {
			stopWatching()
			unsubscribe()
		})
		keepalive := time.NewTicker(s.SSEKeepalive)
		defer keepalive.Stop()
		c.w.WriteHeader(200)
		for {
			var batch []events.Event
			over := false
			s.Loop.Do(func() { batch, queue, over = queue, nil, closed })
			if over {
				return
			}
			for _, event := range batch {
				data, err := js.JSON(event.Data)
				if err != nil {
					log.Error("Ereignis nicht gesendet", err)
					continue
				}
				if _, err := c.w.Write([]byte("event: " + event.Name + "\ndata: " + string(data) + "\n\n")); err != nil {
					return
				}
			}
			if connection.Flush() != nil {
				return
			}
			select {
			case <-wake:
			case <-keepalive.C:
				s.Loop.Do(ping)
			case <-c.r.Context().Done():
				return
			}
		}
	}
	return nil
}
