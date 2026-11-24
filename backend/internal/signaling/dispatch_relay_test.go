package signaling

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Tests of the generic member path (dispatch_member.go) and of the relays that use it first
// (dispatch_relay.go), P2-T13. Names of helpers carry the t13 prefix.

// ---- end to end: real WebSocket clients, the real router, a real room manager ----

type t13Rooms struct {
	*t07Rooms
	disp atomic.Pointer[HubDispatcher]
}

func (r *t13Rooms) SessionEnded(s *Session) {
	r.t07Rooms.SessionEnded(s)
	if d := r.disp.Load(); d != nil {
		d.Leave(s, protocol.LeaveLeft)
	}
}

type t13 struct {
	*t09
	mgr  room.RoomManager
	disp *HubDispatcher
}

func newT13(t *testing.T) *t13 {
	t.Helper()
	pol, err := auth.NewAccessPolicy(t10Open())
	if err != nil {
		t.Fatal(err)
	}
	kr, err := auth.NewKeyring(t10Secret)
	if err != nil {
		t.Fatal(err)
	}
	tokens, err := auth.NewServiceTokens(kr)
	if err != nil {
		t.Fatal(err)
	}
	x := &t13{}
	ctx, cancel := context.WithCancel(context.Background())
	rooms := &t13Rooms{t07Rooms: &t07Rooms{}}
	install := func(o *Options) {
		x.mgr = room.NewManager(ctx, room.Deps{Clock: o.Clock, Tokens: tokens, Logger: o.Logger}, room.Config{IdleTTL: 48 * time.Hour})
		d, err := NewHubDispatcher(ctx, HubDispatcherOptions{
			Rooms: x.mgr, Policy: func() *auth.AccessPolicy { return pol },
			Limits: func() room.RoomLimits { return room.RoomLimits{MaxParticipants: 8} },
			Clock:  o.Clock, Logger: o.Logger,
		})
		if err != nil {
			t.Fatal(err)
		}
		x.disp = d
		rooms.disp.Store(d)
		rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: d, Clock: o.Clock, Logger: o.Logger, ICE: o.Welcome})
		if err != nil {
			t.Fatal(err)
		}
		o.Router, o.Rooms = rt, rooms
		x.t09 = &t09{disp: &t09Disp{}, rt: rt}
	}
	env := newT07(t, install)
	env.rooms = rooms.t07Rooms // the t09 helpers (drop, resume) count on it
	x.t07Env = env
	t.Cleanup(func() { // runs before the handler's own cleanup
		x.disp.Close()
		sctx, c := context.WithTimeout(context.Background(), 20*time.Second)
		defer c()
		done := make(chan struct{})
		go func() { _ = x.mgr.Shutdown(sctx, "test cleanup"); close(done) }()
		for stop := false; !stop; {
			select {
			case <-done:
				stop = true
			case <-time.After(5 * time.Millisecond):
				env.clk.Advance(time.Second)
			}
		}
		cancel()
	})
	return x
}

// room joins n clients to a room and drains what the joins pushed, so that a test can assert silence.
func (x *t13) room(roomID string, names ...string) []*t09Client {
	x.t.Helper()
	cs := make([]*t09Client, len(names))
	for i, n := range names {
		cs[i] = x.dial()
		cs[i].join(roomID, n)
		cs[i].recvType("room.joined")
	}
	for _, c := range cs {
		c.sync()
	}
	return cs
}

