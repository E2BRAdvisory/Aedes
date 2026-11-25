package signaling

import (
	"context"
	"encoding/json"
	"slices"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Tests of the lobby messages (dispatch_lobby.go) and of the membership pointer of a waiter, P2-T16. Names of
// helpers carry the t16 prefix.

// t16Member is the room and the waiting flag of the pointer of the session, ok false when there is none.
func (cl *t09Client) t16Member() (roomID string, waiting, ok bool) {
	m := cl.sess().Membership()
	if m == nil {
		return "", false, false
	}
	return m.RoomID(), m.Waiting(), true
}

// t16Host is a room with its host, the lobby already on.
func t16Host(t *testing.T) (*t13, *t09Client) {
	t.Helper()
	x := newT13(t)
	a := x.room("room-a", "Alice")[0]
	id := a.send("lobby.set", "room-a", "", protocol.LobbySet{Enabled: true})
	if up := jtDecode[protocol.RoomUpdated](t, a.recvType("room.updated").Payload); up.LobbyEnabled == nil || !*up.LobbyEnabled {
		t.Fatalf("room.updated = %+v", up)
	}
	a.recvAck(id)
	return x, a
}

// t16Wait makes a guest that waits in the lobby of room-a and returns it after the host has seen the list.
func (x *t13) t16Wait(host *t09Client, name string) *t09Client {
	x.t.Helper()
	b := x.dial()
	id := b.join("room-a", name)
	env := b.recv()
	if env.Type != "lobby.waiting" || env.AckOf != id {
		x.t.Fatalf("answer to the join = %s ackOf %q, want lobby.waiting for %q", env.Type, env.AckOf, id)
	}
	if r, waiting, ok := b.t16Member(); !ok || !waiting || r != "room-a" {
		x.t.Fatalf("pointer = %q waiting %v ok %v", r, waiting, ok)
	}
	host.recvType("lobby.list")
	return b
}

// A presenter admits a waiter over real WebSockets: the waiter is told with pushes, its session becomes a member
// before it can answer (its next message is a member's), and the presenter gets the ack after the pushes.
func TestLobbyAcceptOverWebSocket(t *testing.T) {
	x, a := t16Host(t)
	b := x.t16Wait(a, "Bob")

	id := a.send("lobby.accept", "room-a", b.w.PeerID, protocol.LobbyAccept{})
	// the presenter: the push of the member that joined, the list, then the ack with the result
	if env := a.recv(); env.Type != "room.peer.joined" || env.AckOf != "" {
		t.Fatalf("first frame of the presenter = %s", env.Type)
	}
	if l := jtDecode[protocol.LobbyList](t, a.recvType("lobby.list").Payload); l.Entries == nil || len(l.Entries) != 0 {
		t.Fatalf("list = %+v", l)
	}
	ack := a.recvAck(id)
	var res protocol.LobbyChangedResult
	if !ack.OK || json.Unmarshal(ack.Result, &res) != nil || !res.Changed {
		t.Fatalf("ack = %+v", ack)
	}
	// the waiter: lobby.admitted, then room.joined, neither one an answer
	adm := b.recv()
	joined := b.recv()
	if adm.Type != "lobby.admitted" || adm.AckOf != "" || joined.Type != "room.joined" || joined.AckOf != "" {
		t.Fatalf("waiter frames = %s/%q %s/%q", adm.Type, adm.AckOf, joined.Type, joined.AckOf)
	}
	if got := jtDecode[protocol.LobbyAdmitted](t, adm.Payload).By; got != a.w.PeerID {
		t.Fatalf("admitted by %q", got)
	}
	if r, waiting, ok := b.t16Member(); !ok || waiting || r != "room-a" {
		t.Fatalf("pointer after the admission = %q waiting %v ok %v", r, waiting, ok)
	}
	// it is a member now: a message that needs membership reaches the room
	hand := true
	b.send("peer.status", "room-a", "", protocol.PeerStatus{Media: protocol.PeerMediaPatch{Hand: &hand}})
	for _, cl := range []*t09Client{a, b} {
		if up := jtDecode[protocol.RoomPeerUpdated](t, cl.recvType("room.peer.updated").Payload); up.PeerID != b.w.PeerID {
			t.Fatalf("update = %+v", up)
		}
	}
	if mi, ok := x.mgr.Member("room-a", room.PeerID(b.w.PeerID)); !ok || mi.Name != "Bob" {
		t.Fatalf("member = %+v", mi)
	}
}

// A rejection ends the wait: lobby.rejected, and the session points at no room, so that it may join again.
func TestLobbyRejectOverWebSocketFreesTheSession(t *testing.T) {
	x, a := t16Host(t)
	b := x.t16Wait(a, "Bob")

	id := a.send("lobby.reject", "room-a", b.w.PeerID, protocol.LobbyReject{})
	a.recvType("lobby.list")
	if ack := a.recvAck(id); !ack.OK {
		t.Fatalf("ack = %+v", ack)
	}
	env := b.recv()
	rej := jtDecode[protocol.LobbyRejected](t, env.Payload)
	if env.Type != "lobby.rejected" || env.AckOf != "" || rej.Reason != protocol.LobbyRejectedByPresenter || rej.By != a.w.PeerID {
		t.Fatalf("waiter frame = %s %+v", env.Type, rej)
	}
	if _, _, ok := b.t16Member(); ok {
		t.Fatal("the session still points at the lobby")
	}
	// a message of a member is refused now, and the join works again
	b.send("peer.status", "room-a", "", protocol.PeerStatus{Media: protocol.PeerMediaPatch{Hand: new(bool)}})
	if se := b.recvSessionErrorOf("peer.status"); se.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("session.error = %+v", se)
	}
	b.join("room-a", "Bob")
	if env := b.recv(); env.Type != "lobby.waiting" {
		t.Fatalf("second join answered %s", env.Type)
	}
	if _, waiting, ok := b.t16Member(); !ok || !waiting {
		t.Fatal("the session does not wait again")
	}
}

