package room_test

import (
	"context"
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

func TestHubSyncSnapshotAndMembers(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	hub := newHub(t, h, "r1")
	addPeer(t, hub, "p1", "s1")
	addPeer(t, hub, "p2", "s2")

	reply := room.NewReply[room.RoomSummary]()
	if err := hub.Submit(bg(), room.SnapshotQuery{Reply: reply}); err != nil {
		t.Fatal(err)
	}
	rep, err := room.Await(bg(), hub, reply)
	if err != nil || rep.Err != nil {
		t.Fatalf("snapshot: %v %+v", err, rep.Err)
	}
	s := rep.Value
	if s.ID != "r1" || s.Members != 2 || s.Breakout || !s.IdleSince.IsZero() || !s.CreatedAt.Equal(roomtest.Epoch) {
		t.Fatalf("summary = %+v", s)
	}
	if !h.Manager.IsMember("r1", "s1") || !h.Manager.IsMember("r1", "s2") || h.Manager.IsMember("r1", "nope") || h.Manager.IsMember("other", "s1") {
		t.Fatal("IsMember does not reflect the committed memberships")
	}
	run(t, hub, func(a room.HubAccess) { a.RemovePeer("p1", protocol.LeaveLeft) })
	if h.Manager.IsMember("r1", "s1") {
		t.Fatal("a peer that left is still a member (REST apiToken must lose access immediately)")
	}
}

func TestHubUnknownCommandAnswersInternal(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	hub := newHub(t, h, "r1")
	reply := room.NewReply[struct{}]()
	if err := hub.Submit(bg(), room.UnknownCmd{Reply: reply}); err != nil {
		t.Fatal(err)
	}
	rep, err := room.Await(bg(), hub, reply)
	if err != nil || rep.Err == nil || rep.Err.Code != protocol.CodeInternal {
		t.Fatalf("reply = %+v err=%v, want internal", rep, err)
	}
	roomtest.Sync(t, hub) // still alive
}

func TestHubSubmitValidation(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{HubQueue: 16})
	hub := newHub(t, h, "r1")
	if err := hub.Submit(bg(), nil); err == nil {
		t.Fatal("nil command accepted")
	}
	if err := hub.TrySubmit(nil); err == nil {
		t.Fatal("nil command accepted by TrySubmit")
	}
}

func TestHubBusyWhenQueueFull(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{HubQueue: 16})
	hub := newHub(t, h, "r1")
	release := make(chan struct{})
	started := make(chan struct{})
	block, _ := room.ExecCmd(func(room.HubAccess) { close(started); <-release })
	if err := hub.Submit(bg(), block); err != nil {
		t.Fatal(err)
	}
	<-started
	for range 16 {
		if err := hub.TrySubmit(room.Sync{}); err != nil {
			t.Fatalf("fill: %v", err)
		}
	}
	if err := hub.TrySubmit(room.Sync{}); err == nil || err.Error() == "" {
		t.Fatal("full queue accepted a command")
	}
	ctx, cancel := ctxTimeout(20 * time.Millisecond)
	defer cancel()
	err := hub.Submit(ctx, room.Sync{})
	if !isErr(err, room.ErrHubBusy) {
		t.Fatalf("Submit on full queue = %v, want ErrHubBusy", err)
	}
	close(release)
	roomtest.Sync(t, hub)
}

func TestHubSubmitAfterCloseNeverPanics(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	hub := newHub(t, h, "r1")
	if err := hub.Submit(bg(), room.ShutdownCmd{}); err != nil { // empty room: closes at once
		t.Fatal(err)
	}
	waitDone(t, hub)
	for range 3 {
		if err := hub.Submit(bg(), room.Sync{}); !isErr(err, room.ErrHubClosed) {
			t.Fatalf("Submit after close = %v, want ErrHubClosed", err)
		}
		if err := hub.TrySubmit(room.Sync{}); !isErr(err, room.ErrHubClosed) {
			t.Fatalf("TrySubmit after close = %v, want ErrHubClosed", err)
		}
	}
	reply := room.NewReply[struct{}]()
	if _, err := room.Await(bg(), hub, reply); !isErr(err, room.ErrHubClosed) {
		t.Fatalf("Await on a closed hub = %v", err)
	}
	if _, ok := h.Manager.Get("r1"); ok {
		t.Fatal("terminated hub is still in the manager map")
	}
}

