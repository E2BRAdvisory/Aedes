package signaling

import (
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Tests of the breakout.* requests over real WebSocket sessions (dispatch_breakout.go), P2-T19: the migration of a session
// between rooms on the same connection, with the ticket of the move order. Helpers carry the t19 prefix.

// t19Pace moves the fake clock between two breakout requests of a connection (the bucket "bo" is 10/s with a burst of 3) and
// lets the throttle of breakout.state pass.
func t19Pace(x *t13) { x.clk.Advance(200 * time.Millisecond) }

// t19Ack reads frames until the ack of reqID (the pushes the request caused come before it).
func t19Ack(cl *t09Client, reqID string) protocol.Ack {
	cl.t.Helper()
	for range 40 {
		if env := cl.recv(); env.AckOf == reqID {
			return t09Ack(cl.t, env)
		}
	}
	cl.t.Fatalf("no ack of %s", reqID)
	return protocol.Ack{}
}

func t19Fail(cl *t09Client, reqID string, code protocol.ErrorCode) {
	cl.t.Helper()
	if a := t19Ack(cl, reqID); a.OK || a.Error == nil || a.Error.Code != code {
		cl.t.Fatalf("ack = %+v %+v, want failure %s", a, a.Error, code)
	}
}

// t19State reads frames until a breakout.state satisfies ok.
func t19State(t *testing.T, cl *t09Client, ok func(protocol.BreakoutStatePush) bool) protocol.BreakoutStatePush {
	t.Helper()
	for range 40 {
		env := cl.recvType("breakout.state")
		if st := jtDecode[protocol.BreakoutStatePush](t, env.Payload); ok(st) {
			return st
		}
	}
	t.Fatal("no breakout.state that matches")
	return protocol.BreakoutStatePush{}
}

func TestBreakoutOverWebSocketMigratesTheSessionWithItsTicket(t *testing.T) {
	x := newT13(t)
	// every browser has its own client uuid (the tickets are bound to it, one live ticket per uuid)
	cs := make([]*t09Client, 3)
	for i, name := range []string{"Alice", "Bob", "Carol"} {
		cs[i] = x.dial()
		p := t10JoinPayload(name, 100+i)
		cs[i].send("room.join", "room-a", "", p)
		cs[i].recvType("room.joined")
	}
	for _, c := range cs {
		c.sync()
	}
	alice, bob, carol := cs[0], cs[1], cs[2]

	// a guest cannot open a session; the host can, and assigns Bob to the first room
	t19Pace(x)
	t19Fail(carol, carol.send("breakout.open", "room-a", "", protocol.BreakoutOpen{Rooms: []string{"A"}, Assignments: map[string]int{}}), protocol.CodeAuthForbidden)
	t19Pace(x)
	id := alice.send("breakout.open", "room-a", "", protocol.BreakoutOpen{
		Rooms: []string{"Alpha", "Beta"}, DurationMin: 0, AllowReturn: true, Assignments: map[string]int{bob.w.PeerID: 0},
	})
	ack := t19Ack(alice, id)
	res := jtDecode[protocol.BreakoutOpenResult](t, ack.Result)
	if !ack.OK || res.SessionID == "" || len(res.Rooms) != 2 {
		t.Fatalf("open: %+v result %s", ack, ack.Result)
	}
	mv := jtDecode[protocol.BreakoutMoveOrder](t, bob.recvType("breakout.move").Payload)
	if mv.IsMain || mv.Reason != protocol.BreakoutMoveHost || mv.Ticket == "" || mv.RoomName != "Alpha" || !protocol.IsBreakoutID(mv.RoomID) {
		t.Fatalf("order = %+v", mv)
	}

	// Bob joins the sub-room on the same connection: the leave (moved) and the join are one atomic move
	p := t10JoinPayload("Bob", 101) // the client uuid of its first join: the ticket is bound to it
	p.BreakoutTicket = mv.Ticket
	bob.send("room.join", mv.RoomID, "", p)
	var joinedEnv protocol.Envelope
	for range 40 {
		if joinedEnv = bob.recv(); joinedEnv.Type == "room.joined" || joinedEnv.Type == "room.denied" || joinedEnv.AckOf != "" {
			break
		}
	}
	if joinedEnv.Type != "room.joined" {
		t.Fatalf("the move was answered %s: %s", joinedEnv.Type, joinedEnv.Payload)
	}
	joined := jtDecode[protocol.RoomJoined](t, joinedEnv.Payload)
	if joined.RoomID != mv.RoomID || joined.MainRoomID != "room-a" || joined.Breakout == nil || !joined.Breakout.Active || joined.Breakout.Room == nil || joined.Breakout.Room.Name != "Alpha" {
		t.Fatalf("room.joined = %+v / %+v", joined.RoomID, joined.Breakout)
	}
	// Alice (the manager) sees him in the first room, once the throttle window has passed
	x.clk.Advance(300 * time.Millisecond)
	st := t19State(t, alice, func(s protocol.BreakoutStatePush) bool {
		return len(s.State.Rooms) == 2 && len(s.State.Rooms[0].Members) == 1 && s.State.Rooms[0].Members[0].PeerID == bob.w.PeerID
	})
	if !st.State.IsManager || len(st.State.MainMembers) != 2 {
		t.Fatalf("manager state = %+v", st.State)
	}

	// a request of a member of the sub-room is decided by the main room: help reaches the manager
	t19Pace(x)
	hid := bob.send("breakout.help", mv.RoomID, "", protocol.BreakoutHelpReq{})
	hack := t19Ack(bob, hid)
	if !hack.OK || !jtDecode[protocol.BreakoutHelpResult](t, hack.Result).Pending {
		t.Fatalf("help: %+v", hack)
	}
	notice := jtDecode[protocol.BreakoutHelpNotice](t, alice.recvType("breakout.help").Payload)
	if notice.RoomIndex != 0 || notice.RoomName != "Alpha" || notice.PeerName != "Bob" {
		t.Fatalf("notice = %+v", notice)
	}
	t19Pace(x)
	t19Fail(bob, bob.send("breakout.help", mv.RoomID, "", protocol.BreakoutHelpReq{}), protocol.CodeBreakoutHelpPending)

	// return: the order to the main room, with a ticket, and the move back
	t19Pace(x)
	rid := bob.send("breakout.return", mv.RoomID, "", protocol.BreakoutReturn{})
	var back protocol.BreakoutMoveOrder
	for range 40 { // the order is a push of the request: it comes before the ack
		env := bob.recv()
		if env.Type == "breakout.move" {
			back = jtDecode[protocol.BreakoutMoveOrder](t, env.Payload)
		}
		if env.AckOf == rid {
			if a := t09Ack(t, env); !a.OK {
				t.Fatalf("ack: %+v", a)
			}
			break
		}
	}
	if !back.IsMain || back.Reason != protocol.BreakoutMoveSelf || back.RoomID != "room-a" || back.Ticket == "" {
		t.Fatalf("return order = %+v", back)
	}
	p2 := t10JoinPayload("Bob", 101)
	p2.BreakoutTicket = back.Ticket
	bob.send("room.join", "room-a", "", p2)
	again := jtDecode[protocol.RoomJoined](t, bob.recvType("room.joined").Payload)
	if again.RoomID != "room-a" {
		t.Fatalf("back in %s", again.RoomID)
	}

	// close: the session ends for everybody
	t19Pace(x)
	cid := alice.send("breakout.close", "room-a", "", protocol.BreakoutClose{})
	if a := t19Ack(alice, cid); !a.OK {
		t.Fatalf("ack: %+v", a)
	}
	closed := t19State(t, bob, func(s protocol.BreakoutStatePush) bool { return s.Reason == protocol.BreakoutReasonClosed })
	if closed.State.Active {
		t.Fatalf("state after the close = %+v", closed.State)
	}
}
