// Package roomtest provides the deterministic test doubles shared by the tests of
// internal/room, internal/signaling and internal/api: a fake clock, a recording
// PeerConn, a recording EventSink, counting metrics and a manager harness.
//
// It is test support and is imported only from _test.go files. Typical use:
//
//	func TestMain(m *testing.M) { roomtest.VerifyTestMain(m) } // goroutine-leak gate
//
//	h := roomtest.NewHarness(t, room.Config{})
//	hub, _, _ := h.Manager.GetOrCreate(ctx, "r1", true, room.CreateOptions{})
//	roomtest.Sync(t, hub)            // all earlier commands were processed
//	h.Clock.Advance(time.Minute)     // fires hub timers and the reaper tick
//	h.Events.Names()                 // ["room.created", ...]
package roomtest

import (
	"context"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.uber.org/goleak"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Epoch is the start time of every harness clock.
var Epoch = time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)

// FakeClock is room.FakeClock.
type FakeClock = room.FakeClock

// NewClock returns a FakeClock at Epoch.
func NewClock() *FakeClock { return room.NewFakeClock(Epoch) }

// VerifyTestMain runs m and fails the package if goroutines leak (R9). Call it
// from TestMain.
func VerifyTestMain(m *testing.M, opts ...goleak.Option) { goleak.VerifyTestMain(m, opts...) }

// ---- FakeConn ----

// FakeConn is a recording room.PeerConn. By default Send accepts every frame;
// SetSendOK(false) simulates a slow consumer whose queue is full.
type FakeConn struct {
	id room.ConnID
	ip netip.Addr

	mu     sync.Mutex
	frames []room.OutboundFrame
	closed []CloseCall
	ends   []CloseCall
	refuse bool
}

// CloseCall is one recorded Close.
type CloseCall struct {
	Code   protocol.CloseCode
	Reason string
}

// NewFakeConn returns a connection with the given id and a loopback address.
func NewFakeConn(id string) *FakeConn {
	return &FakeConn{id: room.ConnID(id), ip: netip.MustParseAddr("127.0.0.1")}
}

// ID implements room.PeerConn.
func (c *FakeConn) ID() room.ConnID { return c.id }

// RemoteIP implements room.PeerConn.
func (c *FakeConn) RemoteIP() netip.Addr { return c.ip }

// Send implements room.PeerConn; it never blocks.
func (c *FakeConn) Send(f room.OutboundFrame) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.refuse {
		return false
	}
	c.frames = append(c.frames, f)
	return true
}

// Close implements room.PeerConn; it records every call (the real one is idempotent).
func (c *FakeConn) Close(code protocol.CloseCode, reason string) {
	c.mu.Lock()
	c.closed = append(c.closed, CloseCall{code, reason})
	c.mu.Unlock()
}

// EndSession implements room.SessionEnder, as signaling.conn does: it is recorded as an end of the session and, like a
// Close, as a close call (the code on the wire of a real connection is the first one, the fake records every call).
func (c *FakeConn) EndSession(code protocol.CloseCode, reason string) {
	c.mu.Lock()
	c.ends = append(c.ends, CloseCall{code, reason})
	c.closed = append(c.closed, CloseCall{code, reason})
	c.mu.Unlock()
}

// Ends returns a copy of the recorded EndSession calls.
func (c *FakeConn) Ends() []CloseCall {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]CloseCall(nil), c.ends...)
}

// SetSendOK makes Send accept (true) or refuse (false) frames from now on.
func (c *FakeConn) SetSendOK(ok bool) {
	c.mu.Lock()
	c.refuse = !ok
	c.mu.Unlock()
}

// Frames returns a copy of the frames accepted so far.
func (c *FakeConn) Frames() []room.OutboundFrame {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]room.OutboundFrame(nil), c.frames...)
}

// Closes returns a copy of the recorded Close calls.
func (c *FakeConn) Closes() []CloseCall {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]CloseCall(nil), c.closed...)
}