func TestHubQueuedCommandsAnsweredOnClose(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{HubQueue: 16})
	hub := newHub(t, h, "r1")
	release := make(chan struct{})
	started := make(chan struct{})
	block, _ := room.ExecCmd(func(room.HubAccess) { close(started); <-release })
	_ = hub.Submit(bg(), block)
	<-started
	var replies []chan room.Reply[struct{}]
	for range 5 {
		r := room.NewReply[struct{}]()
		replies = append(replies, r)
		if err := hub.Submit(bg(), room.Sync{Reply: r}); err != nil {
			t.Fatal(err)
		}
	}
	// shutdown is queued behind the Syncs; they run first and are answered normally,
	// but a command queued after the shutdown decision must get an error reply.
	_ = hub.Submit(bg(), room.ShutdownCmd{})
	late := room.NewReply[struct{}]()
	_ = hub.Submit(bg(), room.Sync{Reply: late})
	close(release)
	waitDone(t, hub)
	for i, r := range replies {
		select {
		case rep := <-r:
			if rep.Err != nil {
				t.Fatalf("reply %d: %+v", i, rep.Err)
			}
		default:
			t.Fatalf("command %d was lost without a reply", i)
		}
	}
	// the late one was either processed before the hub noticed the shutdown or failed with a stable code
	select {
	case rep := <-late:
		if rep.Err != nil && rep.Err.Code != protocol.CodeServerShuttingDown {
			t.Fatalf("late reply = %+v", rep.Err)
		}
	default:
		t.Fatal("late command lost without a reply")
	}
}

func TestHubTimers(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	hub := newHub(t, h, "r1")
	var fired atomic.Int32
	run(t, hub, func(a room.HubAccess) {
		a.Handle(room.TimerUser, func() { fired.Add(1) })
		a.Schedule(room.TimerUser, time.Second)
	})
	h.Clock.Advance(999 * time.Millisecond)
	roomtest.Sync(t, hub)
	if fired.Load() != 0 {
		t.Fatal("fired early")
	}
	h.Clock.Advance(time.Millisecond)
	roomtest.Sync(t, hub)
	if fired.Load() != 1 {
		t.Fatalf("fired = %d, want 1", fired.Load())
	}
}

// R6: a firing that is already queued when the timer is rescheduled or cancelled is stale.
func TestHubStaleTimerIgnored(t *testing.T) {
	tests := []struct {
		name  string
		after func(room.HubAccess)
		want  int32
	}{
		{"reschedule", func(a room.HubAccess) { a.Schedule(room.TimerUser, time.Hour) }, 0},
		{"cancel", func(a room.HubAccess) { a.Cancel(room.TimerUser) }, 0},
		{"untouched", func(room.HubAccess) {}, 1},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			h := roomtest.NewHarness(t, room.Config{})
			hub := newHub(t, h, "r1")
			var fired atomic.Int32
			run(t, hub, func(a room.HubAccess) {
				a.Handle(room.TimerUser, func() { fired.Add(1) })
				a.Schedule(room.TimerUser, time.Second)
				// fire the clock callback (queues TimerFired) while still inside the hub,
				// then invalidate it before the hub can dequeue it
				h.Clock.Advance(time.Second)
				tc.after(a)
			})
			roomtest.Sync(t, hub)
			if fired.Load() != tc.want {
				t.Fatalf("handler ran %d times, want %d", fired.Load(), tc.want)
			}
		})
	}
}

