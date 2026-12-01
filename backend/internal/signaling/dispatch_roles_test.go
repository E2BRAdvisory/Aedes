package signaling

import (
	"context"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Tests of moderation.role.set (dispatch_roles.go), P2-T12. Names of helpers carry the t12 prefix.

// frames reads what the client has received since its last sync, in order, as a list of readable lines.
func (cl *t09Client) t12Frames(names map[string]string) []string {
	cl.t.Helper()
	var out []string
	for _, env := range cl.sync() {
		out = append(out, t12Line(cl.t, env, names))
	}
	return out
}

// t12FramesN waits for the first n frames (a read with the harness timeout each) and then, with a sync,
// collects whatever else was sent before its answer. A sync alone is not enough after a frame that the
// hub emitted as part of a larger command: the sync answer can overtake the frames the hub has still to
// queue, so the frames that must arrive are awaited, and only the ones that must not arrive are
// asserted by absence.
func (cl *t09Client) t12FramesN(n int, names map[string]string) []string {
	cl.t.Helper()
	var out []string
	for len(out) < n {
		out = append(out, t12Line(cl.t, cl.recv(), names))
	}
	return append(out, cl.t12Frames(names)...)
}

// t12Line renders one frame of the role tests as a readable line.
func t12Line(t *testing.T, env protocol.Envelope, names map[string]string) string {
	t.Helper()
	switch env.Type {
	case "room.peer.updated":
		p := jtDecode[protocol.RoomPeerUpdated](t, env.Payload)
		if p.Changes.Role == nil {
			return "updated:" + names[p.PeerID] + ":other"
		}
		return "updated:" + names[p.PeerID] + ":" + string(*p.Changes.Role)
	case "room.updated":
		u := jtDecode[protocol.RoomUpdated](t, env.Payload)
		s := "room"
		if u.HostID != nil {
			s += ":host=" + names[*u.HostID]
		}
		if u.By != "" {
			s += ":by=" + names[u.By]
		}
		return s
	case "ack":
		return "ack"
	default:
		return string(env.Type)
	}
}

func t12Equal(t *testing.T, what string, got []string, want ...string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s = %v, want %v", what, got, want)
	}
	for i := range got {
		if got[i] != want[i] {
			t.Fatalf("%s = %v, want %v", what, got, want)
		}
	}
}

// End to end with real WebSocket clients: the pushes come before the ack, everybody hears the change, and
// the host-only rule is the hub's.
func TestRoleSetOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	names := map[string]string{a.w.PeerID: "Alice", b.w.PeerID: "Bob", c.w.PeerID: "Carol"}

	// the host makes Bob a presenter: the push first, then the ack, to the host; the push to the others
	id := a.send("moderation.role.set", "room-a", b.w.PeerID, protocol.ModerationRoleSet{Role: protocol.RolePresenter})
	push := a.recv()
	if push.Type != "room.peer.updated" || push.AckOf != "" {
		t.Fatalf("first frame = %s, want the push before the ack", push.Type)
	}
	if ack := a.recvAck(id); !ack.OK || len(ack.Result) != 0 && string(ack.Result) != "null" {
		t.Fatalf("ack = %+v", ack)
	}
	for _, cl := range []*t09Client{b, c} {
		up := jtDecode[protocol.RoomPeerUpdated](t, cl.recvType("room.peer.updated").Payload)
		if up.PeerID != b.w.PeerID || up.Changes.Role == nil || *up.Changes.Role != protocol.RolePresenter {
			t.Fatalf("update = %+v", up)
		}
	}
	if mi, ok := x.mgr.Member("room-a", room.PeerID(b.w.PeerID)); !ok || mi.Role != protocol.RolePresenter {
		t.Fatalf("member = %+v", mi)
	}
	for _, cl := range cs {
		cl.sync()
	}

	// somebody who is not the host asks: the hub refuses, from its own member table
	id = b.send("moderation.role.set", "room-a", c.w.PeerID, protocol.ModerationRoleSet{Role: protocol.RolePresenter})
	b.wantFailure(id, protocol.CodeAuthForbidden)
	id = c.send("moderation.role.set", "room-a", c.w.PeerID, protocol.ModerationRoleSet{Role: protocol.RoleHost})
	c.wantFailure(id, protocol.CodeAuthForbidden)
	a.requireQuiet()

	// the host cannot demote itself, and the target may be the sender
	id = a.send("moderation.role.set", "room-a", a.w.PeerID, protocol.ModerationRoleSet{Role: protocol.RoleGuest})
	a.wantFailure(id, protocol.CodeAuthForbidden)
	id = a.send("moderation.role.set", "room-a", a.w.PeerID, protocol.ModerationRoleSet{Role: protocol.RoleHost})
	if ack := a.recvAck(id); !ack.OK {
		t.Fatalf("host to itself: %+v", ack)
	}
	// a target that is not in the room (the type is limited to 1/s with a burst of 3: let the bucket refill)
	x.clk.Advance(1100 * time.Millisecond)
	id = a.send("moderation.role.set", "room-a", "01890000-0000-7000-8000-00000000dead", protocol.ModerationRoleSet{Role: protocol.RoleGuest})
	a.wantFailure(id, protocol.CodePeerNotFound)
	// the router, not the hub, refuses a request without a target
	x.clk.Advance(1100 * time.Millisecond)
	id = a.send("moderation.role.set", "room-a", "", protocol.ModerationRoleSet{Role: protocol.RoleGuest})
	a.wantFailure(id, protocol.CodeProtocolInvalidEnvelope)
	for _, cl := range cs {
		cl.requireQuiet()
	}

	// the hand-over
	x.clk.Advance(1100 * time.Millisecond)
	id = a.send("moderation.role.set", "room-a", b.w.PeerID, protocol.ModerationRoleSet{Role: protocol.RoleHost})
	want := []string{"updated:Alice:presenter", "updated:Bob:host", "room:host=Bob:by=Alice"}
	t12Equal(t, "alice", a.t12FramesUntilAck(id, names), append(append([]string{}, want...), "ack")...)
	for _, cl := range []*t09Client{b, c} {
		t12Equal(t, "the others", cl.t12FramesN(len(want), names), want...)
	}
	if mi, _ := x.mgr.Member("room-a", room.PeerID(a.w.PeerID)); mi.Role != protocol.RolePresenter {
		t.Fatalf("old host = %+v", mi)
	}
	// the old host has lost the authority
	x.clk.Advance(1100 * time.Millisecond)
	id = a.send("moderation.role.set", "room-a", c.w.PeerID, protocol.ModerationRoleSet{Role: protocol.RolePresenter})
	a.wantFailure(id, protocol.CodeAuthForbidden)
}

