package signaling

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Tests of the HubDispatcher (P2-T10): the real handler, real WebSocket clients over httptest, the real
// MessageRouter and a real room.RoomManager on the fake clock. Names carry the t10 prefix.

const t10Secret = "0123456789abcdef0123456789abcdef"

// t10Rooms is the RoomPort of the tests: the end of a session removes its membership, as the
// adapter of cmd/server will (P2-T14/P2-T26).
type t10Rooms struct {
	*t07Rooms
	disp atomic.Pointer[HubDispatcher]
}

func (r *t10Rooms) SessionEnded(s *Session) {
	r.t07Rooms.SessionEnded(s)
	if d := r.disp.Load(); d != nil {
		d.Leave(s, protocol.LeaveLeft)
	}
}

type t10 struct {
	*t09
	mgr    room.RoomManager
	disp   *HubDispatcher
	tokens *auth.ServiceTokens
}

func newT10(t *testing.T, access config.AccessConfig) *t10 {
	t.Helper()
	pol, err := auth.NewAccessPolicy(access)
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
	x := &t10{tokens: tokens}
	ctx, cancel := context.WithCancel(context.Background())
	rooms := &t10Rooms{t07Rooms: &t07Rooms{}}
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

func t10Open() config.AccessConfig {
	return config.AccessConfig{Default: config.AccessDefault{Mode: []string{"open"}}}
}

// t10JoinPayload is a valid room.join payload.
func t10JoinPayload(name string, n int) protocol.RoomJoin {
	return protocol.RoomJoin{
		DisplayName: name, ClientUUID: fmt.Sprintf("11111111-2222-4333-8444-%012d", n),
		Media: protocol.PeerMedia{HasAudio: true},
	}
}

// join sends room.join and returns its id.
func (cl *t09Client) join(roomID, name string) string {
	cl.t.Helper()
	cl.n++
	return cl.send("room.join", roomID, "", t10JoinPayload(name, cl.n))
}

// recvType reads frames until one has the type (and fails after 40 others).
func (cl *t09Client) recvType(typ protocol.MessageType) protocol.Envelope {
	cl.t.Helper()
	var seen []string
	for range 40 {
		env := cl.recv()
		if env.Type == typ {
			return env
		}
		seen = append(seen, string(env.Type))
	}
	cl.t.Fatalf("no %s among %v", typ, seen)
	return protocol.Envelope{}
}

func (x *t10) member(cl *t09Client) (string, bool) {
	m := cl.sess().Membership()
	if m == nil {
		return "", false
	}
	return m.RoomID(), m.Waiting()
}

func TestJoinOverWebSocketAndLeave(t *testing.T) {
	x := newT10(t, t10Open())
	a, b := x.dial(), x.dial()

	idA := a.join("room-a", "Alice")
	env := a.recvType("room.joined")
	if env.AckOf != idA || env.RoomID != "room-a" {
		t.Fatalf("room.joined = %+v", env)
	}
	ja := jtJoined(t, env)
	if ja.Self.Role != protocol.RoleHost || len(ja.Peers) != 0 || ja.APIToken.APIToken == "" {
		t.Fatalf("snapshot = %+v", ja)
	}
	if r, w := x.member(a); r != "room-a" || w {
		t.Fatalf("membership = %q waiting=%v", r, w)
	}
	if !x.mgr.IsMember("room-a", room.SessionID(a.w.SessionID)) {
		t.Fatal("not a member in the hub")
	}

	idB := b.join("room-a", "Bob")
	envB := b.recvType("room.joined")
	jb := jtJoined(t, envB)
	if envB.AckOf != idB || len(jb.Peers) != 1 || jb.Peers[0].PeerID != a.w.PeerID || jb.Self.PeerID != b.w.PeerID {
		t.Fatalf("bob snapshot = %+v ackOf=%q", jb, envB.AckOf)
	}
	pj := jtDecode[protocol.RoomPeerJoined](t, a.recvType("room.peer.joined").Payload)
	if pj.Peer.PeerID != b.w.PeerID || pj.Peer.DisplayName != "Bob" {
		t.Fatalf("peer.joined = %+v", pj)
	}

	// room.leave: ack, room.peer.left{left} to the other, membership cleared
	idL := b.send("room.leave", "room-a", "", protocol.RoomLeave{})
	if ack := b.recvAck(idL); !ack.OK {
		t.Fatalf("leave ack = %+v", ack)
	}
	pl := jtDecode[protocol.RoomPeerLeft](t, a.recvType("room.peer.left").Payload)
	if pl.PeerID != b.w.PeerID || pl.Reason != protocol.LeaveLeft {
		t.Fatalf("peer.left = %+v", pl)
	}
	if _, ok := x.member(b); ok {
		t.Fatal("the membership pointer survived the leave")
	}
	if x.mgr.IsMember("room-a", room.SessionID(b.w.SessionID)) || x.mgr.MemberCount("room-a") != 1 {
		t.Fatal("still a member in the hub")
	}
}

func jtJoined(t *testing.T, env protocol.Envelope) protocol.RoomJoined {
	t.Helper()
	if env.Type != "room.joined" {
		t.Fatalf("type = %s", env.Type)
	}
	var j protocol.RoomJoined
	if err := json.Unmarshal(env.Payload, &j); err != nil {
		t.Fatal(err)
	}
	if err := j.Validate(protocol.NewValidator()); err != nil {
		t.Fatalf("room.joined does not validate: %v", err)
	}
	return j
}

func jtDecode[T any](t *testing.T, raw json.RawMessage) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// The response of a join is remembered like any other: a retry of the same id gets it again and
// does not join twice.
func TestJoinRetryGetsTheCachedResponse(t *testing.T) {
	x := newT10(t, t10Open())
	a := x.dial()
	id, frame := a.frame("room.join", "room-a", "", t10JoinPayload("Alice", 1))
	a.write(frame)
	first := a.recvType("room.joined")
	if first.AckOf != id {
		t.Fatalf("ackOf = %q", first.AckOf)
	}
	a.write(frame) // same id
	again := a.recvType("room.joined")
	if again.ID != first.ID || again.AckOf != id || string(again.Payload) != string(first.Payload) {
		t.Fatalf("the retry got a different response: %+v", again)
	}
	if x.mgr.MemberCount("room-a") != 1 {
		t.Fatalf("members = %d", x.mgr.MemberCount("room-a"))
	}
}

func TestJoinErrorsAreAcks(t *testing.T) {
	x := newT10(t, t10Open())
	a, b := x.dial(), x.dial()
	a.join("room-a", "Alice")
	a.recvType("room.joined")

	// the same session again: room.already_joined
	id := a.join("room-a", "Alice")
	a.wantFailure(id, protocol.CodeRoomAlreadyJoined)
	// another session with the same name: room.name_taken, nothing changes
	id = b.join("room-a", "ALICE")
	b.wantFailure(id, protocol.CodeRoomNameTaken)
	if _, ok := x.member(b); ok || x.mgr.MemberCount("room-a") != 1 {
		t.Fatal("a refused join left a trace")
	}
	// and the session can still join with another name
	b.join("room-a", "Bob")
	b.recvType("room.joined")
}

func TestJoinDeniedIsATypedResponseAndCreatesNoRoom(t *testing.T) {
	x := newT10(t, config.AccessConfig{HostProtected: true, Default: config.AccessDefault{Mode: []string{"open"}}})
	a := x.dial()
	id := a.join("brand-new", "Alice")
	env := a.recvType("room.denied")
	if env.AckOf != id {
		t.Fatalf("ackOf = %q", env.AckOf)
	}
	d := jtDecode[protocol.RoomDenied](t, env.Payload)
	if d.Reason != protocol.DenyUnauthorized || d.Detail != auth.DenyDetailLoginRequired || d.LoginURL != auth.LoginURL {
		t.Fatalf("denied = %+v", d)
	}
	if _, found := x.mgr.Get("brand-new"); found {
		t.Fatal("a room was created only to refuse its first joiner")
	}
	if _, ok := x.member(a); ok {
		t.Fatal("membership after a denial")
	}
	// the denial is cached like every response
	a.sync()
}

func TestJoinBreakoutIdIsNeverCreatedForAClient(t *testing.T) {
	x := newT10(t, t10Open())
	a := x.dial()
	id := a.join("room-a~b1-0123456789ab", "Alice")
	env := a.recvType("room.denied")
	d := jtDecode[protocol.RoomDenied](t, env.Payload)
	if env.AckOf != id || d.Reason != protocol.DenyUnauthorized || d.Detail != "breakout_ticket" {
		t.Fatalf("denied = %+v ackOf=%q", d, env.AckOf)
	}
	if _, found := x.mgr.Get("room-a~b1-0123456789ab"); found {
		t.Fatal("a client created a breakout room")
	}
	if rooms, err := x.mgr.Snapshot(context.Background()); err != nil || len(rooms) != 0 {
		t.Fatalf("rooms = %+v err=%v", rooms, err)
	}
}

func TestMoveAtomic(t *testing.T) {
	x := newT10(t, t10Open())
	obs, a := x.dial(), x.dial()
	obs.join("room-x", "Observer")
	obs.recvType("room.joined")
	a.join("room-x", "Alice")
	a.recvType("room.joined")
	obs.recvType("room.peer.joined")

	// a join of another room moves the session: it leaves the first room as part of the join
	id := a.join("room-y", "Alice")
	env := a.recvType("room.joined")
	if env.AckOf != id || env.RoomID != "room-y" {
		t.Fatalf("room.joined = %+v", env)
	}
	pl := jtDecode[protocol.RoomPeerLeft](t, obs.recvType("room.peer.left").Payload)
	if pl.PeerID != a.w.PeerID || pl.Reason != protocol.LeaveMoved {
		t.Fatalf("peer.left = %+v, want reason moved", pl)
	}
	sid := room.SessionID(a.w.SessionID)
	if x.mgr.IsMember("room-x", sid) || !x.mgr.IsMember("room-y", sid) {
		t.Fatal("after the move the session must be in room-y only")
	}
	if r, _ := x.member(a); r != "room-y" {
		t.Fatalf("membership = %q", r)
	}
}

// The first half of the move cannot be undone: a join that is then refused leaves the session in
// no room (documented), and never in both.
func TestMoveAtomicRefusedJoinLeavesNoRoom(t *testing.T) {
	x := newT10(t, config.AccessConfig{
		Default: config.AccessDefault{Mode: []string{"open"}},
		Rules:   []config.AccessRule{{Match: "vip-*", Mode: []string{"jwt"}}},
	})
	obs, a := x.dial(), x.dial()
	obs.join("room-x", "Observer")
	obs.recvType("room.joined")
	a.join("room-x", "Alice")
	a.recvType("room.joined")
	obs.recvType("room.peer.joined")

	id := a.join("vip-room", "Alice")
	env := a.recvType("room.denied")
	if env.AckOf != id {
		t.Fatalf("ackOf = %q", env.AckOf)
	}
	if pl := jtDecode[protocol.RoomPeerLeft](t, obs.recvType("room.peer.left").Payload); pl.Reason != protocol.LeaveMoved {
		t.Fatalf("peer.left = %+v", pl)
	}
	sid := room.SessionID(a.w.SessionID)
	if x.mgr.IsMember("room-x", sid) || x.mgr.IsMember("vip-room", sid) {
		t.Fatal("the session is a member somewhere")
	}
	if _, ok := x.member(a); ok {
		t.Fatal("the membership pointer is stale")
	}
	// it can join again
	a.join("room-x", "Alice")
	a.recvType("room.joined")
}

// Two joins sent back to back are executed in order, never overlapping: the session ends up in
// the room of the second one and was a member of the first only in between.
func TestMoveAtomicBackToBackJoinsAreSerialised(t *testing.T) {
	x := newT10(t, t10Open())
	obs, a := x.dial(), x.dial()
	obs.join("room-x", "Observer")
	obs.recvType("room.joined")

	idX := a.join("room-x", "Alice")
	idY := a.join("room-y", "Alice")
	idZ := a.join("room-z", "Alice")
	// the three answers come in the order the joins were sent
	var got []string
	for len(got) < 3 {
		env := a.recvType("room.joined")
		switch env.AckOf {
		case idX, idY, idZ:
			got = append(got, env.RoomID)
		default:
			t.Fatalf("unexpected ackOf %q", env.AckOf)
		}
	}
	if strings.Join(got, ",") != "room-x,room-y,room-z" {
		t.Fatalf("answers = %v", got)
	}
	sid := room.SessionID(a.w.SessionID)
	if x.mgr.IsMember("room-x", sid) || x.mgr.IsMember("room-y", sid) || !x.mgr.IsMember("room-z", sid) {
		t.Fatal("the session must end up in room-z only")
	}
	if r, _ := x.member(a); r != "room-z" {
		t.Fatalf("membership = %q", r)
	}
	// the observer of room-x saw the join and the move of Alice, in that order
	var seq []string
	for len(seq) < 2 {
		env := obs.recv()
		switch env.Type {
		case "room.peer.joined":
			seq = append(seq, "joined")
		case "room.peer.left":
			seq = append(seq, string(jtDecode[protocol.RoomPeerLeft](t, env.Payload).Reason))
		}
	}
	if strings.Join(seq, ",") != "joined,moved" {
		t.Fatalf("observer saw %v", seq)
	}
}

// The router must find the membership as soon as the client can see the answer: the hub points the
// session at its room before it queues the frame.
func TestJoinMembershipIsSetBeforeTheClientSeesTheAnswer(t *testing.T) {
	x := newT10(t, t10Open())
	for i := range 10 {
		a := x.dial()
		for j := range 2 { // within the burst of the per-type rate limits
			name := fmt.Sprintf("room-%d-%d", i, j)
			a.join(name, "Alice")
			a.recvType("room.joined")
			id := a.send("room.leave", name, "", protocol.RoomLeave{}) // needs the membership
			if ack := a.recvAck(id); !ack.OK {
				t.Fatalf("room %s: leave right after the answer: %+v", name, ack.Error)
			}
		}
	}
}

func TestDispatchRefusesTypesThatHaveNoHubHandlerYet(t *testing.T) {
	// Every C2S type that reaches the dispatcher has a case since P2-T19; a type that has none is refused with
	// server.unavailable (the router never routes the session.* types here, so this calls the dispatcher itself).
	x := newT10(t, t10Open())
	err := x.disp.Dispatch(context.Background(), Inbound{Env: protocol.Envelope{Type: "session.ping"}}, nil)
	var ce *protocol.CodedError
	if !errors.As(err, &ce) || ce.Code != protocol.CodeServerUnavailable || ce.Message == "" || strings.Contains(ce.Message, "session.ping") {
		t.Fatalf("err = %v", err)
	}
}

// The end of a session removes its membership: the building block the RoomPort adapter of
// cmd/server uses.
func TestLeaveWhenTheSessionEnds(t *testing.T) {
	x := newT10(t, t10Open())
	obs, a := x.dial(), x.dial()
	obs.join("room-a", "Observer")
	obs.recvType("room.joined")
	a.join("room-a", "Alice")
	a.recvType("room.joined")
	obs.recvType("room.peer.joined")

	if err := a.c.Close(websocket.StatusNormalClosure, "bye"); err != nil {
		t.Logf("close: %v", err)
	}
	pl := jtDecode[protocol.RoomPeerLeft](t, obs.recvType("room.peer.left").Payload)
	if pl.PeerID != a.w.PeerID || pl.Reason != protocol.LeaveLeft {
		t.Fatalf("peer.left = %+v", pl)
	}
	t07Eventually(t, "the hub forgot the session", func() bool {
		return !x.mgr.IsMember("room-a", room.SessionID(a.w.SessionID))
	})
}

func TestHubDispatcherOptionsAreRequired(t *testing.T) {
	if _, err := NewHubDispatcher(context.Background(), HubDispatcherOptions{}); !errors.Is(err, ErrHubDispatcherOptions) {
		t.Fatalf("err = %v", err)
	}
	mgr := room.NewManager(context.Background(), room.Deps{}, room.Config{})
	defer func() { _ = mgr.Shutdown(context.Background(), "") }()
	if _, err := NewHubDispatcher(context.Background(), HubDispatcherOptions{Rooms: mgr}); !errors.Is(err, ErrHubDispatcherOptions) {
		t.Fatalf("err = %v", err)
	}
}

func TestHubDispatcherCloseRefusesNewWork(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr := room.NewManager(ctx, room.Deps{}, room.Config{})
	defer func() { _ = mgr.Shutdown(ctx, "") }()
	d, err := NewHubDispatcher(ctx, HubDispatcherOptions{Rooms: mgr, Policy: func() *auth.AccessPolicy { return nil }})
	if err != nil {
		t.Fatal(err)
	}
	d.Close()
	d.Close() // idempotent
	if err := d.Dispatch(ctx, Inbound{Env: protocol.Envelope{Type: "room.join"}}, nil); !errors.Is(err, room.ErrServerDraining) {
		t.Fatalf("Dispatch after Close = %v", err)
	}
}

func TestHubDispatcherSessionQueueIsBounded(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr := room.NewManager(ctx, room.Deps{}, room.Config{})
	defer func() { _ = mgr.Shutdown(ctx, "") }()
	d, err := NewHubDispatcher(ctx, HubDispatcherOptions{Rooms: mgr, Policy: func() *auth.AccessPolicy { return nil }})
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	s, _ := t09Session(t)
	if started, _, _ := d.acquire(s, func() {}, true); !started {
		t.Fatal("the first operation must start at once")
	}
	for i := range maxQueuedOps {
		if started, queued, _ := d.acquire(s, func() {}, true); started || !queued {
			t.Fatalf("operation %d: started=%v queued=%v", i, started, queued)
		}
	}
	if started, queued, _ := d.acquire(s, func() {}, true); started || queued {
		t.Fatal("the queue is not bounded")
	}
	// the leave of an ended session is never refused
	if _, queued, _ := d.acquire(s, func() {}, false); !queued {
		t.Fatal("an unbounded operation was refused")
	}
	n := 0
	for f := d.next(s); f != nil; f = d.next(s) {
		n++
	}
	if n != maxQueuedOps+1 {
		t.Fatalf("drained %d operations", n)
	}
	if started, _, _ := d.acquire(s, func() {}, true); !started {
		t.Fatal("the slot was not freed")
	}
	d.wg.Add(-2) // the two slots this test took by hand (acquire reserves a place for the owner goroutine)
}

// Delivered completes the request without sending anything, unless the session moved to another
// connection meanwhile.
func TestReplyDelivered(t *testing.T) {
	rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: DispatcherFunc(func(context.Context, Inbound, *Reply) error { return nil })})
	if err != nil {
		t.Fatal(err)
	}
	spec, _ := protocol.Lookup(protocol.C2S, "room.join")
	a, b := &t09Rec{}, &t09Rec{}
	s, _ := t09ResumedSession(t, a, b)
	mk := func() *Reply {
		r := &Reply{rt: rt, sess: s, id: "req-1", typ: "room.join", request: true, typed: spec.Responses}
		r.tracked.Store(true)
		return r
	}
	frame := []byte(`{"id":"x","type":"room.joined","payload":{}}`)

	r := mk()
	r.Remember(frame)                    // the hub does this just before it queues the frame
	r.Delivered("room.joined", frame, b) // the connection the hub used is the current one
	if len(a.got()) != 0 || len(b.got()) != 0 {
		t.Fatal("Delivered sent a frame the hub had queued already")
	}
	if got, seen := s.Dedupe().Lookup("req-1"); !seen || string(got) != string(frame) {
		t.Fatalf("cached = %q seen=%v", got, seen)
	}
	r.Delivered("room.joined", frame, b) // only the first terminal call counts
	r.OK(nil)
	if !r.Done() || len(b.got()) != 0 {
		t.Fatal("a second terminal call had an effect")
	}

	s.Dedupe().Forget("req-1")
	r2 := mk()
	r2.Delivered("room.joined", frame, a) // the hub used the connection that is gone: re-sent on the current one
	if len(b.got()) != 1 || len(a.got()) != 0 {
		t.Fatalf("a=%d b=%d frames", len(a.got()), len(b.got()))
	}

	r3 := mk()
	r3.Delivered("ack", frame, b) // not a typed response of room.join: internal error
	if got := b.got(); len(got) != 2 || got[1].Type != "ack" {
		t.Fatalf("frames = %+v", got)
	}

	// A request the dedupe does not track (its id was never claimed) leaves nothing in the cache.
	r4 := &Reply{rt: rt, sess: s, id: "req-untracked", typ: "room.join", request: true, typed: spec.Responses}
	r4.Remember(frame)
	if _, seen := s.Dedupe().Lookup("req-untracked"); seen {
		t.Fatal("Remember cached the response of an untracked request")
	}
}