func TestHubSlowConsumerIsClosedAndRoomKeepsServing(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	hub := newHub(t, h, "r1")
	slow := addPeer(t, hub, "slow", "s1")
	fast := addPeer(t, hub, "fast", "s2")
	slow.SetSendOK(false)
	run(t, hub, func(a room.HubAccess) { a.Broadcast(room.OutboundFrame{Bytes: []byte("x")}) })
	if !hasClose(slow, protocol.CloseSlowConsumer) {
		t.Fatalf("slow consumer not closed with 4008: %+v", slow.Closes())
	}
	if len(fast.Frames()) != 1 || len(fast.Closes()) != 0 {
		t.Fatalf("fast peer: frames=%d closes=%d", len(fast.Frames()), len(fast.Closes()))
	}
	if h.Metrics.SendsDropped.Load() != 1 {
		t.Fatalf("SendsDropped = %d", h.Metrics.SendsDropped.Load())
	}
}

func TestHubPanicIsRecoveredPerCommand(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	hub := newHub(t, h, "r1")
	cmd, reply := room.ExecCmd(func(room.HubAccess) { panic("boom") })
	if err := hub.Submit(bg(), cmd); err != nil {
		t.Fatal(err)
	}
	rep, err := room.Await(bg(), hub, reply)
	if err != nil || rep.Err == nil || rep.Err.Code != protocol.CodeInternal {
		t.Fatalf("panicking command reply = %+v err=%v, want internal", rep, err)
	}
	if rep.Err.Message == "boom" {
		t.Fatal("panic value leaked to the caller")
	}
	if h.Metrics.Panics.Load() != 1 {
		t.Fatalf("panics = %d", h.Metrics.Panics.Load())
	}
	roomtest.Sync(t, hub)
	select {
	case <-hub.Done():
		t.Fatal("one panic must not stop the hub")
	default:
	}
}

func panicOnce(t testing.TB, hub room.RoomHub) {
	t.Helper()
	cmd, reply := room.ExecCmd(func(room.HubAccess) { panic("boom") })
	if err := hub.Submit(bg(), cmd); err != nil {
		t.Fatalf("submit: %v", err)
	}
	if _, err := room.Await(bg(), hub, reply); err != nil {
		t.Fatalf("await: %v", err)
	}
}

// OQ-8: >= 5 panics in 60 s rebuild the hub from its last consistent membership.
func TestHubRebuildAfterRepeatedPanics(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	old := newHub(t, h, "r1")
	addPeer(t, old, "p1", "s1")
	for range 4 {
		panicOnce(t, old)
	}
	roomtest.Sync(t, old)
	select {
	case <-old.Done():
		t.Fatal("rebuilt before the threshold")
	default:
	}
	// a command queued behind the 5th panic must survive the rebuild
	panicOnce(t, old)
	pending := room.NewReply[struct{}]()
	// the old hub may already be gone (ErrHubClosed, retried on the successor) or still accept
	// the command into the queue it shares with its successor: never lost either way
	cur, err := room.SubmitToRoom(bg(), h.Manager, "r1", false, room.CreateOptions{}, room.Sync{Reply: pending})
	if err != nil {
		t.Fatal(err)
	}
	waitDone(t, old)
	if cur, ok := h.Manager.Get("r1"); !ok || cur == old {
		t.Fatal("the rebuilt hub did not replace the old one in the map")
	}
	rep, err := room.Await(bg(), cur, pending)
	if err != nil || rep.Err != nil {
		t.Fatalf("queued command after rebuild: %v %+v", err, rep.Err)
	}
	if !h.Manager.IsMember("r1", "s1") {
		t.Fatal("membership lost in the rebuild")
	}
	if h.Metrics.Panics.Load() != 5 {
		t.Fatalf("panics = %d", h.Metrics.Panics.Load())
	}
	h.Events.Wait(t, 3) // created, joined, rebuilt
	evs := h.Events.Names()
	if n := count(evs, "room.rebuilt"); n != 1 {
		t.Fatalf("room.rebuilt events = %d in %v", n, evs)
	}
	if count(evs, "peer.left") != 0 {
		t.Fatalf("a rebuild must not emit peer.left: %v", evs)
	}
	roomtest.Sync(t, mustGet(t, h, "r1"))
	if err := old.Submit(bg(), room.Sync{}); !isErr(err, room.ErrHubClosed) {
		t.Fatalf("old hub Submit = %v", err)
	}
}

