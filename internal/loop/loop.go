// Package loop serialises the application. All state (the database handle, the scheduler's entries,
// rate limits, caches) belongs to whoever holds the lock, so "read, decide, write" is always atomic
// and no part needs a lock of its own. Anything slow (network, scrypt, checks) runs inside Await,
// which lets others in meanwhile; everything read before has to be checked again afterwards.
package loop

import "sync"

type Loop struct{ mu sync.Mutex }

func New() *Loop { return &Loop{} }

func (l *Loop) Lock()   { l.mu.Lock() }
func (l *Loop) Unlock() { l.mu.Unlock() }

// Do runs fn with the lock held. The caller must not hold it already.
func (l *Loop) Do(fn func()) {
	l.mu.Lock()
	defer l.mu.Unlock()
	fn()
}

// Await releases the lock while fn runs. The caller must hold it.
func (l *Loop) Await(fn func()) {
	l.mu.Unlock()
	defer l.mu.Lock()
	fn()
}