// ---- a fake hub: the tests below decide when the hub answers ----

type t10Hub struct {
	done   chan struct{}
	joins  chan room.JoinCmd
	leaves chan room.LeaveCmd
	// busyLeaves is the number of LeaveCmd the hub still refuses with ErrHubBusy (a saturated inbox).
	busyLeaves atomic.Int32
}

func newT10Hub() *t10Hub {
	return &t10Hub{done: make(chan struct{}), joins: make(chan room.JoinCmd, 8), leaves: make(chan room.LeaveCmd, 8)}
}

func (*t10Hub) ID() room.RoomID { return "room-a" }
func (h *t10Hub) Submit(_ context.Context, c room.Command) error {
	return h.TrySubmit(c)
}
func (h *t10Hub) TrySubmit(c room.Command) error {
	switch c := c.(type) {
	case room.JoinCmd:
		h.joins <- c
	case room.LeaveCmd:
		if h.busyLeaves.Add(-1) >= 0 {
			return room.ErrHubBusy
		}
		h.leaves <- c
		c.Reply <- room.Reply[struct{}]{}
	}
	return nil
}
func (h *t10Hub) Done() <-chan struct{} { return h.done }

// t10Mgr serves the fake hub for every room; the methods the dispatcher does not use panic.
type t10Mgr struct {
	room.RoomManager
	hub *t10Hub
}

