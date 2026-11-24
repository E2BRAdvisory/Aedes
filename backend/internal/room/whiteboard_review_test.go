package room_test

import (
	"fmt"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Review 1 of P2-T20: the invariants of the pointer gap and of the delivery of the snapshot parts.

// A hidden pointer (active=false) always passes but does not reopen the 25 ms gap of the next active one: a
// client cannot get around the throttle by alternating the two.
func TestWhiteboardPointerHiddenDoesNotReopenTheGap(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	e.rlSubmit(hub, a, wbAction(protocol.WbAction{Action: protocol.WbActionParticipantNames, Enabled: wbTrue()}))
	mark := rlMark(a)[0]
	for i := range 10 { // ten pairs at one instant of the hub clock: one active passes, nine are dropped, ten hidden pass
		if out := e.rlEvent(hub, b, wbPointer(float64(i), 0, true)); out.Err != nil {
			t.Fatalf("active %d: %+v", i, out.Err)
		}
		if out := e.rlEvent(hub, b, wbPointer(float64(i), 0, false)); out.Err != nil {
			t.Fatalf("hidden %d: %+v", i, out.Err)
		}
	}
	active, hidden := 0, 0
	for _, env := range wbEnvs(t, a, mark) {
		if jtDecode[protocol.WbPointer](t, env.Payload).Active {
			active++
		} else {
			hidden++
		}
	}
	if active != 1 || hidden != 10 {
		t.Fatalf("relayed %d active and %d hidden pointers, want 1 and 10", active, hidden)
	}
	e.h.Clock.Advance(wbGap / 10) // 25 ms
	e.rlEvent(hub, b, wbPointer(1, 1, true))
	if got := wbTypes(t, a, mark); len(got) != 12 {
		t.Fatalf("alice received %d pointers, want 12 (the gap is over)", len(got))
	}
}

// No wb.snapshot frame is ever over the 1 MiB outbound cap, however the objects fall on the boundary of a
// part: the plan reserves the envelope, the metadata and the room id (a long one here), and the parts still
// fill up to close to the cap.
func TestWhiteboardSnapshotPartsNeverExceedTheOutboundCap(t *testing.T) {
	e := newJT(t, room.Config{})
	id := room.RoomID("room-" + strings.Repeat("long-room-slug-", 3))
	hub := e.hub(id)
	a := e.rlRoom(hub, "Alice")[0]
	var parts, largest int
	run(t, hub, func(h room.HubAccess) {
		for i := range 4000 { // objects of 2500 to 3500 bytes: about 12 MiB over a dozen parts
			h.WbSeed(1, 2500+(i*7)%1000, a.pid)
		}
		parts, _, largest = h.WbCompose()
	})
	if parts < 10 {
		t.Fatalf("%d parts", parts)
	}
	if largest > protocol.OutboundEnvelopeMaxBytes {
		t.Fatalf("a snapshot frame of %d bytes is over the %d byte cap", largest, protocol.OutboundEnvelopeMaxBytes)
	}
	if largest < protocol.OutboundEnvelopeMaxBytes-8<<10 {
		t.Fatalf("the largest part is %d bytes: the test does not reach the boundary", largest)
	}
	// and what a client is sent is a valid snapshot, frame by frame
	b := e.client("Bob")
	e.mustJoin(hub, b)
	count := func() int {
		n := 0
		for _, ty := range wbTypes(t, b, 0) {
			if ty == "wb.snapshot" {
				n++
			}
		}
		return n
	}
	for range 4 * parts { // one burst per gap until the last part is out
		if count() == parts {
			break
		}
		e.h.Clock.Advance(wbGap)
		roomtest.Sync(t, hub)
	}
	if count() != parts {
		t.Fatalf("%d of %d parts delivered", count(), parts)
	}
	for i, f := range b.conn.Frames() {
		if len(f.Bytes) > protocol.OutboundEnvelopeMaxBytes {
			t.Fatalf("frame %d is %d bytes", i, len(f.Bytes))
		}
	}
}

// A new snapshot replaces the one in flight to the same member: no part of the old one follows the new one.
func TestWhiteboardNewSnapshotCancelsTheOneInFlight(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	run(t, hub, func(h room.HubAccess) { h.WbSeed(12, 300<<10, a.pid) }) // 3.6 MiB: paced
	mark := rlMark(b)[0]
	first := e.wbAsk(hub, b)
	if st := wbStats(t, hub); st.Streams != 1 {
		t.Fatalf("streams = %d", st.Streams)
	}
	e.rlSubmit(hub, a, wbDo(protocol.WbActionClear))
	second := e.wbAsk(hub, b) // the empty board: one part, out at once
	idOf := func(o rlOut) string {
		env := jtEnvelope(t, o.Res.Frame)
		return jtDecode[protocol.WbSnapshotGetResult](t, jtDecode[protocol.Ack](t, env.Payload).Result).SnapshotID
	}
	e.h.Clock.Advance(wbGap)
	roomtest.Sync(t, hub)
	parts := wbParts(t, b, mark)
	if len(parts) < 2 || parts[len(parts)-1].SnapshotID != idOf(second) || idOf(first) == idOf(second) {
		var ids []string
		for _, p := range parts {
			ids = append(ids, fmt.Sprintf("%s:%d/%d", p.SnapshotID[len(p.SnapshotID)-4:], p.Part, p.Parts))
		}
		t.Fatalf("snapshots received = %v: the last one must be the second", ids)
	}
	if st := wbStats(t, hub); st.Streams != 0 {
		t.Fatalf("streams = %d", st.Streams)
	}
}

// A stream belongs to the session that asked: when the member goes and somebody else takes its peer id, the
// parts that were left are not sent to the newcomer.
func TestWhiteboardStreamOfAMemberWhoLeftIsNotSentToTheNextSession(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-wb")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	run(t, hub, func(h room.HubAccess) { h.WbSeed(12, 300<<10, a.pid) })
	e.wbAsk(hub, b)
	if st := wbStats(t, hub); st.Streams != 1 {
		t.Fatalf("streams = %d", st.Streams)
	}
	if o := e.leave(hub, b, protocol.LeaveLeft); o != nil {
		t.Fatalf("leave: %+v", o)
	}
	e.rlSubmit(hub, a, wbDo(protocol.WbActionClear)) // an empty board: the newcomer is sent no snapshot of its own
	c := e.client("Carol")
	c.pid = b.pid // the same peer id, another session
	e.mustJoin(hub, c)
	e.h.Clock.Advance(wbGap)
	roomtest.Sync(t, hub)
	if got := jtOfType(t, c.conn, "wb.snapshot"); len(got) != 0 {
		t.Fatalf("the newcomer was sent %d parts of the snapshot of another session", len(got))
	}
	if st := wbStats(t, hub); st.Streams != 0 {
		t.Fatalf("streams = %d", st.Streams)
	}
}
