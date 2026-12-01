package room_test

import (
	"fmt"
	"net/netip"
	"sync"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Closed-loop pacing of the whiteboard snapshot (fix of the phase 2 exit review): the parts follow the occupancy of the
// outbound queue of the connection (room.QueueDepther), not only a fixed burst. Helpers carry the wbq prefix.

// wbqConn is a PeerConn with the outbound queue of signaling.conn (512 messages / 4 MiB, a frame that does not fit is an
// overflow: the real one closes the connection with 4008) and a QueueDepth. The test empties it at a fixed rate with
// drain, as a socket that writes at that speed would.
type wbqConn struct {
	mu       sync.Mutex
	maxBytes int
	maxMsgs  int
	queue    []int    // sizes of the frames waiting
	sent     [][]byte // every frame accepted, in order (the dummies of fill are not here)
	bytes    int
	credit   int
	peak     int
	overflow bool
	closes   []protocol.CloseCode
}

func newWbqConn() *wbqConn { return &wbqConn{maxBytes: 4 << 20, maxMsgs: 512} }

func (c *wbqConn) ID() room.ConnID      { return "wbq" }
func (c *wbqConn) RemoteIP() netip.Addr { return netip.MustParseAddr("127.0.0.1") }

func (c *wbqConn) Send(f room.OutboundFrame) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.bytes+len(f.Bytes) > c.maxBytes || len(c.queue)+1 > c.maxMsgs {
		c.overflow = true
		return false
	}
	c.queue = append(c.queue, len(f.Bytes))
	c.bytes += len(f.Bytes)
	c.peak = max(c.peak, c.bytes)
	c.sent = append(c.sent, f.Bytes)
	return true
}

func (c *wbqConn) Close(code protocol.CloseCode, _ string) {
	c.mu.Lock()
	c.closes = append(c.closes, code)
	c.mu.Unlock()
}

func (c *wbqConn) QueueDepth() (msgs, bytes int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.queue), c.bytes
}

// fill puts n bytes of frames that are not part of the room traffic on the queue (what an earlier burst, a room.joined
// and a replay would hold), in frames of at most 1 MiB.
func (c *wbqConn) fill(n int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for n > 0 {
		s := min(n, 1<<20)
		c.queue = append(c.queue, s)
		c.bytes += s
		n -= s
	}
	c.peak = max(c.peak, c.bytes)
}

// drain writes n bytes to the "socket": whole frames leave the queue as their bytes have been written.
func (c *wbqConn) drain(n int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.credit += n
	for len(c.queue) > 0 && c.credit >= c.queue[0] {
		c.credit -= c.queue[0]
		c.bytes -= c.queue[0]
		c.queue = c.queue[1:]
	}
	if len(c.queue) == 0 {
		c.credit = 0
	}
}

func (c *wbqConn) frames() [][]byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([][]byte(nil), c.sent...)
}

func (c *wbqConn) failed() (bool, []protocol.CloseCode) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.overflow, append([]protocol.CloseCode(nil), c.closes...)
}

// wbqStreams is the number of snapshots still in flight in the hub.
func wbqStreams(t testing.TB, hub room.RoomHub) (n int) {
	t.Helper()
	run(t, hub, func(h room.HubAccess) { n = h.WbStats().Streams })
	return n
}

// wbqKinds decodes what c received: the envelope types in order and the wb.snapshot parts.
func wbqKinds(t testing.TB, c *wbqConn) (types []string, parts []protocol.WbSnapshot) {
	t.Helper()
	for _, f := range c.frames() {
		env := jtEnvelope(t, f)
		types = append(types, string(env.Type))
		if env.Type == "wb.snapshot" {
			parts = append(parts, jtDecode[protocol.WbSnapshot](t, env.Payload))
		}
	}
	return types, parts
}

// wbqCheckParts asserts that the parts are a whole snapshot, in order.
func wbqCheckParts(t testing.TB, parts []protocol.WbSnapshot, version uint64) {
	t.Helper()
	if len(parts) == 0 {
		t.Fatal("no part was delivered")
	}
	for i, p := range parts {
		if p.Part != i+1 || p.Parts != len(parts) || p.SnapshotID != parts[0].SnapshotID || p.Version != version {
			t.Fatalf("part %d of %d = {part %d of %d, snapshot %s, version %d}", i+1, len(parts), p.Part, p.Parts, p.SnapshotID, p.Version)
		}
	}
}

