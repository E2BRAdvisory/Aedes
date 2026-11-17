package room_test

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

func TestManagerGetOrCreateConcurrentSameHub(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	const n = 64
	hubs := make([]room.RoomHub, n)
	var created atomic.Int32
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			hub, c, err := h.Manager.GetOrCreate(bg(), "same", true, room.CreateOptions{})
			if err != nil {
				t.Error(err)
				return
			}
			if c {
				created.Add(1)
			}
			hubs[i] = hub
		}()
	}
	wg.Wait()
	for _, hub := range hubs {
		if hub != hubs[0] {
			t.Fatal("concurrent GetOrCreate returned different hubs")
		}
	}
	if created.Load() != 1 {
		t.Fatalf("created = %d, want exactly 1", created.Load())
	}
	if got := h.Events.Wait(t, 1); got[0].EventName() != "room.created" || got[0].Room() != "same" {
		t.Fatalf("first event = %+v", got[0])
	}
	if c := count(h.Events.Names(), "room.created"); c != 1 {
		t.Fatalf("room.created published %d times", c)
	}
}

func TestManagerGetOrCreateRules(t *testing.T) {
	tests := []struct {
		name  string
		setup func(m room.RoomManager)
		id    room.RoomID
		allow bool
		cfg   room.Config
		want  error
	}{
		{"unknown, creation not allowed", nil, "x", false, room.Config{}, room.ErrRoomNotFound},
		{"unknown, allowed", nil, "x", true, room.Config{}, nil},
		{"existing, creation not allowed", func(m room.RoomManager) { _, _, _ = m.GetOrCreate(bg(), "x", true, room.CreateOptions{}) }, "x", false, room.Config{}, nil},
		{"at max_active_rooms", func(m room.RoomManager) { _, _, _ = m.GetOrCreate(bg(), "a", true, room.CreateOptions{}) }, "x", true, room.Config{MaxActiveRooms: 1}, room.ErrTooManyRooms},
		{"existing room at the cap is still joinable", func(m room.RoomManager) { _, _, _ = m.GetOrCreate(bg(), "x", true, room.CreateOptions{}) }, "x", true, room.Config{MaxActiveRooms: 1}, nil},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			h := roomtest.NewHarness(t, tc.cfg)
			if tc.setup != nil {
				tc.setup(h.Manager)
			}
			_, _, err := h.Manager.GetOrCreate(bg(), tc.id, tc.allow, room.CreateOptions{})
			if !isErr(err, tc.want) && (err != nil || tc.want != nil) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
		})
	}
}

func TestManagerCancelledContextIsRefused(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	ctx, cancel := ctxTimeout(time.Second)
	cancel()
	if _, _, err := h.Manager.GetOrCreate(ctx, "x", true, room.CreateOptions{}); err == nil {
		t.Fatal("cancelled context created a room")
	}
	if room.RoomCount(h.Manager) != 0 {
		t.Fatal("room created for a cancelled caller")
	}
}

func TestManagerSnapshot(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	b := newHub(t, h, "b")
	_ = newHub(t, h, "a")
	addPeer(t, b, "p", "s")
	got, err := h.Manager.Snapshot(bg())
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ID != "a" || got[1].ID != "b" || got[1].Members != 1 || got[0].Members != 0 || got[0].Busy {
		t.Fatalf("snapshot = %+v", got)
	}
}

func TestManagerSnapshotReportsBusyHub(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{SnapshotTimeout: 10 * time.Millisecond})
	stuck := newHub(t, h, "stuck")
	release := make(chan struct{})
	started := make(chan struct{})
	block, _ := room.ExecCmd(func(room.HubAccess) { close(started); <-release })
	_ = stuck.Submit(bg(), block)
	<-started
	done := make(chan []room.RoomSummary, 1)
	go func() {
		got, _ := h.Manager.Snapshot(bg())
		done <- got
	}()
	// the wait is bounded by FakeClock time: advance it
	var got []room.RoomSummary
loop:
	for {
		select {
		case got = <-done:
			break loop
		default:
			h.Clock.Advance(20 * time.Millisecond)
			time.Sleep(time.Millisecond)
		}
	}
	close(release)
	if len(got) != 1 || !got[0].Busy || got[0].ID != "stuck" {
		t.Fatalf("snapshot = %+v, want the hub reported busy", got)
	}
}