func t13Offer() protocol.WebRTCOffer {
	return protocol.WebRTCOffer{Gen: 1, SDP: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n", Transceivers: map[string]protocol.TransceiverRole{"0": protocol.TransceiverMic}}
}

// recvSessionError reads frames until the session.error that refers to refID.
func (cl *t09Client) recvSessionError(refID string) protocol.SessionError {
	cl.t.Helper()
	for range 40 {
		env := cl.recv()
		if env.Type != "session.error" {
			continue
		}
		if se := t09SessionError(cl.t, env); se.RefID == refID {
			return se
		}
	}
	cl.t.Fatalf("no session.error for %s", refID)
	return protocol.SessionError{}
}

func TestRelayOverWebSocketReachesTheTargetOnly(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	off := t13Offer()
	id := a.send("webrtc.offer", "room-a", b.w.PeerID, off)
	env := b.recvType("webrtc.offer")
	if env.ID != id || env.SenderID != a.w.PeerID || env.TargetPeerID != b.w.PeerID || env.RoomID != "room-a" || env.AckOf != "" {
		t.Fatalf("copy = %+v", env)
	}
	if got := jtDecode[protocol.WebRTCOffer](t, env.Payload); got.SDP != off.SDP || got.Gen != 1 {
		t.Fatalf("payload = %+v", got)
	}
	a.requireQuiet() // an event: no answer
	c.requireQuiet()
	// the id the client chose is the dedupe key: the same event again is dropped, not delivered twice
	_, frame := a.frame("webrtc.ice", "room-a", b.w.PeerID, protocol.WebRTCIce{Gen: 1, Candidate: "c1"})
	a.write(frame)
	a.write(frame)
	b.recvType("webrtc.ice")
	b.requireQuiet()
}

// A target in another room is peer.not_found, as a session.error for an event and as an ack for a request
// (R11); the other room hears nothing.
func TestCrossRoomOverWebSocket(t *testing.T) {
	x := newT13(t)
	a := x.room("room-a", "Alice")[0]
	xe := x.room("room-b", "Xenia")[0]

	id := a.send("webrtc.ice", "room-a", xe.w.PeerID, protocol.WebRTCIce{Gen: 1, Candidate: "c"})
	// the failure of an event comes from the goroutine that waited for the hub: after it, not before the next frame
	if se := a.recvSessionError(id); se.Code != protocol.CodePeerNotFound || se.RefType != "webrtc.ice" {
		t.Fatalf("session.error = %+v", se)
	}

	body := protocol.ChatBody{MsgID: t13MsgID, Text: "hello", Kind: protocol.ChatKindText}
	raw, _ := json.Marshal(body)
	id = a.send("chat.relay", "room-a", xe.w.PeerID, protocol.ChatRelay{Body: raw})
	a.wantFailure(id, protocol.CodePeerNotFound)
	xe.requireQuiet()
}

const t13MsgID = "01893333-0000-7000-8000-00000000abcd"

// A message for the room that the session has just left is never delivered there: once the pointer has
// moved the router and the dispatcher refuse it, and before that the old hub knows the member is gone.
func TestRelayToTheRoomJustLeftIsRefused(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	// alice moves to room-b (the join leaves room-a first)
	a.join("room-b", "Alice")
	a.recvType("room.joined")
	id := a.send("webrtc.ice", "room-a", b.w.PeerID, protocol.WebRTCIce{Gen: 1, Candidate: "c"})
	if se := a.recvSessionError(id); se.Code != protocol.CodeRoomMismatch {
		t.Fatalf("session.error = %+v, want room.mismatch", se)
	}
	b.recvType("room.peer.left")
	b.recvType("room.peer.updated") // the host moved away: Bob is elected (P2-T12)
	b.recvType("room.updated")
	b.requireQuiet()
}

// The answer of a request comes after the push it caused, and a retry of the same id after a resume is
// answered from the cache: one push, one execution.
func TestRenameOverWebSocketPushBeforeAckAndRetryAfterResume(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	id, frame := a.frame("peer.rename", "room-a", "", protocol.PeerRename{DisplayName: "Alicia"})
	a.write(frame)
	push := a.recv()
	if push.Type != "room.peer.updated" {
		t.Fatalf("first frame = %s, want the push before the ack", push.Type)
	}
	if up := jtDecode[protocol.RoomPeerUpdated](t, push.Payload); up.PeerID != a.w.PeerID || up.Changes.DisplayName == nil || *up.Changes.DisplayName != "Alicia" {
		t.Fatalf("push = %+v", up)
	}
	first := a.recv()
	if first.AckOf != id || !t09Ack(t, first).OK {
		t.Fatalf("ack = %+v", first)
	}
	if got := jtDecode[protocol.RoomPeerUpdated](t, b.recvType("room.peer.updated").Payload); got.PeerID != a.w.PeerID {
		t.Fatalf("bob got %+v", got)
	}

	x.drop(a)
	a2 := x.resume(a.w.ResumeToken)
	a2.write(frame) // the client never saw the ack
	again := a2.recv()
	if again.AckOf != id || again.Type != "ack" || string(again.Payload) != string(first.Payload) {
		t.Fatalf("the retry got %s %s, want the cached %s", again.Type, again.Payload, first.Payload)
	}
	a2.requireQuiet()
	b.requireQuiet() // not executed twice: no second push
	if mi, ok := x.mgr.Member("room-a", room.PeerID(a.w.PeerID)); !ok || mi.Name != "Alicia" {
		t.Fatalf("member = %+v", mi)
	}
}

func TestPeerStatusOverWebSocketReachesEveryoneIncludingTheSender(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	hand := true
	a.send("peer.status", "room-a", "", protocol.PeerStatus{Media: protocol.PeerMediaPatch{Hand: &hand}})
	for _, c := range cs {
		up := jtDecode[protocol.RoomPeerUpdated](t, c.recvType("room.peer.updated").Payload)
		if up.PeerID != a.w.PeerID || up.Changes.Media == nil || up.Changes.Media.Hand == nil || !*up.Changes.Media.Hand {
			t.Fatalf("update = %+v", up)
		}
	}
	a.requireQuiet()
	b.requireQuiet()
}

func TestChatRelayOverWebSocketAnswersWithTheDeliveredCount(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	raw, _ := json.Marshal(protocol.ChatBody{MsgID: t13MsgID, Text: "hi", Kind: protocol.ChatKindText})
	id := a.send("chat.relay", "room-a", b.w.PeerID, protocol.ChatRelay{Body: raw})
	ack := a.recvAck(id)
	var res protocol.ChatRelayResult
	if !ack.OK || json.Unmarshal(ack.Result, &res) != nil || res.Delivered != 1 {
		t.Fatalf("ack = %+v %s", ack, ack.Result)
	}
	env := b.recvType("chat.relay")
	if env.SenderID != a.w.PeerID || env.TargetPeerID != b.w.PeerID {
		t.Fatalf("copy = %+v", env)
	}
	c.requireQuiet()
	// a private message without a target is refused with a code of the registry
	raw, _ = json.Marshal(protocol.ChatBody{MsgID: t13MsgID, Text: "psst", Kind: protocol.ChatKindText, Private: true})
	id = a.send("chat.relay", "room-a", "", protocol.ChatRelay{Body: raw, Recipients: []string{b.w.PeerID, c.w.PeerID}})
	a.wantFailure(id, protocol.CodeProtocolInvalidPayload)
	b.requireQuiet()
	c.requireQuiet()
}

func TestRelayRoomEmojiOverWebSocket(t *testing.T) {
	x := newT13(t)
	cs := x.room("room-a", "Alice", "Bob")
	cs[0].send("chat.room_emoji", "room-a", "", protocol.ChatRoomEmoji{Emoji: "\U0001F389"})
	for _, c := range cs {
		env := c.recvType("chat.room_emoji")
		if env.SenderID != cs[0].w.PeerID || jtDecode[protocol.ChatRoomEmoji](t, env.Payload).Emoji != "\U0001F389" {
			t.Fatalf("emoji = %+v", env)
		}
	}
}

// t13Settled waits until the request is completed AND the goroutine that completed it has finished: Reply.claim
// sets Done before the frame is queued, so Done alone says nothing about the frames. Close waits for that goroutine.
func t13Settled(t *testing.T, u *t13Unit, reply *Reply) {
	t.Helper()
	t07Eventually(t, "the request is completed", reply.Done)
	u.d.Close()
}

// ---- unit: a fake hub decides when and how the hub answers ----

type t13Hub struct {
	done chan struct{}
	cmds chan room.Command
	busy atomic.Bool
	// full: the inbox is full, and Submit waits for the context of the caller like the real hub does.
	full atomic.Bool
}

func (*t13Hub) ID() room.RoomID { return "room-a" }
func (h *t13Hub) Submit(ctx context.Context, c room.Command) error {
	if h.busy.Load() {
		return fmt.Errorf("%w: %w", room.ErrHubBusy, context.DeadlineExceeded)
	}
	if h.full.Load() {
		select {
		case <-ctx.Done():
			return fmt.Errorf("%w: %w", room.ErrHubBusy, ctx.Err())
		case <-h.done:
			return room.ErrHubClosed
		}
	}
	h.cmds <- c
	return nil
}
func (h *t13Hub) TrySubmit(c room.Command) error { return h.Submit(context.Background(), c) }
func (h *t13Hub) Done() <-chan struct{}          { return h.done }

type t13Mgr struct {
	room.RoomManager
	hub atomic.Pointer[t13Hub]
}

func (m *t13Mgr) Get(room.RoomID) (room.RoomHub, bool) {
	if h := m.hub.Load(); h != nil {
		return h, true
	}
	return nil, false
}

type t13Unit struct {
	clk  *room.FakeClock
	d    *HubDispatcher
	hub  *t13Hub
	mgr  *t13Mgr
	reg  *SessionRegistry
	rt   *MessageRouter
	sess *Session
	conn *t09Rec
}

func newT13Unit(t *testing.T) *t13Unit {
	t.Helper()
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	u := &t13Unit{clk: clk, hub: &t13Hub{done: make(chan struct{}), cmds: make(chan room.Command, 16)}, mgr: &t13Mgr{}, conn: &t09Rec{}, reg: NewSessionRegistry(clk)}
	u.mgr.hub.Store(u.hub)
	ctx, cancel := context.WithCancel(context.Background())
	pol, err := auth.NewAccessPolicy(config.AccessConfig{Default: config.AccessDefault{Mode: []string{"open"}}})
	if err != nil {
		t.Fatal(err)
	}
	u.d, err = NewHubDispatcher(ctx, HubDispatcherOptions{Rooms: u.mgr, Policy: func() *auth.AccessPolicy { return pol }, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { u.d.Close(); cancel() })
	if u.rt, err = NewMessageRouter(MessageRouterOptions{Dispatcher: u.d, Clock: clk}); err != nil {
		t.Fatal(err)
	}
	u.sess, _, err = u.reg.Create(auth.ConnectIdentity{}, netip.MustParseAddr("192.0.2.1"), u.conn, "")
	if err != nil {
		t.Fatal(err)
	}
	u.sess.SetMembership(roomMembership{room: "room-a"})
	return u
}

// msg builds the Inbound and the Reply of a message of the session, as the router does.
func (u *t13Unit) msg(t *testing.T, s *Session, typ protocol.MessageType, id, roomID, target string, payload protocol.Payload) (Inbound, *Reply) {
	t.Helper()
	spec, ok := protocol.Lookup(protocol.C2S, typ)
	if !ok {
		t.Fatalf("unknown type %s", typ)
	}
	r := &Reply{rt: u.rt, sess: s, pipe: pipeFrom(context.Background(), u.clk), id: id, typ: typ, request: spec.Class == protocol.ClassRequest, typed: spec.Responses}
	r.tracked.Store(true)
	return Inbound{Spec: spec, Env: protocol.Envelope{ID: id, Type: typ, RoomID: roomID, TargetPeerID: target, SenderID: s.PeerID()}, Payload: payload, Session: s, Conn: u.conn}, r
}

func (u *t13Unit) rename(t *testing.T) (Inbound, *Reply) {
	return u.msg(t, u.sess, "peer.rename", "req-1", "room-a", "", &protocol.PeerRename{DisplayName: "Alicia"})
}

func (u *t13Unit) status(t *testing.T) (Inbound, *Reply) {
	hand := true
	return u.msg(t, u.sess, "peer.status", "evt-1", "room-a", "", &protocol.PeerStatus{Media: protocol.PeerMediaPatch{Hand: &hand}})
}

func (u *t13Unit) taken(t *testing.T) room.RenameCmd {
	t.Helper()
	select {
	case c := <-u.hub.cmds:
		rc, ok := c.(room.RenameCmd)
		if !ok {
			t.Fatalf("the hub got %T", c)
		}
		return rc
	case <-time.After(5 * time.Second):
		t.Fatal("the hub got no command")
		return room.RenameCmd{}
	}
}

// What the room command carries: the session, the id of the envelope, a Remember bound to the Reply, and the
// payload fields the hub needs; the target is the envelope's.
func TestRelayMemberCommandCarriesTheRequest(t *testing.T) {
	u := newT13Unit(t)
	in, reply := u.rename(t)
	if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
		t.Fatal(err)
	}
	c := u.taken(t)
	if c.Session != room.SessionID(u.sess.ID()) || c.ID != "req-1" || c.DisplayName != "Alicia" || c.Reply == nil || c.Remember == nil {
		t.Fatalf("command = %+v", c.MemberCmd)
	}
	c.Remember([]byte("frame")) // the hub does it before it queues the answer
	if got, seen := u.sess.Dedupe().Lookup("req-1"); !seen || string(got) != "frame" {
		t.Fatalf("Remember did not reach the dedupe cache of the request: %q %v", got, seen)
	}
	// a target of the envelope reaches a relay
	in2, reply2 := u.msg(t, u.sess, "webrtc.ice", "evt-2", "room-a", "01895555-0000-7000-8000-000000000001", &protocol.WebRTCIce{Gen: 1, Candidate: "c"})
	if err := u.d.Dispatch(context.Background(), in2, reply2); err != nil {
		t.Fatal(err)
	}
	rc, ok := (<-u.hub.cmds).(room.RelayCmd)
	if !ok || rc.Target != "01895555-0000-7000-8000-000000000001" || rc.Type != "webrtc.ice" || rc.ID != "evt-2" {
		t.Fatalf("relay = %+v", rc)
	}
}

// The success answer is queued by the hub; the dispatcher completes the request without sending it again,
// unless the session has moved to another connection.
func TestRelayMemberAnswerKinds(t *testing.T) {
	ack := []byte(`{"id":"a","type":"ack","ackOf":"req-1","payload":{"ok":true}}`)
	t.Run("an ack is delivered by the hub", func(t *testing.T) {
		u := newT13Unit(t)
		in, reply := u.rename(t)
		if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
			t.Fatal(err)
		}
		c := u.taken(t)
		c.Remember(ack)
		c.Reply <- room.Reply[room.MemberResult]{Value: room.MemberResult{Type: "ack", Frame: ack, Conn: u.conn}}
		t13Settled(t, u, reply)
		if len(u.conn.got()) != 0 {
			t.Fatalf("the dispatcher sent a frame the hub had queued: %v", u.conn.got())
		}
		if got, _ := u.sess.Dedupe().Lookup("req-1"); string(got) != string(ack) {
			t.Fatal("the answer is not in the dedupe cache")
		}
	})
	t.Run("a session that moved to another connection gets the frame there", func(t *testing.T) {
		u := newT13Unit(t)
		a, b := &t09Rec{}, &t09Rec{}
		s, _ := t09ResumedSession(t, a, b)
		s.SetMembership(roomMembership{room: "room-a"})
		in, reply := u.msg(t, s, "peer.rename", "req-1", "room-a", "", &protocol.PeerRename{DisplayName: "Alicia"})
		if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
			t.Fatal(err)
		}
		c := u.taken(t)
		c.Reply <- room.Reply[room.MemberResult]{Value: room.MemberResult{Type: "ack", Frame: ack, Conn: a}} // the hub queued it on the old one
		t13Settled(t, u, reply)
		if len(a.got()) != 0 || len(b.got()) != 1 {
			t.Fatalf("old=%d new=%d frames", len(a.got()), len(b.got()))
		}
	})
	t.Run("a typed response", func(t *testing.T) {
		u := newT13Unit(t)
		in, reply := u.msg(t, u.sess, "peer.rename", "req-1", "room-a", "", &protocol.PeerRename{DisplayName: "x"})
		reply.typed = []protocol.MessageType{"room.denied"} // no member request has one yet: the Spec is the router's
		if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
			t.Fatal(err)
		}
		c := u.taken(t)
		c.Reply <- room.Reply[room.MemberResult]{Value: room.MemberResult{Type: "room.denied", Frame: []byte("{}"), Conn: u.conn}}
		t13Settled(t, u, reply)
		if len(u.conn.got()) != 0 {
			t.Fatal("sent twice")
		}
	})
	t.Run("a failure of the hub is the ack of the request", func(t *testing.T) {
		u := newT13Unit(t)
		in, reply := u.rename(t)
		if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
			t.Fatal(err)
		}
		c := u.taken(t)
		c.Reply <- room.Reply[room.MemberResult]{Err: &protocol.ErrorBody{Code: protocol.CodePeerNameLocked, Message: "m"}}
		t13Settled(t, u, reply)
		got := u.conn.got()
		if len(got) != 1 || got[0].AckOf != "req-1" || got[0].Type != "ack" || t09Ack(t, got[0]).Error.Code != protocol.CodePeerNameLocked {
			t.Fatalf("frames = %+v", got)
		}
	})
	t.Run("a request whose handler queued nothing still gets its one ack", func(t *testing.T) {
		u := newT13Unit(t)
		in, reply := u.rename(t)
		if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
			t.Fatal(err)
		}
		c := u.taken(t)
		c.Reply <- room.Reply[room.MemberResult]{}
		t13Settled(t, u, reply)
		if got := u.conn.got(); len(got) != 1 || !t09Ack(t, got[0]).OK {
			t.Fatalf("frames = %+v", got)
		}
	})
	t.Run("an event that succeeds sends nothing; one that fails is a session.error", func(t *testing.T) {
		u := newT13Unit(t)
		in, reply := u.status(t)
		if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
			t.Fatal(err)
		}
		(<-u.hub.cmds).(room.PeerStatusCmd).Reply <- room.Reply[room.MemberResult]{}
		in2, reply2 := u.msg(t, u.sess, "peer.status", "evt-2", "room-a", "", &protocol.PeerStatus{})
		if err := u.d.Dispatch(context.Background(), in2, reply2); err != nil {
			t.Fatal(err)
		}
		(<-u.hub.cmds).(room.PeerStatusCmd).Reply <- room.Reply[room.MemberResult]{Err: &protocol.ErrorBody{Code: protocol.CodeRoomNotJoined, Message: "m"}}
		t07Eventually(t, "the failure is reported", func() bool { return len(u.conn.got()) == 1 })
		if se := t09SessionError(t, u.conn.got()[0]); se.Code != protocol.CodeRoomNotJoined || se.RefID != "evt-2" {
			t.Fatalf("session.error = %+v", se)
		}
	})
}

