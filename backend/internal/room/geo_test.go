package room_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the geolocation with consent (P2-T22, geo.go). Helpers carry the gl prefix.

func (e *jtEnv) glRequest(hub room.RoomHub, from, to *jtClient, id string) rlOut {
	e.t.Helper()
	return e.t22Request(hub, from, func(b room.MemberCmd) room.Command {
		return room.GeoRequestCmd{MemberCmd: b, Target: to.pid, Request: protocol.GeoRequest{RequestID: id}}
	})
}

const glPlain = `{"lat":45.4642,"lon":9.19,"accuracy":12,"timestamp":1700000000000}`

func (e *jtEnv) glGrant(hub room.RoomHub, from, to *jtClient, id string, pos json.RawMessage) rlOut {
	e.t.Helper()
	return e.t22Request(hub, from, func(b room.MemberCmd) room.Command {
		return room.GeoGrantCmd{MemberCmd: b, Target: to.pid, Grant: protocol.GeoGrant{RequestID: id, Position: pos}}
	})
}

func (e *jtEnv) glDeny(hub room.RoomHub, from, to *jtClient, id string, why protocol.GeoDenyReason) rlOut {
	e.t.Helper()
	return e.t22Request(hub, from, func(b room.MemberCmd) room.Command {
		return room.GeoDenyCmd{MemberCmd: b, Target: to.pid, Deny: protocol.GeoDeny{RequestID: id, Reason: why}}
	})
}

func glPending(t testing.TB, hub room.RoomHub) (n int, armed bool) {
	run(t, hub, func(h room.HubAccess) { n, armed = h.GeoPending(), h.GeoTimerArmed() })
	return n, armed
}

func glTimers(t testing.TB, hub room.RoomHub) (n int) {
	run(t, hub, func(h room.HubAccess) { n = h.HubTimers() })
	return n
}