func TestManagerShutdownDrainsAndIsIdempotent(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	hub := newHub(t, h, "r1")
	c := addPeer(t, hub, "p", "s")
	res := make(chan error, 1)
	go func() { res <- h.Manager.Shutdown(bg(), "bye") }()
	// wait until the hub has announced, then let the flush interval elapse
	for len(c.Frames()) == 0 {
		time.Sleep(time.Millisecond)
	}
	h.Clock.Advance(time.Second)
	if err := <-res; err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	if err := h.Manager.Shutdown(bg(), "again"); err != nil {
		t.Fatalf("second Shutdown: %v", err)
	}
	waitDone(t, hub)
	if _, _, err := h.Manager.GetOrCreate(bg(), "new", true, room.CreateOptions{}); !isErr(err, room.ErrServerDraining) {
		t.Fatalf("GetOrCreate while draining = %v", err)
	}
	if _, _, err := h.Manager.GetOrCreate(bg(), "r1", true, room.CreateOptions{}); !isErr(err, room.ErrServerDraining) {
		t.Fatalf("join of an existing room while draining = %v", err)
	}
	if room.RoomCount(h.Manager) != 0 {
		t.Fatal("rooms left in the map")
	}
	names := h.Events.Names()
	if names[len(names)-1] != "room.closed" {
		t.Fatalf("events = %v", names)
	}
}

func TestManagerShutdownAbandonsStuckHub(t *testing.T) {
	m := room.NewManager(bg(), room.Deps{Clock: roomtest.NewClock()}, room.Config{HubQueue: 16})
	hub, _, _ := m.GetOrCreate(bg(), "r1", true, room.CreateOptions{})
	release := make(chan struct{})
	started := make(chan struct{})
	block, _ := room.ExecCmd(func(room.HubAccess) { close(started); <-release })
	_ = hub.Submit(bg(), block)
	<-started
	for range 16 { // queue full: even ShutdownCmd cannot be enqueued
		_ = hub.TrySubmit(room.Sync{})
	}
	ctx, cancel := ctxTimeout(50 * time.Millisecond)
	defer cancel()
	err := m.Shutdown(ctx, "x")
	if err == nil {
		t.Fatal("Shutdown must report the abandoned hub")
	}
	close(release) // the hub then sees its cancelled context and ends: nothing leaks
	waitDone(t, hub)
}

// Reaper: idle rooms are removed after the TTL, occupied ones never.
func TestReaperRemovesIdleRoomsOnTick(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{IdleTTL: time.Minute, ReaperInterval: 15 * time.Second})
	idle := newHub(t, h, "idle")
	busy := newHub(t, h, "busy")
	addPeer(t, busy, "p", "s")
	h.Clock.Advance(45 * time.Second) // 3 ticks, still under the TTL
	roomtest.Sync(t, idle)
	if _, ok := h.Manager.Get("idle"); !ok {
		t.Fatal("room reaped before the idle TTL")
	}
	h.Clock.Advance(30 * time.Second)
	waitDone(t, idle)
	if _, ok := h.Manager.Get("idle"); ok {
		t.Fatal("idle room still in the map")
	}
	if _, ok := h.Manager.Get("busy"); !ok {
		t.Fatal("occupied room was reaped")
	}
	evs := h.Events.Wait(t, 4) // created x2, joined, closed
	if c := count(h.Events.Names(), "room.closed"); c != 1 || evs[3].EventName() != "room.closed" || evs[3].Room() != "idle" {
		t.Fatalf("events = %v", h.Events.Names())
	}
}

func TestReaperSkipsBreakoutChildren(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{IdleTTL: time.Second})
	child, _, err := h.Manager.GetOrCreate(bg(), "p~b1", true, room.CreateOptions{Parent: &room.BreakoutLink{ParentID: "p"}})
	if err != nil {
		t.Fatal(err)
	}
	h.Clock.Advance(time.Hour)
	roomtest.Sync(t, child)
	if _, ok := h.Manager.Get("p~b1"); !ok {
		t.Fatal("the reaper closed a breakout sub-room (its parent owns that)")
	}
}

