package room_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// P2-T26: RoomManager.Shutdown ([01] 3.9). Names start with TestShutdown.

// tellConn is a fake connection that signals the first session.shutdown it is sent, so that a test can wait for the hub's
// announcement without polling.
type tellConn struct {
	*roomtest.FakeConn
	told chan int64 // reconnectAfterMs of the announcement
	once sync.Once
}

func newTellConn(id string) *tellConn {
	return &tellConn{FakeConn: roomtest.NewFakeConn(id), told: make(chan int64, 1)}
}

func (c *tellConn) Send(f room.OutboundFrame) bool {
	var env protocol.Envelope
	if json.Unmarshal(f.Bytes, &env) == nil && env.Type == "session.shutdown" {
		var sd protocol.SessionShutdown
		_ = json.Unmarshal(env.Payload, &sd)
		c.once.Do(func() { c.told <- sd.ReconnectAfterMs })
	}
	return c.FakeConn.Send(f)
}

func (c *tellConn) wait(t *testing.T) int64 {
	t.Helper()
	select {
	case ms := <-c.told:
		return ms
	case <-time.After(10 * time.Second):
		t.Fatalf("%s was not told of the shutdown", c.ID())
		return 0
	}
}

func addTellPeer(t *testing.T, hub room.RoomHub, id, session string) *tellConn {
	t.Helper()
	c := newTellConn("conn-" + id)
	run(t, hub, func(a room.HubAccess) { a.AddPeer(room.PeerID(id), room.SessionID(session), c) })
	return c
}

// Shutdown reaches every hub of the map, a breakout sub-room included: each peer is told, nobody is closed before the flush
// interval, then everybody gets 4010 and one PeerLeft{server_shutdown}; afterwards no room can be created, a sub-room neither.
func TestShutdownReachesEveryRoomAndSubRoom(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	main1, main2 := newHub(t, h, "r1"), newHub(t, h, "r2")
	child, _, err := h.Manager.GetOrCreate(bg(), "r1~b1-000000000001", true, room.CreateOptions{Parent: &room.BreakoutLink{ParentID: "r1"}})
	if err != nil {
		t.Fatal(err)
	}
	conns := map[room.RoomHub]*tellConn{
		main1: addTellPeer(t, main1, "p1", "s1"), main2: addTellPeer(t, main2, "p2", "s2"), child: addTellPeer(t, child, "p3", "s3"),
	}
	res := make(chan error, 1)
	go func() { res <- h.Manager.Shutdown(bg(), "bye") }()
	for _, c := range conns {
		c.wait(t)
	}
	for hub, c := range conns {
		roomtest.Sync(t, hub) // the shutdown was processed and the flush timer is armed
		if len(c.Closes()) != 0 {
			t.Fatalf("%s closed before the flush interval: %v", c.ID(), c.Closes())
		}
	}
	h.Clock.Advance(time.Second)
	if err := <-res; err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	for hub, c := range conns {
		waitDone(t, hub)
		if !hasClose(c.FakeConn, protocol.CloseServerShutdown) {
			t.Errorf("%s: closes %v, want 4010", c.ID(), c.Closes())
		}
	}
	if n := count(h.Events.Names(), "peer.left"); n != 3 {
		t.Fatalf("PeerLeft events = %d (%v)", n, h.Events.Names())
	}
	for _, e := range h.Events.Events() {
		if pl, ok := e.(room.PeerLeft); ok && pl.Reason != room.LeaveServerShutdown {
			t.Errorf("PeerLeft reason %q", pl.Reason)
		}
	}
	for _, opts := range []room.CreateOptions{{}, {Parent: &room.BreakoutLink{ParentID: "r1"}}} {
		if _, _, err := h.Manager.GetOrCreate(bg(), "late", true, opts); !isErr(err, room.ErrServerDraining) {
			t.Fatalf("GetOrCreate while draining (%+v) = %v", opts, err)
		}
	}
}