// A board of 8 MiB (inside the quota) to a client that writes 2 MiB/s: the queue never overflows and every part
// arrives, in order, before the live frame that waited behind the snapshot.
func TestWhiteboardSnapshotFollowsTheDrainOfASlowLink(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb-slow")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	run(t, hub, func(h room.HubAccess) { h.WbSeed(16, 512<<10, a.pid) }) // 8 MiB
	e.grLose(hub, b)
	q := newWbqConn()
	if rep := e.grResume(hub, b, q); rep.Err != nil {
		t.Fatal(rep.Err)
	}
	live := false
	const perTick = 512 << 10 // 2 MiB/s over the 250 ms gap
	ticks := 0
	for ; ticks < 200; ticks++ {
		if live && wbqStreams(t, hub) == 0 {
			break
		}
		if ticks == 3 {
			// a live frame in the middle of the snapshot is held behind it
			if o := e.rlSubmit(hub, a, wbUpsert("live-1", wbRect("live"))); o.Err != nil {
				t.Fatalf("upsert: %+v", o.Err)
			}
			live = true
		}
		e.h.Clock.Advance(wbGap)
		roomtest.Sync(t, hub)
		q.drain(perTick)
	}
	if ticks == 200 {
		t.Fatal("the snapshot never completed")
	}
	if over, closes := q.failed(); over || len(closes) != 0 {
		t.Fatalf("the queue overflowed (%v) or the member was closed %v: a slow link must be waited for, not cut off", over, closes)
	}
	types, parts := wbqKinds(t, q)
	wbqCheckParts(t, parts, 16)
	if len(parts) < 8 {
		t.Fatalf("%d parts for 8 MiB", len(parts))
	}
	if types[0] != "room.joined" {
		t.Fatalf("first frame = %s, want the room.joined", types[0])
	}
	if q.peak > 4<<20 {
		t.Fatalf("peak queue %d", q.peak)
	}
	// the live frame comes after the last part, never between two parts
	last, liveAt := -1, -1
	for i, ty := range types {
		switch ty {
		case "wb.snapshot":
			last = i
		case "wb.object.upsert":
			liveAt = i
		}
	}
	if liveAt < last {
		t.Fatalf("live frame at %d, last part at %d: the parts must be contiguous", liveAt, last)
	}
}

// The live traffic of a room that draws while a slow client receives an 8 MiB board (a minute of snapshot at 1 MiB/s
// over a 250 ms gap: far more live frames than the old hold of 256): nobody is cut off, and the frames that waited leave
// as the queue drains, in order, each one the next version of the board (the client treats a gap as a lost frame).
func TestWhiteboardLiveFlowDuringASlowSnapshotIsNeverCutOff(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb-flow")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	run(t, hub, func(h room.HubAccess) { h.WbSeed(16, 512<<10, a.pid) }) // 8 MiB, version 16
	e.grLose(hub, b)
	q := newWbqConn()
	if rep := e.grResume(hub, b, q); rep.Err != nil {
		t.Fatal(rep.Err)
	}
	maxFrames, _ := room.WbHeldMax()
	const perTick = 256 << 10 // 1 MiB/s
	const upsertsPerTick = 12 // about 48 a second
	sent, ticks := 0, 0
	for ; ticks < 2000; ticks++ {
		if sent < maxFrames/2*3 { // 6144 live frames in all: well over the hold of the old limits
			for range upsertsPerTick {
				if o := e.rlSubmit(hub, a, wbUpsert(fmt.Sprintf("live-%d", sent%50), wbRect("x"))); o.Err != nil {
					t.Fatalf("upsert %d: %+v", sent, o.Err)
				}
				sent++
			}
		} else if wbqStreams(t, hub) == 0 {
			break
		}
		e.h.Clock.Advance(wbGap)
		roomtest.Sync(t, hub)
		q.drain(perTick)
		if over, closes := q.failed(); over || len(closes) != 0 {
			t.Fatalf("tick %d, %d live frames sent: overflow %v closes %v", ticks, sent, over, closes)
		}
	}
	if ticks == 2000 {
		t.Fatal("the stream never finished")
	}
	var versions []uint64
	nParts := 0
	for _, f := range q.frames() {
		env := jtEnvelope(t, f)
		switch env.Type {
		case "wb.snapshot":
			nParts++
			if len(versions) != 0 {
				t.Fatal("a part of the snapshot came after a live frame")
			}
		case "wb.object.upsert":
			versions = append(versions, jtDecode[protocol.WbObjectUpserted](t, env.Payload).Version)
		}
	}
	if nParts == 0 || len(versions) != sent {
		t.Fatalf("%d parts, %d live frames delivered of %d", nParts, len(versions), sent)
	}
	want := versions[0] // the first live frame follows the 16 objects of the seed
	if want != 17 {
		t.Fatalf("first live version %d, want 17", want)
	}
	for i, v := range versions {
		if v != want {
			t.Fatalf("live frame %d has version %d, want %d: the stream must be gapless", i, v, want)
		}
		want++
	}
}