// Exactly one terminal call: whatever happens after the first answer has no effect.
func TestRelayMemberOneTerminalAnswer(t *testing.T) {
	u := newT13Unit(t)
	in, reply := u.rename(t)
	if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
		t.Fatal(err)
	}
	c := u.taken(t)
	c.Reply <- room.Reply[room.MemberResult]{Err: &protocol.ErrorBody{Code: protocol.CodeAuthForbidden, Message: "m"}}
	t13Settled(t, u, reply)
	reply.OK(nil)
	reply.Err(errors.New("late"))
	reply.DeliveredAck([]byte("x"), u.conn)
	if got := u.conn.got(); len(got) != 1 {
		t.Fatalf("%d frames, want the one failure", len(got))
	}
}

// A hub whose inbox stays full for the submit budget answers server.busy through the router, which
// forgets the id; nothing is left running behind it.
func TestRelayMemberSubmitToABusyHub(t *testing.T) {
	u := newT13Unit(t)
	u.hub.busy.Store(true)
	in, reply := u.rename(t)
	err := u.d.Dispatch(context.Background(), in, reply)
	if !errors.Is(err, room.ErrHubBusy) {
		t.Fatalf("err = %v", err)
	}
	if reply.Done() || len(u.hub.cmds) != 0 {
		t.Fatal("a refused submit must leave the reply to the router")
	}
	body, _ := dispatchBody(err)
	if body.Code != protocol.CodeServerBusy {
		t.Fatalf("code = %s", body.Code)
	}
	u.d.Close() // returns: the failed submit left no goroutine in the wait group
}