func (m *t10Mgr) GetOrCreate(context.Context, room.RoomID, bool, room.CreateOptions) (room.RoomHub, bool, error) {
	return m.hub, false, nil
}
func (m *t10Mgr) Get(room.RoomID) (room.RoomHub, bool) { return m.hub, true }

type t10Unit struct {
	clk   *room.FakeClock
	d     *HubDispatcher
	hub   *t10Hub
	reg   *SessionRegistry
	sess  *Session
	conn  *t09Rec
	reply *Reply
	in    Inbound
}

func newT10Unit(t *testing.T) *t10Unit {
	t.Helper()
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	u := &t10Unit{clk: clk, hub: newT10Hub(), conn: &t09Rec{}, reg: NewSessionRegistry(clk)}
	ctx, cancel := context.WithCancel(context.Background())
	pol, err := auth.NewAccessPolicy(t10Open())
	if err != nil {
		t.Fatal(err)
	}
	u.d, err = NewHubDispatcher(ctx, HubDispatcherOptions{Rooms: &t10Mgr{hub: u.hub}, Policy: func() *auth.AccessPolicy { return pol }, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { u.d.Close(); cancel() })
	u.sess, _, err = u.reg.Create(auth.ConnectIdentity{}, netip.MustParseAddr("192.0.2.1"), u.conn, "")
	if err != nil {
		t.Fatal(err)
	}
	rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: u.d, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	spec, _ := protocol.Lookup(protocol.C2S, "room.join")
	u.reply = &Reply{rt: rt, sess: u.sess, id: "join-1", typ: "room.join", request: true, typed: spec.Responses}
	u.reply.tracked.Store(true)
	pl := t10JoinPayload("Alice", 1)
	u.in = Inbound{Spec: spec, Env: protocol.Envelope{ID: "join-1", Type: "room.join", RoomID: "room-a"}, Payload: &pl, Session: u.sess, Conn: u.conn}
	return u
}

// answer plays the hub: the session is committed, then the request is answered.
func (u *t10Unit) answer(t *testing.T, cmd room.JoinCmd) {
	t.Helper()
	frame := []byte(`{"id":"f","type":"room.joined"}`)
	cmd.Committed(false)
	cmd.Remember(frame) // what the hub does just before it queues the frame
	cmd.Reply <- room.Reply[room.JoinResult]{Value: room.JoinResult{Type: "room.joined", Frame: frame, Peer: cmd.Session.PeerID}}
}

// The wait for the hub is not bound to the submit context, which the router cancels as soon as
// Dispatch returns: a hub that answers late still gets its answer delivered.
func TestJoinWaitSurvivesTheSubmitContext(t *testing.T) {
	u := newT10Unit(t)
	sctx, cancel := context.WithCancel(context.Background())
	if err := u.d.Dispatch(sctx, u.in, u.reply); err != nil {
		t.Fatal(err)
	}
	cancel() // what MessageRouter does after Dispatch
	cmd := <-u.hub.joins
	if cmd.JoinID != "join-1" || cmd.Session.PeerID != room.PeerID(u.sess.PeerID()) || cmd.Session.ClientUUID != t10JoinPayload("", 1).ClientUUID {
		t.Fatalf("command = %+v", cmd.Session)
	}
	if u.reply.Done() {
		t.Fatal("answered before the hub did")
	}
	u.answer(t, cmd)
	t07Eventually(t, "the join is answered", u.reply.Done)
	if m := u.sess.Membership(); m == nil || m.RoomID() != "room-a" || m.Waiting() {
		t.Fatalf("membership = %+v", m)
	}
	if _, seen := u.sess.Dedupe().Lookup("join-1"); !seen {
		t.Fatal("the response is not remembered for a retry")
	}
}

// A session that ends while its join is in flight must not stay in the room: the leave of the ended
// session finds the membership once the join has committed, because it runs after the join.
func TestLeaveRunsAfterAJoinThatWasInFlight(t *testing.T) {
	u := newT10Unit(t)
	if err := u.d.Dispatch(context.Background(), u.in, u.reply); err != nil {
		t.Fatal(err)
	}
	cmd := <-u.hub.joins
	u.reg.End(u.sess)                     // the connection is gone and the grace is over, before the hub answered
	u.d.Leave(u.sess, protocol.LeaveLeft) // what the RoomPort adapter does at SessionEnded
	u.d.mu.Lock()
	queued := len(u.d.ops[u.sess].q)
	u.d.mu.Unlock()
	if queued != 1 || len(u.hub.leaves) != 0 {
		t.Fatalf("the leave must wait behind the join: queued=%d sent=%d", queued, len(u.hub.leaves))
	}
	u.answer(t, cmd)
	select {
	case l := <-u.hub.leaves:
		if l.Session != room.SessionID(u.sess.ID()) || l.Reason != protocol.LeaveLeft {
			t.Fatalf("leave = %+v", l)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the session that ended during its join was never removed from the room")
	}
}

// Even an adapter that forgets to call Leave cannot leave a ghost behind: a join that completes for
// a session that has ended removes itself.
func TestJoinOfAnEndedSessionRemovesItself(t *testing.T) {
	u := newT10Unit(t)
	if err := u.d.Dispatch(context.Background(), u.in, u.reply); err != nil {
		t.Fatal(err)
	}
	cmd := <-u.hub.joins
	u.reg.End(u.sess)
	u.answer(t, cmd)
	select {
	case l := <-u.hub.leaves:
		if l.Session != room.SessionID(u.sess.ID()) {
			t.Fatalf("leave = %+v", l)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no leave for the session that ended during its join")
	}
}

func TestJoinOnAnEndedSessionIsRefusedBeforeTheHubSeesIt(t *testing.T) {
	u := newT10Unit(t)
	u.reg.End(u.sess)
	err := u.d.Dispatch(context.Background(), u.in, u.reply)
	if ce := codedOf(err); ce == nil || ce.Code != protocol.CodeProtocolNotReady {
		t.Fatalf("err = %v", err)
	}
	select {
	case c := <-u.hub.joins:
		t.Fatalf("the hub got %+v", c.Session)
	default:
	}
}

// advanceUntil moves the fake clock (the backoff of a retrying leave sleeps on it) until cond holds.
func (u *t10Unit) advanceUntil(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		u.clk.Advance(time.Second)
		time.Sleep(time.Millisecond)
	}
}

// A hub whose inbox is saturated does not make the leave of an ended session get lost: it is
// retried with backoff until the hub takes it.
func TestLeaveOfAnEndedSessionSurvivesASaturatedHub(t *testing.T) {
	t.Run("leave after the end of the session", func(t *testing.T) {
		u := newT10Unit(t)
		u.sess.SetMembership(roomMembership{room: "room-a"})
		u.hub.busyLeaves.Store(7) // more refusals than the old fixed number of attempts
		u.reg.End(u.sess)
		u.d.Leave(u.sess, protocol.LeaveLeft)
		var got room.LeaveCmd
		u.advanceUntil(t, "the leave to reach the hub", func() bool {
			select {
			case got = <-u.hub.leaves:
				return true
			default:
				return false
			}
		})
		if got.Session != room.SessionID(u.sess.ID()) || got.Reason != protocol.LeaveLeft {
			t.Fatalf("leave = %+v", got)
		}
	})
	t.Run("leave of a join that completed after the end", func(t *testing.T) {
		u := newT10Unit(t)
		if err := u.d.Dispatch(context.Background(), u.in, u.reply); err != nil {
			t.Fatal(err)
		}
		cmd := <-u.hub.joins
		u.reg.End(u.sess)
		u.hub.busyLeaves.Store(7)
		u.answer(t, cmd)
		var got room.LeaveCmd
		u.advanceUntil(t, "the leave to reach the hub", func() bool {
			select {
			case got = <-u.hub.leaves:
				return true
			default:
				return false
			}
		})
		if got.Session != room.SessionID(u.sess.ID()) {
			t.Fatalf("leave = %+v", got)
		}
	})
}

// A command that a hub has accepted gets no second terminal answer from a dispatcher that is
// closed meanwhile; a closed dispatcher accepts nothing new.
func TestJoinCloseDoesNotAnswerACommandTheHubHolds(t *testing.T) {
	u := newT10Unit(t)
	if err := u.d.Dispatch(context.Background(), u.in, u.reply); err != nil {
		t.Fatal(err)
	}
	cmd := <-u.hub.joins
	u.d.Close() // waits for the continuation, which must end without answering
	if u.reply.Done() || len(u.conn.got()) != 0 {
		t.Fatalf("Close answered the request: done=%v frames=%d", u.reply.Done(), len(u.conn.got()))
	}
	u.answer(t, cmd) // the hub answers late: nobody is waiting any more, nothing is sent twice
	if u.reply.Done() || len(u.conn.got()) != 0 {
		t.Fatal("a late hub answer was delivered by a closed dispatcher")
	}
}

func TestJoinOnAClosedDispatcherNeverReachesTheHub(t *testing.T) {
	u := newT10Unit(t)
	u.d.mu.Lock()
	u.d.closed = true // Close has begun: the flag is checked under the lock before the first Submit
	u.d.mu.Unlock()
	if err := u.d.Dispatch(context.Background(), u.in, u.reply); !errors.Is(err, room.ErrServerDraining) {
		t.Fatalf("err = %v", err)
	}
	if len(u.hub.joins) != 0 || u.reply.Done() {
		t.Fatal("the hub got a command after Close began")
	}
}

// The session must already point at its room when the hub queues the response frame: the probe
// connection looks at the session in Send, which the hub calls right after Committed.
type t10ProbeConn struct {
	t09Rec
	sess          atomic.Pointer[Session]
	sawRoomAtSend atomic.Bool
	// sawCacheAtSend: the dedupe cache of the session already held the response when it was queued.
	sawCacheAtSend atomic.Bool
	sends          atomic.Int32
}

func (c *t10ProbeConn) Send(f room.OutboundFrame) bool {
	if s := c.sess.Load(); s != nil && c.sends.Add(1) == 1 {
		c.sawRoomAtSend.Store(s.Membership() != nil)
		resp, seen := s.Dedupe().Lookup("join-1")
		c.sawCacheAtSend.Store(seen && len(resp) > 0)
	}
	return c.t09Rec.Send(f)
}

func TestJoinCommittedBeforeTheResponseFrameIsQueued(t *testing.T) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	ctx, cancel := context.WithCancel(context.Background())
	kr, err := auth.NewKeyring(t10Secret)
	if err != nil {
		t.Fatal(err)
	}
	tokens, err := auth.NewServiceTokens(kr)
	if err != nil {
		t.Fatal(err)
	}
	mgr := room.NewManager(ctx, room.Deps{Clock: clk, Tokens: tokens}, room.Config{IdleTTL: 48 * time.Hour})
	pol, err := auth.NewAccessPolicy(t10Open())
	if err != nil {
		t.Fatal(err)
	}
	d, err := NewHubDispatcher(ctx, HubDispatcherOptions{Rooms: mgr, Policy: func() *auth.AccessPolicy { return pol }, Clock: clk,
		Limits: func() room.RoomLimits { return room.RoomLimits{MaxParticipants: 8} }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		d.Close()
		sctx, c := context.WithTimeout(context.Background(), 20*time.Second)
		defer c()
		done := make(chan struct{})
		go func() { _ = mgr.Shutdown(sctx, ""); close(done) }()
		for stop := false; !stop; {
			select {
			case <-done:
				stop = true
			case <-time.After(5 * time.Millisecond):
				clk.Advance(time.Second)
			}
		}
		cancel()
	})
	conn := &t10ProbeConn{}
	reg := NewSessionRegistry(clk)
	s, _, err := reg.Create(auth.ConnectIdentity{}, netip.MustParseAddr("192.0.2.1"), conn, "")
	if err != nil {
		t.Fatal(err)
	}
	conn.sess.Store(s)
	rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: d, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	spec, _ := protocol.Lookup(protocol.C2S, "room.join")
	reply := &Reply{rt: rt, sess: s, id: "join-1", typ: "room.join", request: true, typed: spec.Responses}
	reply.tracked.Store(true)
	pl := t10JoinPayload("Alice", 1)
	in := Inbound{Spec: spec, Env: protocol.Envelope{ID: "join-1", Type: "room.join", RoomID: "room-a"}, Payload: &pl, Session: s, Conn: conn}
	if err := d.Dispatch(context.Background(), in, reply); err != nil {
		t.Fatal(err)
	}
	t07Eventually(t, "the join is answered", reply.Done)
	if conn.sends.Load() == 0 {
		t.Fatal("the hub queued no frame")
	}
	if !conn.sawRoomAtSend.Load() {
		t.Fatal("the response frame was queued before the session pointed at its room")
	}
	if !conn.sawCacheAtSend.Load() {
		t.Fatal("the response frame was queued before it was in the dedupe cache: a retry in that window gets nothing")
	}
}