// The reaper deletes by pointer equality: a newer hub under the same id survives.
func TestReaperPointerEquality(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{IdleTTL: time.Second})
	old := newHub(t, h, "r1")
	h.Clock.Advance(time.Minute)
	waitDone(t, old)
	fresh := newHub(t, h, "r1")
	if fresh == old {
		t.Fatal("expected a new hub")
	}
	room.ReapNow(h.Manager) // a stale decision about `old` must not touch `fresh`
	if cur, ok := h.Manager.Get("r1"); !ok || cur != fresh {
		t.Fatal("the newer hub was removed")
	}
}

// R10 / join vs reaper: with an aggressive real-time reaper, joins never fail and never lose the member.
func TestReaperRaceWithJoin(t *testing.T) {
	m := room.NewManager(bg(), room.Deps{}, room.Config{IdleTTL: time.Millisecond, ReaperInterval: time.Millisecond})
	t.Cleanup(func() {
		ctx, cancel := ctxTimeout(5 * time.Second)
		defer cancel()
		_ = m.Shutdown(ctx, "")
	})
	const workers, rounds = 16, 150
	var wg sync.WaitGroup
	for w := range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			id := room.RoomID(fmt.Sprintf("room-%d", w%4)) // contention on 4 rooms
			for i := range rounds {
				conn := roomtest.NewFakeConn("c")
				peer := fmt.Sprintf("w%d-%d", w, i)
				rep, err := room.Request(bg(), m, id, true, room.CreateOptions{}, func(r chan room.Reply[struct{}]) room.Command {
					return room.ExecCmdReply(func(a room.HubAccess) { a.AddPeer(room.PeerID(peer), room.SessionID(peer), conn) }, r)
				})
				if err != nil || rep.Err != nil {
					t.Errorf("admission lost: %v %+v", err, rep.Err)
					return
				}
				if !m.IsMember(id, room.SessionID(peer)) {
					t.Errorf("member %s vanished right after the join", peer)
					return
				}
				_, _ = room.Request(bg(), m, id, true, room.CreateOptions{}, func(r chan room.Reply[struct{}]) room.Command {
					return room.ExecCmdReply(func(a room.HubAccess) { a.RemovePeer(room.PeerID(peer), protocol.LeaveLeft) }, r)
				})
			}
		}()
	}
	wg.Wait()
}

func TestSubmitToRoomRetriesAfterClose(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{IdleTTL: time.Second})
	old := newHub(t, h, "r1")
	h.Clock.Advance(time.Minute)
	waitDone(t, old)
	reply := room.NewReply[struct{}]()
	hub, err := room.SubmitToRoom(bg(), h.Manager, "r1", true, room.CreateOptions{}, room.Sync{Reply: reply})
	if err != nil || hub == old {
		t.Fatalf("hub=%v err=%v", hub, err)
	}
	if _, err := room.Await(bg(), hub, reply); err != nil {
		t.Fatal(err)
	}
	if _, err := room.SubmitToRoom(bg(), h.Manager, "nope", false, room.CreateOptions{}, room.Sync{}); !isErr(err, room.ErrRoomNotFound) {
		t.Fatalf("err = %v", err)
	}
}

// R1: many goroutines hammering one hub; the race detector proves single ownership.
func TestHubConcurrentCommandsAreSerialised(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	hub := newHub(t, h, "r1")
	var inHandler, overlaps atomic.Int32
	var wg sync.WaitGroup
	for range 500 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cmd, reply := room.ExecCmd(func(room.HubAccess) {
				if inHandler.Add(1) != 1 {
					overlaps.Add(1)
				}
				inHandler.Add(-1)
			})
			if err := hub.Submit(bg(), cmd); err != nil {
				t.Error(err)
				return
			}
			if _, err := room.Await(bg(), hub, reply); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if overlaps.Load() != 0 {
		t.Fatalf("%d handlers overlapped", overlaps.Load())
	}
}

func TestIsMemberNeverBlocksOnBusyHub(t *testing.T) {
	h := roomtest.NewHarness(t, room.Config{})
	hub := newHub(t, h, "r1")
	addPeer(t, hub, "p", "s")
	release := make(chan struct{})
	started := make(chan struct{})
	block, _ := room.ExecCmd(func(room.HubAccess) { close(started); <-release })
	_ = hub.Submit(bg(), block)
	<-started
	done := make(chan bool, 1)
	go func() { done <- h.Manager.IsMember("r1", "s") }()
	select {
	case ok := <-done:
		if !ok {
			t.Fatal("member not found")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("IsMember blocked on a busy hub")
	}
	close(release)
}