// Only a presenter-level member can ask, and the target is a member other than the sender.
func TestGeoRequestIsPresenterOnlyAndNeedsAMemberTarget(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(a, b, c)
	t22Want(t, e.glRequest(hub, b, c, t22ID(1)), protocol.CodeAuthForbidden)
	t22Want(t, e.glRequest(hub, a, a, t22ID(1)), protocol.CodePeerSelfTarget)
	rlQuiet(t, cs, m)
	if err := e.leave(hub, c, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	t22Want(t, e.glRequest(hub, a, c, t22ID(1)), protocol.CodePeerNotFound)
	if n, armed := glPending(t, hub); n != 0 || armed {
		t.Fatalf("pending = %d armed=%v after refusals", n, armed)
	}
}

// A grant goes to the requester only, the request is consumed, and a second answer is refused.
func TestGeoGrantReachesTheRequesterOnly(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(a, b, c)
	o := e.glRequest(hub, a, b, t22ID(1))
	t22OK(t, o)
	env := t22One(t, b, m[1], "geo.request")
	if env.SenderID != string(a.pid) || env.TargetPeerID != string(b.pid) || env.ID != o.ID || jtDecode[protocol.GeoRequest](t, env.Payload).RequestID != t22ID(1) {
		t.Fatalf("request copy = %+v", env)
	}
	rlQuiet(t, []*jtClient{c}, []int{m[2]})

	m = rlMark(a, b, c)
	pos := json.RawMessage(glPlain)
	g := e.glGrant(hub, b, a, t22ID(1), pos)
	t22OK(t, g)
	env = t22One(t, a, m[0], "geo.grant")
	got := jtDecode[protocol.GeoGrant](t, env.Payload)
	if env.SenderID != string(b.pid) || env.TargetPeerID != string(a.pid) || env.ID != g.ID || got.RequestID != t22ID(1) || string(got.Position) != glPlain {
		t.Fatalf("grant copy = %+v %s", env, env.Payload)
	}
	if got := rlSince(t, b, m[1]); len(got) != 1 || got[0].AckOf != g.ID {
		t.Fatalf("the grantor got %v, want its ack only", jtTypes(t, b.conn)[m[1]:])
	}
	rlQuiet(t, []*jtClient{c}, []int{m[2]})
	if n, armed := glPending(t, hub); n != 0 || armed {
		t.Fatalf("pending = %d armed=%v after the grant", n, armed)
	}
	t22Want(t, e.glGrant(hub, b, a, t22ID(1), pos), protocol.CodeGeoNoPendingRequest) // consumed
	t22Want(t, e.glDeny(hub, b, a, t22ID(1), protocol.GeoDenied), protocol.CodeGeoNoPendingRequest)
}

// The unsolicited and the misdirected: no request, the wrong requester, the wrong sender, the wrong id.
func TestGeoGrantWithoutAMatchingRequestIsRefused(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	pos := json.RawMessage(glPlain)
	o := e.glGrant(hub, b, a, t22ID(1), pos) // nothing was ever asked
	t22Want(t, o, protocol.CodeGeoNoPendingRequest)
	if o.Err.Field != "/payload/requestId" {
		t.Fatalf("field = %q", o.Err.Field)
	}
	t22OK(t, e.glRequest(hub, a, b, t22ID(2)))
	m := rlMark(a, b, c)
	t22Want(t, e.glGrant(hub, b, c, t22ID(2), pos), protocol.CodeGeoNoPendingRequest)               // the wrong requester
	t22Want(t, e.glGrant(hub, c, a, t22ID(2), pos), protocol.CodeGeoNoPendingRequest)               // not the target
	t22Want(t, e.glGrant(hub, b, a, t22ID(3), pos), protocol.CodeGeoNoPendingRequest)               // another id
	t22Want(t, e.glDeny(hub, b, c, t22ID(2), protocol.GeoDenied), protocol.CodeGeoNoPendingRequest) // same for a denial
	if got := rlSince(t, c, m[2]); len(got) != 0 {
		t.Fatalf("a member that was not the requester received %v", jtTypes(t, c.conn)[m[2]:])
	}
	if got := rlSince(t, a, m[0]); len(got) != 0 {
		t.Fatalf("the requester received %v", jtTypes(t, a.conn)[m[0]:])
	}
	// the refusals consumed nothing: the right answer still works
	t22OK(t, e.glGrant(hub, b, a, t22ID(2), pos))
	t22One(t, a, m[0], "geo.grant")
}

// A denial matches like a grant and carries the reason; it consumes the request.
func TestGeoDenyMatchesLikeAGrant(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	t22OK(t, e.glRequest(hub, a, b, t22ID(1)))
	m := rlMark(a)
	d := e.glDeny(hub, b, a, t22ID(1), protocol.GeoUnavailable)
	t22OK(t, d)
	env := t22One(t, a, m[0], "geo.deny")
	got := jtDecode[protocol.GeoDeny](t, env.Payload)
	if env.SenderID != string(b.pid) || env.ID != d.ID || got.Reason != protocol.GeoUnavailable || got.RequestID != t22ID(1) {
		t.Fatalf("copy = %+v %+v", env, got)
	}
	t22Want(t, e.glDeny(hub, b, a, t22ID(1), protocol.GeoTimeout), protocol.CodeGeoNoPendingRequest)
}

// A request waits 120 s, on one timer armed on the earliest expiry; after that the answer is refused.
func TestGeoRequestExpiresAfterTheTTL(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	t22OK(t, e.glRequest(hub, a, b, t22ID(1)))
	if _, armed := glPending(t, hub); !armed {
		t.Fatal("the first request armed no timer")
	}
	e.h.Clock.Advance(60 * time.Second)
	t22OK(t, e.glRequest(hub, a, b, t22ID(2)))
	if n := glTimers(t, hub); n != 1 {
		t.Fatalf("armed timers of the hub = %d, want one for the whole list", n)
	}
	e.h.Clock.Advance(room.GeoTTL - 60*time.Second - time.Nanosecond)
	roomtest.Sync(t, hub)
	if n, _ := glPending(t, hub); n != 2 {
		t.Fatalf("pending = %d just before the expiry", n)
	}
	e.h.Clock.Advance(time.Nanosecond) // the first expires, the timer moves to the second
	roomtest.Sync(t, hub)
	if n, armed := glPending(t, hub); n != 1 || !armed {
		t.Fatalf("pending = %d armed=%v after the first expiry", n, armed)
	}
	t22Want(t, e.glGrant(hub, b, a, t22ID(1), json.RawMessage(glPlain)), protocol.CodeGeoNoPendingRequest)
	t22OK(t, e.glGrant(hub, b, a, t22ID(2), json.RawMessage(glPlain))) // 60 s old: still live
	if n, armed := glPending(t, hub); n != 0 || armed {
		t.Fatalf("pending = %d armed=%v at the end", n, armed)
	}
	if n := glTimers(t, hub); n != 0 {
		t.Fatalf("armed timers of the hub = %d: the timer outlived the requests", n)
	}
}

// The same request id again from the same requester is ignored: acknowledged, delivered once, one record.
func TestGeoDuplicateRequestIDIsIgnored(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	m := rlMark(b, c)
	t22OK(t, e.glRequest(hub, a, b, t22ID(1)))
	t22OK(t, e.glRequest(hub, a, b, t22ID(1)))
	t22OK(t, e.glRequest(hub, a, c, t22ID(1))) // same id, another target: still the same request
	t22One(t, b, m[0], "geo.request")
	rlQuiet(t, []*jtClient{c}, []int{m[1]})
	if n, _ := glPending(t, hub); n != 1 {
		t.Fatalf("pending = %d, want 1", n)
	}
	// another requester may use the same id: its request is its own
	p := e.t22Join(hub, "Pia", true)
	m = rlMark(b, c)
	t22OK(t, e.glRequest(hub, p, c, t22ID(1)))
	t22One(t, c, m[1], "geo.request")
	if n, _ := glPending(t, hub); n != 2 {
		t.Fatalf("pending = %d, want 2", n)
	}
}

// The pending requests are bounded per requester and per room: rate.limited with the time until room is made.
func TestGeoPendingRequestsAreBounded(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a := e.t22Join(hub, "Alice", false)
	p := e.t22Join(hub, "Pia", true)
	b := e.t22Join(hub, "Bob", false)
	run(t, hub, func(h room.HubAccess) { h.SetGeoBounds(3, 2) })
	t22OK(t, e.glRequest(hub, a, b, t22ID(1)))
	e.h.Clock.Advance(10 * time.Second)
	t22OK(t, e.glRequest(hub, a, b, t22ID(2)))
	o := e.glRequest(hub, a, b, t22ID(3))
	t22Want(t, o, protocol.CodeRateLimited)
	if want := (room.GeoTTL - 10*time.Second).Milliseconds(); o.Err.RetryAfterMs != want {
		t.Fatalf("retryAfterMs = %d, want %d (until the oldest of the requester ends)", o.Err.RetryAfterMs, want)
	}
	t22OK(t, e.glRequest(hub, p, b, t22ID(4))) // another requester: room has 3
	o = e.glRequest(hub, p, a, t22ID(5))
	t22Want(t, o, protocol.CodeRateLimited) // the room is full
	if o.Err.RetryAfterMs <= 0 {
		t.Fatalf("retryAfterMs = %d", o.Err.RetryAfterMs)
	}
	if n, _ := glPending(t, hub); n != 3 {
		t.Fatalf("pending = %d, want 3", n)
	}
}

// A request ends with its requester or its target.
func TestGeoRequestsEndWithTheirMembers(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a := e.t22Join(hub, "Alice", false)
	p := e.t22Join(hub, "Pia", true)
	b := e.t22Join(hub, "Bob", false)
	c := e.t22Join(hub, "Carol", false)
	t22OK(t, e.glRequest(hub, a, b, t22ID(1)))
	t22OK(t, e.glRequest(hub, a, c, t22ID(2)))
	t22OK(t, e.glRequest(hub, p, c, t22ID(3)))
	if err := e.leave(hub, b, protocol.LeaveLeft); err != nil { // a target
		t.Fatal(err)
	}
	if n, _ := glPending(t, hub); n != 2 {
		t.Fatalf("pending = %d after the target left", n)
	}
	if err := e.leave(hub, a, protocol.LeaveLeft); err != nil { // a requester
		t.Fatal(err)
	}
	if n, armed := glPending(t, hub); n != 1 || !armed {
		t.Fatalf("pending = %d armed=%v after the requester left", n, armed)
	}
	t22OK(t, e.glGrant(hub, c, p, t22ID(3), json.RawMessage(glPlain)))
	if n, armed := glPending(t, hub); n != 0 || armed {
		t.Fatalf("pending = %d armed=%v", n, armed)
	}
}

// Pending requests are not part of the rebuild seed: after a rebuild a grant is refused (a consent is never inferred).
func TestGeoPendingRequestsDoNotSurviveARebuild(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	t22OK(t, e.glRequest(hub, a, b, t22ID(1)))
	cur := e.t22Rebuild(hub, "room-a")
	t22Want(t, e.glGrant(cur, b, a, t22ID(1), json.RawMessage(glPlain)), protocol.CodeGeoNoPendingRequest)
	t22OK(t, e.glRequest(cur, a, b, t22ID(1))) // asking again works
}

// The coordinates are delivered to the requester and appear nowhere else: not to a third member, not in a log line.
func TestGeoCoordinatesAreNeverLoggedOrBroadcast(t *testing.T) {
	var logs rlBuf
	e := newJT(t, room.Config{}, t22Logs(&logs))
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	t22OK(t, e.glRequest(hub, a, b, t22ID(1)))
	t22OK(t, e.glGrant(hub, b, a, t22ID(1), json.RawMessage(glPlain)))
	t22Want(t, e.glGrant(hub, b, a, t22ID(1), json.RawMessage(glPlain)), protocol.CodeGeoNoPendingRequest)
	t22Want(t, e.glGrant(hub, b, c, t22ID(1), json.RawMessage(glPlain)), protocol.CodeGeoNoPendingRequest)
	for _, cl := range []*jtClient{b, c} {
		for _, f := range cl.conn.Frames() {
			if strings.Contains(string(f.Bytes), "45.4642") {
				t.Fatalf("%s received the coordinates: %s", cl.join.DisplayName, f.Bytes)
			}
		}
	}
	if strings.Contains(logs.String(), "45.4642") || strings.Contains(logs.String(), "9.19") {
		t.Fatalf("the coordinates were logged: %s", logs.String())
	}
}

// A request is not answerable from the instant it expires, even before the timer has run (the check does not wait for the timer).
func TestGeoRequestIsDeadAtTheExpiryBeforeTheTimerRuns(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.t22Room(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	t22OK(t, e.glRequest(hub, a, b, t22ID(1)))
	run(t, hub, func(h room.HubAccess) { // on the hub goroutine: the timer firing is queued behind this function
		e.h.Clock.Advance(room.GeoTTL - time.Nanosecond)
		if !h.GeoLive(t22ID(1), a.pid, b.pid) {
			t.Error("the request is dead before its expiry")
		}
		e.h.Clock.Advance(time.Nanosecond)
		if h.GeoLive(t22ID(1), a.pid, b.pid) {
			t.Error("the request is still answerable at its expiry")
		}
		if h.GeoPending() != 1 {
			t.Error("the timer has run inside the hub command")
		}
	})
	t22Want(t, e.glGrant(hub, b, a, t22ID(1), json.RawMessage(glPlain)), protocol.CodeGeoNoPendingRequest)
}
