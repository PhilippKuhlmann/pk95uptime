// Package ratelimit bounds how often credentials can be tried and how much work that may cause.
// Everything here belongs to the holder of the loop lock.
package ratelimit

import (
	"container/list"
	"fmt"
	"slices"
	"time"

	"pk95uptime/internal/loop"
)

type Decision struct {
	Allowed      bool
	RetryAfterMs int64
}

type bucket struct {
	key     string
	count   int
	resetAt int64
}

// Limiter is a fixed-window counter per key.
type Limiter struct {
	limit    int
	windowMs int64
	maxKeys  int
	now      func() int64
	// order holds the buckets, oldest first, for eviction.
	order   *list.List
	buckets map[string]*list.Element
}

// New limits each key to limit hits per window. maxKeys is the upper bound on tracked keys, so that
// a flood of keys cannot exhaust memory.
func New(limit int, window time.Duration, maxKeys int, now func() int64) *Limiter {
	return &Limiter{limit: limit, windowMs: window.Milliseconds(), maxKeys: maxKeys, now: now, order: list.New(), buckets: map[string]*list.Element{}}
}

func (l *Limiter) Size() int { return len(l.buckets) }

func (l *Limiter) remove(e *list.Element) {
	delete(l.buckets, e.Value.(*bucket).key)
	l.order.Remove(e)
}

func (l *Limiter) live(key string) *bucket {
	e := l.buckets[key]
	if e == nil {
		return nil
	}
	b := e.Value.(*bucket)
	if b.resetAt <= l.now() {
		l.remove(e)
		return nil
	}
	return b
}

// Peek tells whether another hit would be allowed, without counting one.
func (l *Limiter) Peek(key string) Decision {
	if b := l.live(key); b != nil && b.count >= l.limit {
		return Decision{RetryAfterMs: b.resetAt - l.now()}
	}
	return Decision{Allowed: true}
}

func (l *Limiter) Hit(key string) {
	if b := l.live(key); b != nil {
		b.count++
		return
	}
	l.makeRoom()
	l.buckets[key] = l.order.PushBack(&bucket{key: key, count: 1, resetAt: l.now() + l.windowMs})
}

// Consume checks and counts in one step.
func (l *Limiter) Consume(key string) Decision {
	d := l.Peek(key)
	if d.Allowed {
		l.Hit(key)
	}
	return d
}

// Refund takes back a hit, e.g. when the login it was reserved for turned out correct.
func (l *Limiter) Refund(key string) {
	b := l.live(key)
	if b == nil {
		return
	}
	b.count--
	// An empty bucket says nothing, so it must not push out one that does when the map is full: a
	// flood of refused requests could otherwise erase the record of real failures.
	if b.count <= 0 {
		l.remove(l.buckets[key])
	}
}

func (l *Limiter) makeRoom() {
	if len(l.buckets) < l.maxKeys {
		return
	}
	now := l.now()
	for e := l.order.Front(); e != nil; {
		next := e.Next()
		if e.Value.(*bucket).resetAt <= now {
			l.remove(e)
		}
		e = next
	}
	for len(l.buckets) >= l.maxKeys {
		l.remove(l.order.Front())
	}
}

const attemptWindow = 15 * time.Minute

// AttemptGuard counts failed credential attempts per IP. An attempt is reserved before the expensive
// check and refunded on success. Counting only after the check would let a burst of parallel requests
// pass the limit while their hashes are still being computed.
//
// There is deliberately no counter shared between IPs: anyone with enough addresses could fill it and
// lock the admin out, correct password included. Gate protects the CPU instead.
type AttemptGuard struct{ perIP *Limiter }

func NewAttemptGuard(perIP int, now func() int64) *AttemptGuard {
	// Only a judged failure leaves a bucket, and the gate allows about ten of those per second. The
	// bound is well above what fits into one window, so nothing gets evicted.
	return &AttemptGuard{New(perIP, attemptWindow, 50_000, now)}
}

// Reserve counts an attempt. refund takes it back.
func (g *AttemptGuard) Reserve(scope, ip string) (decision Decision, refund func()) {
	key := scope + ":" + ip
	decision = g.perIP.Consume(key)
	if !decision.Allowed {
		return decision, func() {}
	}
	return decision, func() { g.perIP.Refund(key) }
}