// ---- Recorder (EventSink) ----

// Recorder is an EventSink that records every event. If Block is set, Publish
// blocks until it is closed (to prove a stuck sink cannot stall a hub).
type Recorder struct {
	Block chan struct{}

	mu     sync.Mutex
	events []room.Event
}

// Publish implements room.EventSink.
func (r *Recorder) Publish(e room.Event) {
	if r.Block != nil {
		<-r.Block
	}
	r.mu.Lock()
	r.events = append(r.events, e)
	r.mu.Unlock()
}

// Events returns a copy of the recorded events.
func (r *Recorder) Events() []room.Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]room.Event(nil), r.events...)
}

// Names returns the EventName of every recorded event, in order.
func (r *Recorder) Names() []string {
	evs := r.Events()
	out := make([]string, len(evs))
	for i, e := range evs {
		out[i] = e.EventName()
	}
	return out
}

// Wait blocks until n events were recorded or the test deadline-style timeout (5 s) passes.
func (r *Recorder) Wait(t testing.TB, n int) []room.Event {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		if evs := r.Events(); len(evs) >= n {
			return evs
		}
		if time.Now().After(deadline) {
			t.Fatalf("recorder: %d events after 5s, want %d: %v", len(r.Events()), n, r.Names())
		}
		time.Sleep(time.Millisecond)
	}
}

// ---- Metrics ----

// Metrics counts every room.Metrics call.
type Metrics struct{ Panics, Rebuilds, EventsDropped, SendsDropped atomic.Int64 }

// HubPanic implements room.Metrics.
func (m *Metrics) HubPanic() { m.Panics.Add(1) }

// HubRebuilt implements room.Metrics.
func (m *Metrics) HubRebuilt() { m.Rebuilds.Add(1) }

// EventDropped implements room.Metrics.
func (m *Metrics) EventDropped() { m.EventsDropped.Add(1) }

// SendDropped implements room.Metrics.
func (m *Metrics) SendDropped() { m.SendsDropped.Add(1) }

// ---- Harness ----

// Harness is a manager wired to a fake clock, a recorder and counting metrics.
type Harness struct {
	Manager room.RoomManager
	Clock   *FakeClock
	Events  *Recorder
	Metrics *Metrics
}

// NewHarness builds a manager and registers a Shutdown on test cleanup.
func NewHarness(t testing.TB, cfg room.Config) *Harness { return NewHarnessDeps(t, cfg, nil) }

// NewHarnessDeps is NewHarness with a hook that completes the injected ports (Turn, Tokens,
// AIPolicy, NewID, ...) before the manager starts; the clock, sink and metrics are set already.
func NewHarnessDeps(t testing.TB, cfg room.Config, mod func(*room.Deps)) *Harness {
	t.Helper()
	h := &Harness{Clock: NewClock(), Events: &Recorder{}, Metrics: &Metrics{}}
	deps := room.Deps{Clock: h.Clock, Sink: h.Events, Metrics: h.Metrics}
	if mod != nil {
		mod(&deps)
	}
	h.Manager = room.NewManager(context.Background(), deps, cfg)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		res := make(chan error, 1)
		go func() { res <- h.Manager.Shutdown(ctx, "test cleanup") }()
		for { // rooms with members wait one fake flush interval before closing
			select {
			case err := <-res:
				if err != nil {
					t.Errorf("shutdown: %v", err)
				}
				return
			default:
				h.Clock.Advance(time.Second)
				time.Sleep(time.Millisecond)
			}
		}
	})
	return h
}

// Sync returns once every command submitted to hub before it was processed.
func Sync(t testing.TB, hub room.RoomHub) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	reply := room.NewReply[struct{}]()
	if err := hub.Submit(ctx, room.Sync{Reply: reply}); err != nil {
		t.Fatalf("sync submit: %v", err)
	}
	if _, err := room.Await(ctx, hub, reply); err != nil {
		t.Fatalf("sync await: %v", err)
	}
}