func TestRelayMemberSessionState(t *testing.T) {
	cases := []struct {
		name   string
		setup  func(u *t13Unit)
		roomID string
		want   protocol.ErrorCode
	}{
		{"no room", func(u *t13Unit) { u.sess.SetMembership(nil) }, "room-a", protocol.CodeRoomNotJoined},
		{"in the lobby", func(u *t13Unit) { u.sess.SetMembership(roomMembership{room: "room-a", waiting: true}) }, "room-a", protocol.CodeRoomNotJoined},
		{"another room than the envelope names", func(*t13Unit) {}, "room-b", protocol.CodeRoomMismatch},
		{"the room is gone", func(u *t13Unit) { u.mgr.hub.Store(nil) }, "room-a", protocol.CodeRoomNotJoined},
		{"the session is over", func(u *t13Unit) { u.reg.End(u.sess) }, "room-a", protocol.CodeProtocolNotReady},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			u := newT13Unit(t)
			tc.setup(u)
			in, reply := u.msg(t, u.sess, "peer.rename", "req-1", tc.roomID, "", &protocol.PeerRename{DisplayName: "x"})
			err := u.d.Dispatch(context.Background(), in, reply)
			if ce := codedOf(err); ce == nil || ce.Code != tc.want {
				t.Fatalf("err = %v, want %s", err, tc.want)
			}
			if len(u.hub.cmds) != 0 || reply.Done() {
				t.Fatal("the hub was asked, or the reply used, for a message that was refused")
			}
		})
	}
}