// reconnectAfterMs is drawn per connection in [1000, 5000]: forty peers do not all get the same delay.
func TestShutdownReconnectAfterIsPerConnection(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	hub := newHub(t, h, "r1")
	var conns []*tellConn
	for i := range 40 {
		conns = append(conns, addTellPeer(t, hub, fmt.Sprintf("p%d", i), fmt.Sprintf("s%d", i)))
	}
	res := make(chan error, 1)
	go func() { res <- h.Manager.Shutdown(bg(), "bye") }()
	seen := map[int64]bool{}
	for _, c := range conns {
		ms := c.wait(t)
		if ms < protocol.ReconnectAfterMinMs || ms > protocol.ReconnectAfterMaxMs {
			t.Fatalf("reconnectAfterMs = %d", ms)
		}
		seen[ms] = true
	}
	if len(seen) < 2 {
		t.Fatal("every connection got the same delay: it must be drawn per connection")
	}
	roomtest.Sync(t, hub)
	h.Clock.Advance(time.Second)
	if err := <-res; err != nil {
		t.Fatal(err)
	}
}

type lockedBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// A hub that does not finish within the budget is abandoned, reported in the error and logged with its room.
func TestShutdownLogsTheAbandonedHub(t *testing.T) {
	logs := &lockedBuf{}
	m := room.NewManager(bg(), room.Deps{Clock: roomtest.NewClock(), Logger: slog.New(slog.NewTextHandler(logs, nil))}, room.Config{HubQueue: 16})
	hub, _, _ := m.GetOrCreate(bg(), "stuck-room", true, room.CreateOptions{})
	release, started := make(chan struct{}), make(chan struct{})
	block, _ := room.ExecCmd(func(room.HubAccess) { close(started); <-release })
	_ = hub.Submit(bg(), block)
	<-started
	ctx, cancel := context.WithTimeout(bg(), 50*time.Millisecond)
	defer cancel()
	if err := m.Shutdown(ctx, "x"); err == nil {
		t.Fatal("Shutdown must report the abandoned hub")
	}
	close(release)
	waitDone(t, hub)
	if got := logs.String(); !strings.Contains(got, "hub abandoned") || !strings.Contains(got, "room_id=stuck-room") {
		t.Fatalf("the abandoned hub is not logged:\n%s", got)
	}
}

// advConn records whether the fake clock had been advanced when the connection was closed or its session ended.
type advConn struct {
	*tellConn
	advanced *atomic.Bool
	early    atomic.Bool
}

func (c *advConn) Close(code protocol.CloseCode, reason string) {
	if !c.advanced.Load() {
		c.early.Store(true)
	}
	c.tellConn.Close(code, reason)
}

func (c *advConn) EndSession(code protocol.CloseCode, reason string) {
	if !c.advanced.Load() {
		c.early.Store(true)
	}
	c.tellConn.EndSession(code, reason)
}

// A rebuild decided before the shutdown leaves a successor in the map after the first pass: Shutdown must tell it and wait for
// its flush interval instead of cutting it with the manager context. The hub panics (PanicLimit 1) and its closer blocks, so the
// old hub is still in the map when Shutdown starts; the first pass queues its ShutdownCmd on the queue the successor inherits.
// Mutation: a single pass in shutdown.
func TestShutdownWaitsForTheSuccessorOfARebuild(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{PanicLimit: 1})
	hub := newHub(t, h, "r1")
	var advanced atomic.Bool
	c := &advConn{tellConn: newTellConn("conn-p1"), advanced: &advanced}
	run(t, hub, func(a room.HubAccess) { a.AddPeer("p1", "s1", c) })
	release, closing := make(chan struct{}), make(chan struct{})
	boom, _ := room.ExecCmd(func(a room.HubAccess) {
		a.OnClose(func() { close(closing); <-release })
		panic("boom")
	})
	if err := hub.Submit(bg(), boom); err != nil {
		t.Fatal(err)
	}
	<-closing // the rebuild is decided; the old hub is in its closers and still in the map
	res := make(chan error, 1)
	go func() { res <- h.Manager.Shutdown(bg(), "bye") }()
	for deadline := time.Now().Add(10 * time.Second); room.QueueLen(hub) == 0; runtime.Gosched() {
		if time.Now().After(deadline) {
			t.Fatal("the shutdown never queued its command")
		}
	}
	close(release)
	c.wait(t) // the successor told the peer
	for deadline := time.Now().Add(10 * time.Second); ; runtime.Gosched() {
		select {
		case err := <-res:
			if err != nil {
				t.Fatal(err)
			}
			if c.early.Load() {
				t.Fatal("the successor was cut before its flush interval")
			}
			return
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("Shutdown did not return")
		}
		advanced.Store(true)
		h.Clock.Advance(time.Second)
	}
}