// BusyError means the gate's queue is full. The work was not done, so the request can be repeated.
type BusyError struct{ RetryAfterMs int64 }

func (e *BusyError) Error() string {
	return fmt.Sprintf("credential check queue is full, retry after %d ms", e.RetryAfterMs)
}

// maxRememberedGroups bounds the networks remembered for fairness. Forgetting one only makes it count
// as new again.
const maxRememberedGroups = 4096

type waiter struct {
	group string
	// turn receives true for a slot, false when the place was taken.
	turn chan bool
}

// Gate is a FIFO semaphore with a bounded queue, for work that is expensive on purpose. A request
// beyond the bound is refused at once, so memory cannot grow with the number of callers and no slot is
// ever held for longer than one task.
//
// A plain bounded queue is not enough for logins: a flood refills every free place within a
// millisecond, so the admin would only get through by luck. Hence the group, the network a caller
// belongs to. When the queue is full, a caller from a network that was served longer ago takes the
// place of a waiter from the network served most recently. An attack keeps being served, so it keeps
// losing its places to anyone who has not been, however many addresses or networks it uses, unless it
// brings networks never seen before as fast as the gate can work.
type Gate struct {
	loop         *loop.Loop
	concurrency  int
	maxQueued    int
	retryAfterMs int64
	waiting      []*waiter
	// served holds when each group was last served; order has the oldest first.
	served map[string]*list.Element
	order  *list.List
	tick   int64
	active int
}

type servedGroup struct {
	name string
	tick int64
}

func NewGate(l *loop.Loop, concurrency, maxQueued int, retryAfter time.Duration) *Gate {
	return &Gate{loop: l, concurrency: concurrency, maxQueued: maxQueued, retryAfterMs: retryAfter.Milliseconds(), served: map[string]*list.Element{}, order: list.New()}
}

func (g *Gate) Queued() int           { return len(g.waiting) }
func (g *Gate) Running() int          { return g.active }
func (g *Gate) RememberedGroups() int { return len(g.served) }

// Run runs task without the loop lock. It returns a *BusyError if there is no place, now or later on,
// because it was taken. An empty group is never displaced.
func (g *Gate) Run(group string, task func()) error {
	if g.active < g.concurrency {
		g.active++
	} else {
		if len(g.waiting) >= g.maxQueued && !g.displaceFor(group) {
			return &BusyError{g.retryAfterMs}
		}
		w := &waiter{group, make(chan bool, 1)}
		g.waiting = append(g.waiting, w)
		granted := false
		// The finishing task hands its slot straight over, so active stays put.
		g.loop.Await(func() { granted = <-w.turn })
		if !granted {
			return &BusyError{g.retryAfterMs}
		}
	}
	g.markServed(group)
	defer func() {
		if len(g.waiting) > 0 {
			next := g.waiting[0]
			g.waiting = g.waiting[1:]
			next.turn <- true
		} else {
			g.active--
		}
	}()
	g.loop.Await(task)
	return nil
}

// servedAt is 0 for a group never served, and for work without a group.
func (g *Gate) servedAt(group string) int64 {
	if e := g.served[group]; group != "" && e != nil {
		return e.Value.(servedGroup).tick
	}
	return 0
}

func (g *Gate) displaceFor(group string) bool {
	victim, latest := -1, g.servedAt(group)
	for i := len(g.waiting) - 1; i >= 0; i-- {
		if at := g.servedAt(g.waiting[i].group); at > latest {
			victim, latest = i, at
		}
	}
	if victim < 0 {
		return false
	}
	g.waiting[victim].turn <- false
	g.waiting = slices.Delete(g.waiting, victim, victim+1)
	return true
}

func (g *Gate) markServed(group string) {
	if group == "" {
		return
	}
	if e := g.served[group]; e != nil {
		g.order.Remove(e)
	}
	g.tick++
	g.served[group] = g.order.PushBack(servedGroup{group, g.tick})
	if len(g.served) > maxRememberedGroups {
		oldest := g.order.Remove(g.order.Front()).(servedGroup)
		delete(g.served, oldest.name)
	}
}