func TestHubPanicsOutsideWindowDoNotRebuild(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{IdleTTL: 24 * time.Hour})
	hub := newHub(t, h, "r1")
	for range 8 {
		panicOnce(t, hub)
		h.Clock.Advance(20 * time.Second) // at most 3 inside any 60 s window
	}
	roomtest.Sync(t, hub)
	select {
	case <-hub.Done():
		t.Fatal("spread-out panics rebuilt the hub")
	default:
	}
	if cur, _ := h.Manager.Get("r1"); cur != hub {
		t.Fatal("hub was replaced")
	}
}

// R13: a sink that blocks forever never slows a hub; events are dropped and counted.
func TestHubBlockingSinkNeverBlocksHub(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{EventQueue: 8})
	h.Events.Block = make(chan struct{})
	t.Cleanup(func() { close(h.Events.Block) }) // runs before the harness Shutdown
	hub := newHub(t, h, "r1")
	done := make(chan struct{})
	go func() {
		defer close(done)
		run(t, hub, func(a room.HubAccess) {
			conn := roomtest.NewFakeConn("c")
			for i := range 500 {
				id := room.PeerID(string(rune('a'+i%26)) + "x")
				a.AddPeer(id, room.SessionID(id), conn)
				a.RemovePeer(id, protocol.LeaveLeft)
			}
		})
		roomtest.Sync(t, hub)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("hub blocked on the event sink")
	}
	if h.Metrics.EventsDropped.Load() == 0 {
		t.Fatal("no event was dropped although the sink never returns")
	}
}

func TestHubIdleDecision(t *testing.T) {
	ttl := time.Minute
	tests := []struct {
		name    string
		setup   func(room.HubAccess)
		wait    time.Duration
		want    bool
		wantIdl bool
	}{
		{"empty past ttl", func(room.HubAccess) {}, ttl, true, true},
		{"empty before ttl", func(room.HubAccess) {}, ttl - time.Second, false, false},
		{"member", func(a room.HubAccess) { a.AddPeer("p", "s", roomtest.NewFakeConn("c")) }, 2 * ttl, false, false},
		{"lobby waiter", func(a room.HubAccess) { a.SetLobby(1) }, 2 * ttl, false, false},
		{"live child", func(a room.HubAccess) { a.SetChildren(1) }, 2 * ttl, false, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			h := roomtest.NewHarness(t, room.Config{IdleTTL: ttl, ReaperInterval: 24 * time.Hour})
			hub := newHub(t, h, "r1")
			run(t, hub, tc.setup)
			h.Clock.Advance(tc.wait)
			reply := room.NewReply[bool]()
			if err := hub.Submit(bg(), room.CloseIfIdle{Reply: reply}); err != nil {
				t.Fatal(err)
			}
			rep, err := room.Await(bg(), hub, reply)
			if err != nil || rep.Err != nil || rep.Value != tc.want {
				t.Fatalf("CloseIfIdle = %+v err=%v, want %v", rep, err, tc.want)
			}
			if tc.want {
				waitDone(t, hub)
			}
		})
	}
}

func TestHubIdleClockRestartsWhenLastMemberLeaves(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{IdleTTL: time.Minute, ReaperInterval: 24 * time.Hour})
	hub := newHub(t, h, "r1")
	addPeer(t, hub, "p", "s")
	h.Clock.Advance(10 * time.Minute)
	run(t, hub, func(a room.HubAccess) { a.RemovePeer("p", protocol.LeaveLeft) })
	h.Clock.Advance(30 * time.Second) // empty for only 30 s
	reply := room.NewReply[bool]()
	_ = hub.Submit(bg(), room.CloseIfIdle{Reply: reply})
	if rep, _ := room.Await(bg(), hub, reply); rep.Value {
		t.Fatal("idle clock was not restarted when the room became empty")
	}
}

