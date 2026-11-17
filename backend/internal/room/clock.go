package room

import (
	"sort"
	"sync"
	"time"
)

// Clock is the only source of time inside package room. Production code passes
// RealClock; tests pass a *FakeClock so every timer-driven behaviour is
// deterministic (no time.Sleep).
//
// Timer callbacks run on a goroutine owned by the clock, never on the hub
// goroutine: they must only enqueue a command (see hub.schedule).
type Clock interface {
	Now() time.Time
	// AfterFunc runs f once after d. f runs on its own goroutine (RealClock) or
	// synchronously inside FakeClock.Advance.
	AfterFunc(d time.Duration, f func()) Timer
	// NewTicker returns a ticker with period d (d > 0).
	NewTicker(d time.Duration) Ticker
}

// Timer is a stoppable one-shot timer.
type Timer interface {
	// Stop prevents the callback from running; it reports whether it was still pending.
	Stop() bool
}

// Ticker delivers ticks on C until Stopped. A slow receiver misses ticks (cap-1 channel).
type Ticker interface {
	C() <-chan time.Time
	Stop()
}

// RealClock is the wall-clock implementation of Clock.
type RealClock struct{}

// Now returns time.Now().
func (RealClock) Now() time.Time { return time.Now() }

// AfterFunc wraps time.AfterFunc.
func (RealClock) AfterFunc(d time.Duration, f func()) Timer { return time.AfterFunc(d, f) }

// NewTicker wraps time.NewTicker.
func (RealClock) NewTicker(d time.Duration) Ticker { return realTicker{time.NewTicker(d)} }

type realTicker struct{ t *time.Ticker }

func (r realTicker) C() <-chan time.Time { return r.t.C }
func (r realTicker) Stop()               { r.t.Stop() }

// FakeClock is a manually driven Clock. Advance fires every due timer
// synchronously, in deadline order (ties: creation order), with the clock set
// to each timer's deadline while its callback runs. Callbacks may create or
// stop timers; timers they create that fall due within the advance also fire.
type FakeClock struct {
	mu     sync.Mutex
	now    time.Time
	seq    uint64
	timers []*fakeTimer
}

// NewFakeClock returns a FakeClock reading start.
func NewFakeClock(start time.Time) *FakeClock { return &FakeClock{now: start} }

type fakeTimer struct {
	c      *FakeClock
	at     time.Time
	seq    uint64
	f      func()
	period time.Duration  // > 0 for tickers
	ch     chan time.Time // tickers only
}

// Now returns the fake time.
func (c *FakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *FakeClock) add(t *fakeTimer) {
	c.seq++
	t.seq = c.seq
	c.timers = append(c.timers, t)
}

// AfterFunc schedules f at Now()+d.
func (c *FakeClock) AfterFunc(d time.Duration, f func()) Timer {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &fakeTimer{c: c, at: c.now.Add(d), f: f}
	c.add(t)
	return t
}

// NewTicker returns a ticker that ticks every d of fake time.
func (c *FakeClock) NewTicker(d time.Duration) Ticker {
	if d <= 0 {
		panic("room: non-positive ticker period")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &fakeTimer{c: c, at: c.now.Add(d), period: d, ch: make(chan time.Time, 1)}
	c.add(t)
	return fakeTicker{t}
}

type fakeTicker struct{ t *fakeTimer }

func (f fakeTicker) C() <-chan time.Time { return f.t.ch }
func (f fakeTicker) Stop()               { f.t.Stop() }

// Stop implements Timer.
func (t *fakeTimer) Stop() bool {
	t.c.mu.Lock()
	defer t.c.mu.Unlock()
	return t.c.remove(t)
}

func (c *FakeClock) remove(t *fakeTimer) bool {
	for i, x := range c.timers {
		if x == t {
			c.timers = append(c.timers[:i], c.timers[i+1:]...)
			return true
		}
	}
	return false
}

// Pending returns the number of armed timers and tickers.
func (c *FakeClock) Pending() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.timers)
}

// Advance moves the clock forward by d, firing due timers synchronously in deadline order.
func (c *FakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	target := c.now.Add(d)
	c.mu.Unlock()
	for {
		c.mu.Lock()
		sort.SliceStable(c.timers, func(i, j int) bool {
			if !c.timers[i].at.Equal(c.timers[j].at) {
				return c.timers[i].at.Before(c.timers[j].at)
			}
			return c.timers[i].seq < c.timers[j].seq
		})
		if len(c.timers) == 0 || c.timers[0].at.After(target) {
			if target.After(c.now) {
				c.now = target
			}
			c.mu.Unlock()
			return
		}
		t := c.timers[0]
		if t.at.After(c.now) {
			c.now = t.at
		}
		fired := c.now
		if t.period > 0 {
			t.at = t.at.Add(t.period)
		} else {
			c.timers = c.timers[1:]
		}
		c.mu.Unlock()
		if t.period > 0 {
			select {
			case t.ch <- fired:
			default:
			}
		} else {
			t.f()
		}
	}
}

// Set moves the clock to t: forward like Advance, backward without firing anything.
func (c *FakeClock) Set(t time.Time) {
	c.mu.Lock()
	cur := c.now
	if !t.After(cur) {
		c.now = t
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()
	c.Advance(t.Sub(cur))
}
