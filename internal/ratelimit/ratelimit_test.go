package ratelimit

import (
	"errors"
	"fmt"
	"reflect"
	"testing"
	"testing/synctest"
	"time"

	"pk95uptime/internal/loop"
)

type clock struct{ at int64 }

func (c *clock) now() int64 { return c.at }

func TestLimiter(t *testing.T) {
	c := &clock{at: 1_000_000}
	l := New(2, time.Minute, 2, c.now)
	if !l.Consume("a").Allowed || !l.Consume("a").Allowed {
		t.Fatal("refused inside the limit")
	}
	if d := l.Consume("a"); d.Allowed || d.RetryAfterMs != 60_000 {
		t.Errorf("got %+v", d)
	}
	if !l.Consume("b").Allowed {
		t.Error("keys share a limit")
	}
	c.at += 60_000
	if !l.Consume("a").Allowed {
		t.Error("the window never ends")
	}
	for i := range 1000 {
		l.Hit(fmt.Sprint(i))
	}
	if l.Size() > 2 {
		t.Errorf("remembers %d keys", l.Size())
	}
}

func TestRefundLeavesNoTrace(t *testing.T) {
	c := &clock{at: 1_000_000}
	l := New(5, time.Minute, 2, c.now)
	l.Hit("echter-fehlversuch")
	for i := range 100 {
		key := fmt.Sprint("abgewiesen-", i)
		l.Hit(key)
		l.Refund(key)
	}
	if l.Size() != 1 {
		t.Errorf("%d keys left", l.Size())
	}
	for range 4 {
		l.Hit("echter-fehlversuch")
	}
	if l.Peek("echter-fehlversuch").Allowed {
		t.Error("the flood pushed the real failures out")
	}
}

func TestAttemptGuard(t *testing.T) {
	c := &clock{at: 1_000_000}
	g := NewAttemptGuard(5, c.now)
	for i := range 1000 {
		ip := fmt.Sprint("ip-", i)
		for range 5 {
			if d, _ := g.Reserve("login", ip); !d.Allowed {
				t.Fatal("refused inside the budget")
			}
		}
		if d, _ := g.Reserve("login", ip); d.Allowed {
			t.Fatal("no limit")
		}
	}
	if d, _ := g.Reserve("login", "neu"); !d.Allowed {
		t.Error("others used up the budget of a new address")
	}
	if d, _ := g.Reserve("setup", "ip-1"); !d.Allowed {
		t.Error("scopes share a budget")
	}
	c.at += 15 * 60_000
	if d, _ := g.Reserve("login", "ip-1"); !d.Allowed {
		t.Error("the block never ends")
	}
}

// harness runs tasks that last until finish is called.
type harness struct {
	loop    *loop.Loop
	gate    *Gate
	started []string
	results map[string]error
	finish  chan struct{}
}

func newHarness(concurrency, maxQueued int) *harness {
	l := loop.New()
	return &harness{loop: l, gate: NewGate(l, concurrency, maxQueued, time.Second), results: map[string]error{}, finish: make(chan struct{})}
}

func (h *harness) start(group, name string) {
	go h.loop.Do(func() {
		h.results[name] = h.gate.Run(group, func() {
			h.loop.Do(func() { h.started = append(h.started, name) })
			<-h.finish
		})
	})
	synctest.Wait()
}

func (h *harness) done() {
	h.finish <- struct{}{}
	synctest.Wait()
}

func (h *harness) refused(t *testing.T, name string, want bool) {
	t.Helper()
	h.loop.Do(func() {
		var busy *BusyError
		if got := errors.As(h.results[name], &busy); got != want {
			t.Errorf("%s: refused %v", name, got)
		}
	})
}

func (h *harness) expect(t *testing.T, queued, running int, started ...string) {
	t.Helper()
	h.loop.Do(func() {
		if h.gate.Queued() != queued || h.gate.Running() != running || !reflect.DeepEqual(h.started, started) {
			t.Errorf("%d queued, %d running, started %v", h.gate.Queued(), h.gate.Running(), h.started)
		}
	})
}

func TestGate(t *testing.T) {
	t.Run("keeps its bound and the order", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			h := newHarness(2, 4)
			for i := range 50 {
				h.start("", fmt.Sprint(i))
			}
			h.expect(t, 4, 2, "0", "1")
			h.refused(t, "6", true)
			for range 6 {
				h.done()
			}
			h.expect(t, 0, 0, "0", "1", "2", "3", "4", "5")
			h.refused(t, "5", false)
		})
	})

	t.Run("makes room for a network not served yet", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			h := newHarness(1, 2)
			h.start("a", "a0")
			h.done()
			h.start("b", "b0")
			h.done()
			h.start("", "held")
			h.start("a", "a1")
			h.start("b", "b1")
			h.start("b", "b2") // the same standing: no place, and nobody loses theirs
			h.refused(t, "b2", true)
			h.start("c", "c0")
			h.refused(t, "b1", true)
			h.start("d", "d0")
			h.refused(t, "a1", true)
			h.start("e", "e0") // everyone left is new
			h.refused(t, "e0", true)
			h.done()
			h.done()
			h.done()
			h.expect(t, 0, 0, "a0", "b0", "held", "c0", "d0")
		})
	})

	t.Run("never displaces work without a network", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			h := newHarness(1, 1)
			h.start("", "held")
			h.start("", "change")
			h.start("neu", "login")
			h.refused(t, "login", true)
			h.done()
			h.done()
			h.refused(t, "change", false)
		})
	})

	t.Run("remembers a bounded number of networks", func(t *testing.T) {
		l := loop.New()
		g := NewGate(l, 1, 0, time.Second)
		l.Do(func() {
			for i := range 5000 {
				if err := g.Run(fmt.Sprint("netz-", i), func() {}); err != nil {
					t.Fatal(err)
				}
			}
			if g.RememberedGroups() > 4096 {
				t.Errorf("remembers %d", g.RememberedGroups())
			}
		})
	})
}