func TestRelayMemberOnAClosedDispatcher(t *testing.T) {
	t.Run("closed before the submit", func(t *testing.T) {
		u := newT13Unit(t)
		u.d.mu.Lock()
		u.d.closed = true // Close has begun: checked under the lock before the first Submit
		u.d.mu.Unlock()
		in, reply := u.rename(t)
		if err := u.d.Dispatch(context.Background(), in, reply); !errors.Is(err, room.ErrServerDraining) {
			t.Fatalf("err = %v", err)
		}
		if len(u.hub.cmds) != 0 || reply.Done() {
			t.Fatal("the hub got a command after Close began")
		}
	})
	t.Run("closed while the hub holds the command", func(t *testing.T) {
		u := newT13Unit(t)
		in, reply := u.rename(t)
		if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
			t.Fatal(err)
		}
		c := u.taken(t)
		u.d.Close() // waits for the goroutine of the wait, which must end without answering
		if reply.Done() || len(u.conn.got()) != 0 {
			t.Fatalf("Close answered the request: done=%v frames=%d", reply.Done(), len(u.conn.got()))
		}
		c.Reply <- room.Reply[room.MemberResult]{Value: room.MemberResult{Type: "ack", Frame: []byte("x"), Conn: u.conn}}
		if reply.Done() || len(u.conn.got()) != 0 {
			t.Fatal("a late answer of the hub was delivered by a closed dispatcher")
		}
	})
	t.Run("the hub answered just before it was closed", func(t *testing.T) {
		u := newT13Unit(t)
		in, reply := u.rename(t)
		if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
			t.Fatal(err)
		}
		c := u.taken(t)
		c.Reply <- room.Reply[room.MemberResult]{Err: &protocol.ErrorBody{Code: protocol.CodeAuthForbidden, Message: "m"}}
		t13Settled(t, u, reply)
		u.d.Close()
		if len(u.conn.got()) != 1 {
			t.Fatalf("frames = %d", len(u.conn.got()))
		}
	})
}