// The resume of a member whose queue is nearly full (the room.joined, the AI catch-up and the replay of the grace
// already hold about 3 MiB): the first part does not leave with the resume, the relays kept during the grace
// stay in front of the parts, and the board (2 MiB) arrives whole as the queue drains.
func TestWhiteboardAfterAResumeWaitsForTheQueueAndFollowsTheReplay(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb-resume")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	run(t, hub, func(h room.HubAccess) { h.WbSeed(4, 512<<10, a.pid) }) // 2 MiB
	e.grLose(hub, b)
	for i := range 3 {
		if o := e.rlSubmit(hub, a, rlRelay("webrtc.ice", b, grICE(i))); o.Err != nil {
			t.Fatalf("relay %d: %+v", i, o.Err)
		}
	}
	q := newWbqConn()
	q.fill(3 << 20) // already queued: what a worst-case room.joined and a full replay would hold
	if rep := e.grResume(hub, b, q); rep.Err != nil {
		t.Fatal(rep.Err)
	}
	types, parts := wbqKinds(t, q)
	if len(parts) != 0 {
		t.Fatalf("%d parts left with the resume on a queue of 3 MiB", len(parts))
	}
	if len(types) != 4 || types[0] != "room.joined" || types[1] != "webrtc.ice" || types[3] != "webrtc.ice" {
		t.Fatalf("the resume sent %v", types)
	}
	for range 100 {
		e.h.Clock.Advance(wbGap)
		roomtest.Sync(t, hub)
		q.drain(512 << 10)
		if wbqStreams(t, hub) == 0 {
			break
		}
	}
	if over, closes := q.failed(); over || len(closes) != 0 {
		t.Fatalf("overflow %v, closes %v", over, closes)
	}
	types, parts = wbqKinds(t, q)
	wbqCheckParts(t, parts, 4)
	if len(parts) != parts[0].Parts || types[len(types)-1] != "wb.snapshot" {
		t.Fatalf("incomplete: %d parts, types %v", len(parts), types)
	}
}

// The same room.joined + 2 MiB board + full buffer with the fixed pace (the connection cannot tell its depth) keeps the
// behaviour of before: the first burst leaves at once after the replay, the rest one gap later.
func TestWhiteboardWithoutQueueDepthKeepsTheFixedBurst(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb-fixed")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	run(t, hub, func(h room.HubAccess) { h.WbSeed(12, 300<<10, a.pid) }) // 3.6 MiB
	e.grLose(hub, b)
	if o := e.rlSubmit(hub, a, rlRelay("webrtc.ice", b, grICE(0))); o.Err != nil {
		t.Fatal(o.Err)
	}
	nb := roomtest.NewFakeConn("conn-b-fixed")
	if _, ok := any(nb).(room.QueueDepther); ok {
		t.Fatal("the fake connection is expected not to report a depth")
	}
	if rep := e.grResume(hub, b, nb); rep.Err != nil {
		t.Fatal(rep.Err)
	}
	types := jtTypes(t, nb)
	if len(types) < 3 || types[0] != "room.joined" || types[1] != "webrtc.ice" || types[2] != "wb.snapshot" {
		t.Fatalf("resume sent %v", types)
	}
	first := len(jtOfType(t, nb, "wb.snapshot"))
	if first == 0 || first >= 4 {
		t.Fatalf("%d parts in the first burst, want some but not all", first)
	}
	e.h.Clock.Advance(wbGap)
	roomtest.Sync(t, hub)
	if n := len(jtOfType(t, nb, "wb.snapshot")); n <= first {
		t.Fatalf("no part one gap later: %d then %d", first, n)
	}
}