func TestHubGracefulShutdown(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	hub := newHub(t, h, "r1")
	a := addPeer(t, hub, "p1", "s1")
	b := addPeer(t, hub, "p2", "s2")
	if err := hub.Submit(bg(), room.ShutdownCmd{Message: "maintenance window"}); err != nil {
		t.Fatal(err)
	}
	roomtest.Sync(t, hub)
	for _, c := range []*roomtest.FakeConn{a, b} {
		fr := c.Frames()
		if len(fr) != 1 || fr[0].Droppable {
			t.Fatalf("frames = %d, want one non-droppable session.shutdown", len(fr))
		}
		var env protocol.Envelope
		if err := json.Unmarshal(fr[0].Bytes, &env); err != nil || env.Type != "session.shutdown" || env.RoomID != "r1" || env.ID == "" {
			t.Fatalf("envelope = %+v err=%v", env, err)
		}
		var p protocol.SessionShutdown
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			t.Fatal(err)
		}
		if p.Message != "maintenance window" || p.ReconnectAfterMs < protocol.ReconnectAfterMinMs || p.ReconnectAfterMs > protocol.ReconnectAfterMaxMs {
			t.Fatalf("payload = %+v", p)
		}
		if len(c.Closes()) != 0 {
			t.Fatal("closed before the flush delay")
		}
	}
	h.Clock.Advance(time.Second)
	waitDone(t, hub)
	for _, c := range []*roomtest.FakeConn{a, b} {
		if !hasClose(c, protocol.CloseServerShutdown) {
			t.Fatalf("not closed with 4010: %+v", c.Closes())
		}
	}
	evs := h.Events.Wait(t, 6) // created, 2 joined, 2 left, closed
	var left []room.PeerLeft
	for _, e := range evs {
		if l, ok := e.(room.PeerLeft); ok {
			left = append(left, l)
		}
	}
	if len(left) != 2 || left[0].Reason != room.LeaveServerShutdown || left[1].Reason != room.LeaveServerShutdown {
		t.Fatalf("peer.left events = %+v", left)
	}
	last := evs[len(evs)-1]
	if rc, ok := last.(room.RoomClosed); !ok || rc.Reason != room.CloseReasonShutdown {
		t.Fatalf("last event = %#v", last)
	}
}

func TestHubParentContextCancelClosesMembers(t *testing.T) {
	ctx, cancel := context.WithCancel(bg())
	clock := roomtest.NewClock()
	rec := &roomtest.Recorder{}
	m := room.NewManager(ctx, room.Deps{Clock: clock, Sink: rec}, room.Config{})
	hub, _, err := m.GetOrCreate(bg(), "r1", true, room.CreateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	c := addPeer(t, hub, "p1", "s1")
	var closed atomic.Bool
	run(t, hub, func(a room.HubAccess) { a.OnClose(func() { closed.Store(true) }) })
	cancel()
	waitDone(t, hub)
	if !hasClose(c, protocol.CloseServerShutdown) || !closed.Load() {
		t.Fatalf("closes=%+v closer ran=%v", c.Closes(), closed.Load())
	}
	sctx, scancel := ctxTimeout(5 * time.Second)
	defer scancel()
	if err := m.Shutdown(sctx, "after cancel"); err != nil {
		t.Fatalf("Shutdown after the parent context ended: %v", err)
	}
}

// Join queued behind a CloseIfIdle that would close the room: the room is not idle.
func TestHubIdleCloseRefusedWithQueuedJoin(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{IdleTTL: time.Minute, ReaperInterval: 24 * time.Hour})
	hub := newHub(t, h, "r1")
	release := make(chan struct{})
	started := make(chan struct{})
	block, _ := room.ExecCmd(func(room.HubAccess) { close(started); <-release })
	_ = hub.Submit(bg(), block)
	<-started
	h.Clock.Advance(time.Hour)
	idle := room.NewReply[bool]()
	_ = hub.Submit(bg(), room.CloseIfIdle{Reply: idle})
	join, jreply := room.ExecCmd(func(a room.HubAccess) { a.AddPeer("p", "s", roomtest.NewFakeConn("c")) })
	_ = hub.Submit(bg(), join)
	close(release)
	if rep, err := room.Await(bg(), hub, idle); err != nil || rep.Value || rep.Err != nil {
		t.Fatalf("CloseIfIdle = %+v %v, want refusal", rep, err)
	}
	rep, err := room.Await(bg(), hub, jreply)
	if err != nil || rep.Err != nil {
		t.Fatalf("join = %+v %v", rep, err)
	}
	if !h.Manager.IsMember("r1", "s") {
		t.Fatal("join lost")
	}
}