// t12FramesUntilAck is t12Frames for a request: the frames up to and including the ack of id.
func (cl *t09Client) t12FramesUntilAck(id string, names map[string]string) []string {
	cl.t.Helper()
	var out []string
	for {
		env := cl.recv()
		if env.AckOf == id {
			return append(out, "ack")
		}
		if env.Type == "room.peer.updated" {
			p := jtDecode[protocol.RoomPeerUpdated](cl.t, env.Payload)
			out = append(out, "updated:"+names[p.PeerID]+":"+string(*p.Changes.Role))
			continue
		}
		if env.Type == "room.updated" {
			u := jtDecode[protocol.RoomUpdated](cl.t, env.Payload)
			out = append(out, "room:host="+names[*u.HostID]+":by="+names[u.By])
			continue
		}
		out = append(out, string(env.Type))
	}
}

// A departing host is replaced and the members hear it, through the real dispatcher: the disconnect that
// ends the session is the leave.
func TestReelectionOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	names := map[string]string{a.w.PeerID: "Alice", b.w.PeerID: "Bob", c.w.PeerID: "Carol"}
	a.send("room.leave", "room-a", "", protocol.RoomLeave{})
	for _, cl := range []*t09Client{b, c} {
		env := cl.recvType("room.peer.left")
		if jtDecode[protocol.RoomPeerLeft](t, env.Payload).PeerID != a.w.PeerID {
			t.Fatalf("left = %s", env.Payload)
		}
		t12Equal(t, "after the departure", cl.t12FramesN(2, names), "updated:Bob:host", "room:host=Bob")
	}
	if mi, _ := x.mgr.Member("room-a", room.PeerID(b.w.PeerID)); mi.Role != protocol.RoleHost {
		t.Fatalf("member = %+v", mi)
	}
}

// The command that reaches the hub carries what the hub needs and nothing it should not trust: the
// session, the id, the target of the envelope and the role of the payload.
func TestRoleSetCommandCarriesTheRequest(t *testing.T) {
	u := newT13Unit(t)
	const target = "01895555-0000-7000-8000-000000000001"
	in, reply := u.msg(t, u.sess, "moderation.role.set", "req-1", "room-a", target, &protocol.ModerationRoleSet{Role: protocol.RoleHost})
	if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
		t.Fatal(err)
	}
	c, ok := (<-u.hub.cmds).(room.RoleSetCmd)
	if !ok {
		t.Fatal("the hub got another command")
	}
	if c.Session != room.SessionID(u.sess.ID()) || c.ID != "req-1" || c.Target != target || c.Role != protocol.RoleHost || !c.Request || c.Reply == nil || c.Remember == nil {
		t.Fatalf("command = %+v", c)
	}
	c.Reply <- room.Reply[room.MemberResult]{Err: &protocol.ErrorBody{Code: protocol.CodeAuthForbidden, Message: "m"}}
	t13Settled(t, u, reply)
	got := u.conn.got()
	if len(got) != 1 || got[0].AckOf != "req-1" || t09Ack(t, got[0]).Error.Code != protocol.CodeAuthForbidden {
		t.Fatalf("frames = %+v", got)
	}
}

// A payload of another type is a bug of the caller, answered internal and never submitted.
func TestRoleSetWrongPayloadIsInternal(t *testing.T) {
	u := newT13Unit(t)
	in, reply := u.msg(t, u.sess, "moderation.role.set", "req-1", "room-a", "01895555-0000-7000-8000-000000000001", &protocol.PeerRename{DisplayName: "x"})
	err := u.d.Dispatch(context.Background(), in, reply)
	if ce := codedOf(err); ce == nil || ce.Code != protocol.CodeInternal {
		t.Fatalf("err = %v", err)
	}
	if len(u.hub.cmds) != 0 {
		t.Fatal("a command reached the hub")
	}
}