// A hub that ends without answering is a server.shutting_down for the request.
func TestRelayMemberHubEndsWithoutAnswering(t *testing.T) {
	u := newT13Unit(t)
	in, reply := u.rename(t)
	if err := u.d.Dispatch(context.Background(), in, reply); err != nil {
		t.Fatal(err)
	}
	u.taken(t)
	close(u.hub.done)
	t13Settled(t, u, reply)
	got := u.conn.got()
	if len(got) != 1 || t09Ack(t, got[0]).Error.Code != protocol.CodeServerShuttingDown {
		t.Fatalf("frames = %+v", got)
	}
}

// The submit budget (250 ms on the injected clock, the context the router hands to Dispatch) bounds the
// wait for room in the inbox of the hub: a full inbox is server.busy, and Dispatch does not wait for ever.
func TestRelayMemberSubmitBudgetBoundsTheWaitForTheInbox(t *testing.T) {
	u := newT13Unit(t)
	u.hub.full.Store(true)
	in, reply := u.rename(t)
	sub, stop := u.d.submitContext(context.Background()) // what the router builds: 250 ms on the clock
	defer stop()
	errc := make(chan error, 1)
	go func() { errc <- u.d.Dispatch(sub, in, reply) }()
	u.clk.Advance(SubmitTimeout) // the budget timer was armed by submitContext, before Dispatch
	select {
	case err := <-errc:
		if !errors.Is(err, room.ErrHubBusy) {
			t.Fatalf("err = %v", err)
		}
		if body, _ := dispatchBody(err); body.Code != protocol.CodeServerBusy {
			t.Fatalf("code = %s", body.Code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the budget of the submit does not bound the member path")
	}
	if reply.Done() {
		t.Fatal("a refused submit leaves the reply to the router")
	}
}
