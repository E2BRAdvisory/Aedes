package room_test

import (
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// P2-T26: the operator's quotas of the polls and of the whiteboard (room.polls.*, room.whiteboard.*), one test per key. Zero
// is the quota of the protocol and a value above it is brought back to it.

func TestQuotaPollsMax(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{PollsMax: 2}, "Host")
	for i := range 2 {
		if o := e.plCreate(hub, cs[0], "q?", []string{"a", "b"}, false); o.Err != nil {
			t.Fatalf("poll %d: %+v", i, o.Err)
		}
	}
	plWant(t, e.plCreate(hub, cs[0], "q?", []string{"a", "b"}, false), protocol.CodePollLimitReached)
}

func TestQuotaPollOptionsMax(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{PollOptionsMax: 3}, "Host")
	if o := e.plCreate(hub, cs[0], "q?", []string{"a", "b", "c"}, false); o.Err != nil {
		t.Fatalf("three options: %+v", o.Err)
	}
	plWant(t, e.plCreate(hub, cs[0], "q?", []string{"a", "b", "c", "d"}, false), protocol.CodeProtocolInvalidPayload)
}

// A quota above the protocol maximum is the maximum, zero too: the defaults of the wave before (20 polls) stand.
func TestQuotaAboveTheProtocolIsBroughtBack(t *testing.T) {
	e, hub, cs := plSetup(t, room.Config{PollsMax: 1000}, "Host")
	for i := range protocol.PollsPerRoomMax {
		if o := e.plCreate(hub, cs[0], "q?", []string{"a", "b"}, false); o.Err != nil {
			t.Fatalf("poll %d: %+v", i, o.Err)
		}
	}
	plWant(t, e.plCreate(hub, cs[0], "q?", []string{"a", "b"}, false), protocol.CodePollLimitReached)
}

func TestQuotaWhiteboardObjectsMax(t *testing.T) {
	e := newJT(t, room.Config{WbObjectsMax: 2})
	hub := e.hub("room-wb")
	a := e.rlRoom(hub, "Alice")[0]
	e.rlSubmit(hub, a, wbUpsert("o1", wbRect("x")))
	e.rlSubmit(hub, a, wbUpsert("o2", wbRect("x")))
	wbFail(t, e.rlSubmit(hub, a, wbUpsert("o3", wbRect("x"))), protocol.CodeWBObjectLimit)
	if out := e.rlSubmit(hub, a, wbUpsert("o1", wbRect("y"))); out.Err != nil { // a replacement is not a new object
		t.Fatalf("replacing at the quota: %+v", out.Err)
	}
}

func TestQuotaWhiteboardObjectBytesMax(t *testing.T) {
	e := newJT(t, room.Config{WbObjectBytesMax: 300})
	hub := e.hub("room-wb")
	a := e.rlRoom(hub, "Alice")[0]
	if out := e.rlSubmit(hub, a, wbUpsert("fits", wbObjectOf(300))); out.Err != nil {
		t.Fatalf("300 bytes: %+v", out.Err)
	}
	wbFail(t, e.rlSubmit(hub, a, wbUpsert("big", wbObjectOf(301))), protocol.CodeWBTooLarge)
}

func TestQuotaWhiteboardRoomBytesMax(t *testing.T) {
	e := newJT(t, room.Config{WbRoomBytesMax: 500})
	hub := e.hub("room-wb")
	a := e.rlRoom(hub, "Alice")[0]
	if out := e.rlSubmit(hub, a, wbUpsert("o1", wbObjectOf(300))); out.Err != nil {
		t.Fatalf("first: %+v", out.Err)
	}
	wbFail(t, e.rlSubmit(hub, a, wbUpsert("o2", wbObjectOf(300))), protocol.CodeWBTooLarge)
	if out := e.rlSubmit(hub, a, wbUpsert("o2", wbObjectOf(200))); out.Err != nil { // 500 bytes exactly
		t.Fatalf("second: %+v", out.Err)
	}
}