// Turning the lobby off admits everyone, and every waiter's pointer follows.
func TestLobbySetOffOverWebSocketAdmitsTheWaiters(t *testing.T) {
	x, a := t16Host(t)
	b := x.t16Wait(a, "Bob")
	c := x.t16Wait(a, "Carol")

	id := a.send("lobby.set", "room-a", "", protocol.LobbySet{Enabled: false})
	// before the ack: room.updated, a room.peer.joined for each admission in order, and the list
	var got []string
	for {
		env := a.recv()
		if env.AckOf == id {
			break
		}
		got = append(got, string(env.Type))
	}
	if want := []string{"room.updated", "room.peer.joined", "room.peer.joined", "lobby.list"}; !slices.Equal(got, want) {
		t.Fatalf("host frames before the ack = %v, want %v", got, want)
	}
	for _, cl := range []*t09Client{b, c} {
		cl.recvType("lobby.admitted")
		cl.recvType("room.joined")
		if r, waiting, ok := cl.t16Member(); !ok || waiting || r != "room-a" {
			t.Fatalf("pointer = %q waiting %v ok %v", r, waiting, ok)
		}
	}
}

// A guest that is a member and not a presenter gets the hub's refusal, from the hub's own table.
func TestLobbyCommandsOfAGuestAreRefusedByTheHub(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	b := cs[1]
	for _, tc := range []struct {
		typ     protocol.MessageType
		target  string
		payload any
	}{
		{"lobby.set", "", protocol.LobbySet{Enabled: true}},
		{"lobby.accept", cs[0].w.PeerID, protocol.LobbyAccept{}},
		{"lobby.reject", cs[0].w.PeerID, protocol.LobbyReject{}},
		{"lobby.accept_all", "", protocol.LobbyAcceptAll{}},
		{"lobby.reject_all", "", protocol.LobbyRejectAll{}},
	} {
		id := b.send(tc.typ, "room-a", tc.target, tc.payload)
		b.wantFailure(id, protocol.CodeAuthForbidden)
	}
	// a request for a target that does not wait is the hub's room.not_in_lobby
	a := cs[0]
	id := a.send("lobby.accept", "room-a", b.w.PeerID, protocol.LobbyAccept{})
	a.wantFailure(id, protocol.CodeRoomNotInLobby)
}

// A waiter sends none of the lobby messages: the router refuses them before any hub is asked.
func TestLobbyMessagesOfAWaiterAreRefused(t *testing.T) {
	x, a := t16Host(t)
	b := x.t16Wait(a, "Bob")
	id := b.send("lobby.accept_all", "room-a", "", protocol.LobbyAcceptAll{})
	b.wantFailure(id, protocol.CodeRoomNotJoined)
	a.requireQuiet()
	// room.leave of a waiter is allowed and clears the list. The pointer is cleared by the dispatcher after the
	// hub has answered, so it is read after the ack of the leave, never after a frame of another connection.
	lid := b.send("room.leave", "room-a", "", protocol.RoomLeave{})
	if ack := b.recvAck(lid); !ack.OK {
		t.Fatalf("leave ack = %+v", ack)
	}
	if l := jtDecode[protocol.LobbyList](t, a.recvType("lobby.list").Payload); len(l.Entries) != 0 {
		t.Fatalf("list = %+v", l)
	}
	if _, _, ok := b.t16Member(); ok {
		t.Fatal("the pointer outlived the leave")
	}
}