// Residual window: a command enqueued after the idle decision is told to retry, never server.shutting_down.
func TestHubIdleCloseTellsQueuedCommandToRetry(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{IdleTTL: time.Minute, ReaperInterval: 24 * time.Hour})
	hub := newHub(t, h, "r1")
	late, lreply := room.ExecCmd(func(room.HubAccess) { t.Error("late command must not run on the closed hub") })
	run(t, hub, func(a room.HubAccess) {
		a.OnClose(func() { _ = hub.TrySubmit(late) }) // lands after the decision, before the drain
	})
	h.Clock.Advance(time.Hour)
	idle := room.NewReply[bool]()
	_ = hub.Submit(bg(), room.CloseIfIdle{Reply: idle})
	waitDone(t, hub)
	if _, err := room.Await(bg(), hub, lreply); !isErr(err, room.ErrRoomGone) {
		t.Fatalf("Await = %v, want ErrRoomGone", err)
	}
	// Request retries on a fresh room
	rep, err := room.Request(bg(), h.Manager, "r1", true, room.CreateOptions{}, func(r chan room.Reply[struct{}]) room.Command { return room.Sync{Reply: r} })
	if err != nil || rep.Err != nil {
		t.Fatalf("Request = %+v %v", rep, err)
	}
}

func TestHubPanicRebuildDuringShutdownClosesMembers(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{PanicLimit: 1})
	hub := newHub(t, h, "r1")
	c := addPeer(t, hub, "p", "s")
	release := make(chan struct{})
	started := make(chan struct{})
	block, _ := room.ExecCmd(func(room.HubAccess) { close(started); <-release })
	_ = hub.Submit(bg(), block)
	<-started
	boom, _ := room.ExecCmd(func(room.HubAccess) { panic("x") })
	_ = hub.Submit(bg(), boom)
	res := make(chan error, 1)
	go func() { res <- h.Manager.Shutdown(bg(), "bye") }()
	for { // wait until the manager is draining
		if _, _, err := h.Manager.GetOrCreate(bg(), "zz", false, room.CreateOptions{}); isErr(err, room.ErrServerDraining) {
			break
		}
		time.Sleep(time.Millisecond)
	}
	close(release)
	if err := <-res; err != nil {
		t.Fatal(err)
	}
	if !hasClose(c, protocol.CloseServerShutdown) {
		t.Fatalf("member abandoned: %+v", c.Closes())
	}
	h.Events.Wait(t, 4) // created, joined, left, closed
	got := h.Events.Names()
	if count(got, "peer.left") != 1 || count(got, "room.closed") != 1 || count(got, "room.rebuilt") != 0 {
		t.Fatalf("events = %v", got)
	}
}

func TestAwaitFollowsRebuiltHubExactlyOnce(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	old := newHub(t, h, "r1")
	release := make(chan struct{})
	started := make(chan struct{})
	block, _ := room.ExecCmd(func(room.HubAccess) { close(started); <-release })
	_ = old.Submit(bg(), block)
	<-started
	for range 5 {
		boom, _ := room.ExecCmd(func(room.HubAccess) { panic("x") })
		_ = old.Submit(bg(), boom)
	}
	var runs atomic.Int32
	cmd, reply := room.ExecCmd(func(room.HubAccess) { runs.Add(1) })
	_ = old.Submit(bg(), cmd)
	close(release)
	rep, err := room.Await(bg(), old, reply) // old handle, answered by the successor
	if err != nil || rep.Err != nil {
		t.Fatalf("Await = %+v %v", rep, err)
	}
	roomtest.Sync(t, mustGet(t, h, "r1"))
	if runs.Load() != 1 || h.Metrics.Rebuilds.Load() != 1 {
		t.Fatalf("runs=%d rebuilds=%d", runs.Load(), h.Metrics.Rebuilds.Load())
	}
}

func mustGet(t testing.TB, h *roomtest.Harness, id room.RoomID) room.RoomHub {
	t.Helper()
	hub, ok := h.Manager.Get(id)
	if !ok {
		t.Fatal("room missing")
	}
	return hub
}