// ---- unit: what the dispatcher builds ----

// Each lobby type becomes its own command with the session, the id, the target of the envelope and the payload
// field, as a request.
func TestLobbyCommandsCarryTheRequest(t *testing.T) {
	const target = "01895555-0000-7000-8000-000000000001"
	for _, tc := range []struct {
		typ     protocol.MessageType
		target  string
		payload protocol.Payload
		check   func(t *testing.T, c room.Command) bool
	}{
		{"lobby.accept", target, &protocol.LobbyAccept{}, func(t *testing.T, c room.Command) bool {
			x, ok := c.(room.LobbyAcceptCmd)
			return ok && x.Target == target && x.Session != "" && x.ID == "req-1" && x.Request && x.Reply != nil && x.Remember != nil
		}},
		{"lobby.reject", target, &protocol.LobbyReject{}, func(t *testing.T, c room.Command) bool {
			x, ok := c.(room.LobbyRejectCmd)
			return ok && x.Target == target && x.ID == "req-1" && x.Request
		}},
		{"lobby.accept_all", "", &protocol.LobbyAcceptAll{}, func(t *testing.T, c room.Command) bool {
			x, ok := c.(room.LobbyAcceptAllCmd)
			return ok && x.ID == "req-1" && x.Request
		}},
		{"lobby.reject_all", "", &protocol.LobbyRejectAll{}, func(t *testing.T, c room.Command) bool {
			x, ok := c.(room.LobbyRejectAllCmd)
			return ok && x.ID == "req-1" && x.Request
		}},
		{"lobby.set", "", &protocol.LobbySet{Enabled: true}, func(t *testing.T, c room.Command) bool {
			x, ok := c.(room.LobbySetCmd)
			return ok && x.Enabled && x.ID == "req-1" && x.Request
		}},
	} {
		t.Run(string(tc.typ), func(t *testing.T) {
			u := newT13Unit(t)
			in, reply := u.msg(t, u.sess, tc.typ, "req-1", "room-a", tc.target, tc.payload)
			if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
				t.Fatal(err)
			}
			c := <-u.hub.cmds
			if !tc.check(t, c) {
				t.Fatalf("command = %#v", c)
			}
		})
	}
}

// lobby.set with a payload of another type is a bug of the caller: internal, nothing submitted.
func TestLobbySetWrongPayloadIsInternal(t *testing.T) {
	u := newT13Unit(t)
	in, reply := u.msg(t, u.sess, "lobby.set", "req-1", "room-a", "", &protocol.PeerRename{DisplayName: "x"})
	if ce := codedOf(u.d.Dispatch(context.Background(), in, reply)); ce == nil || ce.Code != protocol.CodeInternal {
		t.Fatalf("err = %v", ce)
	}
	if len(u.hub.cmds) != 0 {
		t.Fatal("a command reached the hub")
	}
}

// A session that waits in a lobby is not a member: the dispatcher answers room.not_joined and asks no hub.
func TestLobbyCommandOfAWaiterIsNotJoined(t *testing.T) {
	u := newT13Unit(t)
	u.sess.SetMembership(roomMembership{room: "room-a", waiting: true})
	in, reply := u.msg(t, u.sess, "lobby.accept_all", "req-1", "room-a", "", &protocol.LobbyAcceptAll{})
	if ce := codedOf(u.d.Dispatch(context.Background(), in, reply)); ce == nil || ce.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("err = %v", ce)
	}
	if len(u.hub.cmds) != 0 {
		t.Fatal("a command reached the hub")
	}
}

// The JoinCmd carries Released, which clears the pointer of a session that still WAITS in that room, and only
// that one: a pointer that moved on (the session joined, or went elsewhere) stays.
func TestLobbyJoinCommandReleasesAWaitingPointerOnly(t *testing.T) {
	u := newT10Unit(t)
	if err := u.d.Dispatch(context.Background(), u.in, u.reply); err != nil {
		t.Fatal(err)
	}
	cmd := <-u.hub.joins
	if cmd.Released == nil {
		t.Fatal("the join command has no Released hook")
	}
	for _, tc := range []struct {
		name    string
		pointer Membership
		cleared bool
	}{
		{"waiting here", roomMembership{room: "room-a", waiting: true}, true},
		{"a member here", roomMembership{room: "room-a"}, false},
		{"waiting elsewhere", roomMembership{room: "room-b", waiting: true}, false},
		{"no pointer", nil, true},
	} {
		u.sess.SetMembership(tc.pointer)
		cmd.Released()
		if got := u.sess.Membership() == nil; got != tc.cleared {
			t.Errorf("%s: pointer cleared = %v, want %v", tc.name, got, tc.cleared)
		}
	}
}
