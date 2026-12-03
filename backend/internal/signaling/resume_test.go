package signaling

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Tests of the resume, the grace and the end of a session decided by the room (P2-T14): the real handler, real
// WebSocket clients, the real router, the HubDispatcher as the RoomPort and a real room.RoomManager on the fake clock.
// Helpers carry the t14 prefix.

// t14Rooms is the RoomPort of the tests: the counters of the t07 harness, and the dispatcher as the room layer.
type t14Rooms struct {
	*t07Rooms
	d atomic.Pointer[HubDispatcher]
}

// The dispatcher is called first and the counters of the t07 harness after it: a test that waits for a counter
// knows that the operation is queued.
func (r *t14Rooms) ConnectionLost(s *Session) {
	r.d.Load().ConnectionLost(s)
	r.t07Rooms.ConnectionLost(s)
}

func (r *t14Rooms) ConnectionResumed(s *Session, conn room.PeerConn) {
	r.d.Load().ConnectionResumed(s, conn)
	r.t07Rooms.ConnectionResumed(s, conn)
}

func (r *t14Rooms) SessionEnded(s *Session) {
	r.d.Load().SessionEnded(s)
	r.t07Rooms.SessionEnded(s)
}

// t14Events is the event sink of the tests: the PeerLeft events, on a channel (no polling).
type t14Events struct{ ch chan room.PeerLeft }

// Publish implements room.EventSink.
func (e *t14Events) Publish(ev room.Event) {
	if pl, ok := ev.(room.PeerLeft); ok {
		select {
		case e.ch <- pl:
		default:
		}
	}
}

// next waits for the next PeerLeft event (the timeout only bounds a failing test).
func (e *t14Events) next(t *testing.T) room.PeerLeft {
	t.Helper()
	select {
	case pl := <-e.ch:
		return pl
	case <-time.After(t07Wait):
		t.Fatal("no PeerLeft event")
		return room.PeerLeft{}
	}
}

// t14Hold holds the commands of one kind on their way to a hub until released.
type t14Hold struct {
	release chan struct{}
	entered chan struct{} // closed when the first held command is waiting
	once    sync.Once
}

// t14Manager wraps the manager to log the commands the hubs receive, in order, and to hold some of them: the leave of
// a move ("moved"), a ResumeCmd ("resume"), a ConnLostCmd ("lost"). The log names the room, the command and, for a resume, the
// id of the connection it binds.
type t14Manager struct {
	room.RoomManager
	mu    sync.Mutex
	log   []string
	holds map[string]*t14Hold
}

func (m *t14Manager) Get(id room.RoomID) (room.RoomHub, bool) {
	h, ok := m.RoomManager.Get(id)
	if !ok {
		return nil, false
	}
	return &t14Hub{RoomHub: h, m: m}, true
}

func (m *t14Manager) GetOrCreate(ctx context.Context, id room.RoomID, create bool, opts room.CreateOptions) (room.RoomHub, bool, error) {
	h, created, err := m.RoomManager.GetOrCreate(ctx, id, create, opts)
	if err != nil {
		return nil, created, err
	}
	return &t14Hub{RoomHub: h, m: m}, created, nil
}

func (m *t14Manager) commands() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]string(nil), m.log...)
}

// hold makes the commands of kind wait until the returned function is called, and forgets the log.
func (m *t14Manager) hold(kind string) (h *t14Hold, release func()) {
	h = &t14Hold{release: make(chan struct{}), entered: make(chan struct{})}
	m.mu.Lock()
	if m.holds == nil {
		m.holds = map[string]*t14Hold{}
	}
	m.holds[kind] = h
	m.log = nil
	m.mu.Unlock()
	var once sync.Once
	return h, func() { once.Do(func() { close(h.release) }) }
}

func (m *t14Manager) wait(kind string) {
	m.mu.Lock()
	h := m.holds[kind]
	m.mu.Unlock()
	if h == nil {
		return
	}
	h.once.Do(func() { close(h.entered) })
	<-h.release
}

func (m *t14Manager) note(id room.RoomID, what string) {
	m.mu.Lock()
	m.log = append(m.log, string(id)+":"+what)
	m.mu.Unlock()
}

type t14Hub struct {
	room.RoomHub
	m *t14Manager
}

func (h *t14Hub) Submit(ctx context.Context, c room.Command) error {
	switch c := c.(type) {
	case room.LeaveCmd:
		if c.Reason == protocol.LeaveMoved {
			h.m.wait("moved")
		}
		h.m.note(h.ID(), "leave:"+string(c.Reason))
	case room.JoinCmd:
		h.m.note(h.ID(), "join")
	case room.ResumeCmd:
		h.m.wait("resume")
		h.m.note(h.ID(), "resume:"+string(c.Conn.ID()))
	case room.ConnLostCmd:
		h.m.wait("lost")
		h.m.note(h.ID(), "lost")
	}
	return h.RoomHub.Submit(ctx, c)
}

type t14 struct {
	release func() // lets a held move go (a no-op until holdMoves)
	*t09
	mgr    room.RoomManager
	gate   *t14Manager
	disp   *HubDispatcher
	tokens *auth.ServiceTokens
	events *t14Events
}

func newT14(t *testing.T, cfg room.Config) *t14 {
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
	x := &t14{tokens: tokens, events: &t14Events{ch: make(chan room.PeerLeft, 64)}, release: func() {}}
	ctx, cancel := context.WithCancel(context.Background())
	rooms := &t14Rooms{t07Rooms: &t07Rooms{}}
	if cfg.IdleTTL == 0 {
		cfg.IdleTTL = 48 * time.Hour
	}
	install := func(o *Options) {
		x.mgr = room.NewManager(ctx, room.Deps{Clock: o.Clock, Tokens: tokens, Logger: o.Logger, Sink: x.events}, cfg)
		x.gate = &t14Manager{RoomManager: x.mgr}
		d, err := NewHubDispatcher(ctx, HubDispatcherOptions{
			Rooms: x.gate, Policy: func() *auth.AccessPolicy { return pol },
			Limits: func() room.RoomLimits { return room.RoomLimits{MaxParticipants: 8} },
			Clock:  o.Clock, Logger: o.Logger,
		})
		if err != nil {
			t.Fatal(err)
		}
		x.disp = d
		rooms.d.Store(d)
		rt, err := NewMessageRouter(MessageRouterOptions{Dispatcher: d, Clock: o.Clock, Logger: o.Logger, ICE: o.Welcome})
		if err != nil {
			t.Fatal(err)
		}
		o.Router, o.Rooms = rt, rooms
		x.t09 = &t09{disp: &t09Disp{}, rt: rt}
	}
	env := newT07(t, install)
	env.rooms = rooms.t07Rooms
	x.t07Env = env
	t.Cleanup(func() { // runs before the handler's own cleanup
		x.release()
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

// room joins the named clients to a room (anonymous) and drains what the joins pushed.
func (x *t14) room(roomID string, names ...string) []*t09Client {
	x.t.Helper()
	cs := make([]*t09Client, len(names))
	for i, n := range names {
		cs[i] = x.dial()
		cs[i].join(roomID, n)
		cs[i].recvType("room.joined")
	}
	for i, c := range cs {
		for range len(cs) - 1 - i { // the push for each member that joined after c comes after the answer of that join
			c.recvType("room.peer.joined")
		}
		c.sync()
		t14Idle(x.t, x, c.sess())
	}
	return cs
}

// dialAs opens a session with an authenticated identity.
func (x *t14) dialAs(id auth.ConnectIdentity) *t09Client {
	x.t.Helper()
	c, _, err := x.t07Env.dial(t07Dial{query: "t=" + x.ticketFor(id, "127.0.0.1")})
	if err != nil {
		x.t.Fatal(err)
	}
	_, w := x.handshake(c)
	cl := &t09Client{t: x.t, x: x.t09, c: c, w: w}
	cl.sync()
	return cl
}

// roomAs joins a client with the identity to the room and drains.
func (x *t14) roomAs(id auth.ConnectIdentity, roomID, name string) *t09Client {
	x.t.Helper()
	cl := x.dialAs(id)
	cl.join(roomID, name)
	cl.recvType("room.joined")
	cl.sync()
	t14Idle(x.t, x, cl.sess())
	return cl
}

func t14Ident(sub string) auth.ConnectIdentity {
	return auth.ConnectIdentity{Principal: auth.Principal{Subject: sub, Name: sub, Source: auth.SourceOIDC}}
}

// resumeAs opens a connection and sends session.resume; it returns the first frame the server answers (the
// welcome, or the failure) without reading anything after it.
func (x *t14) resumeAs(token string, id auth.ConnectIdentity) (*t09Client, protocol.Envelope) {
	x.t.Helper()
	c, _, err := x.t07Env.dial(t07Dial{query: "t=" + x.ticketFor(id, "127.0.0.1")})
	if err != nil {
		x.t.Fatal(err)
	}
	t07Send(x.t, c, "session.resume", json.RawMessage(fmt.Sprintf(`{"resumeToken":%q,"protocol":{"major":1,"minor":0},"client":{"app":"aedes-web","version":"2.0.0"}}`, token)))
	env := t07Read(x.t, c)
	cl := &t09Client{t: x.t, x: x.t09, c: c}
	if env.Type == "session.welcome" {
		_ = json.Unmarshal(env.Payload, &cl.w)
	}
	return cl, env
}

// resume is resumeAs for an anonymous session that must succeed: it returns the client and the welcome.
func (x *t14) resume(token string) (*t09Client, protocol.SessionWelcome) {
	x.t.Helper()
	cl, env := x.resumeAs(token, auth.ConnectIdentity{})
	if env.Type != "session.welcome" || !cl.w.Resumed {
		x.t.Fatalf("resume answered %s %s", env.Type, env.Payload)
	}
	return cl, cl.w
}

// roomHub is the hub of a room.
func (x *t14) roomHub(id string) room.RoomHub {
	x.t.Helper()
	h, ok := x.mgr.Get(room.RoomID(id))
	if !ok {
		x.t.Fatalf("no room %s", id)
	}
	return h
}

// next reads one frame and requires its type.
func (cl *t09Client) nextOf(typ protocol.MessageType) protocol.Envelope {
	cl.t.Helper()
	env := cl.recv()
	if env.Type != typ {
		cl.t.Fatalf("got %s %s, want %s", env.Type, env.Payload, typ)
	}
	return env
}

func t14Connection(t *testing.T, env protocol.Envelope) (string, protocol.ConnState) {
	t.Helper()
	up := jtDecode[protocol.RoomPeerUpdated](t, env.Payload)
	if up.Changes.Connection == nil {
		t.Fatalf("no connection in %s", env.Payload)
	}
	return up.PeerID, *up.Changes.Connection
}

func t14Ice(i int) protocol.WebRTCIce {
	return protocol.WebRTCIce{Gen: 1, Candidate: fmt.Sprintf("candidate:%d", i)}
}

// ---- the resume of a member ----

func TestResumeReplaysTheSnapshotAndTheBufferedRelaysInOrder(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	oldToken := b.w.ResumeToken
	x.drop(b)
	if peer, st := t14Connection(t, a.nextOf("room.peer.updated")); peer != b.w.PeerID || st != protocol.ConnReconnecting {
		t.Fatalf("alice was told %s %s", peer, st)
	}
	ice1, ice2 := t14Ice(1), t14Ice(2)
	ids := []string{
		a.send("webrtc.ice", "room-a", b.w.PeerID, ice1),
		a.send("webrtc.offer", "room-a", b.w.PeerID, t13Offer()),
		a.send("webrtc.ice", "room-a", b.w.PeerID, ice2),
	}
	a.requireQuiet() // the relays are in the inbox of the hub, and nothing was answered

	nb, w := x.resume(oldToken)
	if w.SessionID != b.w.SessionID || w.PeerID != b.w.PeerID || w.ResumeToken == oldToken || w.ReplayTruncated {
		t.Fatalf("welcome = %+v", w)
	}
	if len(w.ICE.Servers) == 0 {
		t.Fatal("the welcome of a resume carries fresh ICE servers")
	}
	// The welcome was the first frame; the snapshot follows, then the relays in the order they were sent.
	env := nb.recv()
	j := jtJoined(t, env)
	if env.AckOf != "" || !j.Resumed || j.Self.PeerID != b.w.PeerID || len(j.Peers) != 1 || j.APIToken.APIToken == "" {
		t.Fatalf("snapshot = %+v ackOf=%q", j, env.AckOf)
	}
	for i, typ := range []protocol.MessageType{"webrtc.ice", "webrtc.offer", "webrtc.ice"} {
		r := nb.nextOf(typ)
		if r.ID != ids[i] || r.SenderID != a.w.PeerID || r.TargetPeerID != b.w.PeerID {
			t.Fatalf("relay %d = %+v", i, r)
		}
	}
	nb.requireQuiet()
	if peer, st := t14Connection(t, a.nextOf("room.peer.updated")); peer != b.w.PeerID || st != protocol.ConnOnline {
		t.Fatalf("alice was told %s %s", peer, st)
	}
	a.requireQuiet()
	if mi, ok := x.mgr.Member("room-a", room.PeerID(b.w.PeerID)); !ok || mi.Connection != protocol.ConnOnline {
		t.Fatalf("member = %+v", mi)
	}
}

func TestResumeWelcomeSaysReplayTruncatedWhenTheGraceBufferOverflowed(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	x.drop(b)
	a.nextOf("room.peer.updated")
	hub := x.roomHub("room-a")
	const sent = room.GraceBufferMessages + 44
	for i := range sent {
		ice := t14Ice(i)
		cmd := room.RelayCmd{
			MemberCmd: room.MemberCmd{Session: room.SessionID(a.w.SessionID), ID: logging.NewID(), Reply: room.NewReply[room.MemberResult]()},
			Type:      "webrtc.ice", Target: room.PeerID(b.w.PeerID), Payload: &ice,
		}
		if err := hub.Submit(context.Background(), cmd); err != nil {
			t.Fatal(err)
		}
	}
	sync := room.NewReply[struct{}]()
	if err := hub.Submit(context.Background(), room.Sync{Reply: sync}); err != nil {
		t.Fatal(err)
	}
	if _, err := room.Await(context.Background(), hub, sync); err != nil {
		t.Fatal(err)
	}

	nb, w := x.resume(b.w.ResumeToken)
	if !w.ReplayTruncated {
		t.Fatal("welcome.replayTruncated must be true: 300 relays do not fit in 256")
	}
	nb.nextOf("room.joined")
	for i := range room.GraceBufferMessages { // the NEWEST 256, in order
		r := nb.nextOf("webrtc.ice")
		var ice protocol.WebRTCIce
		if err := json.Unmarshal(r.Payload, &ice); err != nil || ice.Candidate != fmt.Sprintf("candidate:%d", sent-room.GraceBufferMessages+i) {
			t.Fatalf("replayed relay %d = %s (%v)", i, r.Payload, err)
		}
	}
	nb.requireQuiet()
	// A resume of a session that lost nothing is not truncated.
	x.drop(nb)
	nc, w2 := x.resume(w.ResumeToken)
	if w2.ReplayTruncated {
		t.Fatal("the verdict of the previous grace leaked into the next one")
	}
	nc.nextOf("room.joined")
}

func TestResumeOfALobbyWaiterGetsLobbyWaitingAgain(t *testing.T) {
	x := newT14(t, room.Config{LobbyDefault: true})
	host := x.dial()
	host.join("room-a", "Alice")
	host.recvType("room.joined")
	host.sync()
	bob := x.dial()
	bob.join("room-a", "Bob")
	bob.recvType("lobby.waiting")
	host.recvType("lobby.list")
	bob.sync()
	t14Idle(t, x, bob.sess())
	x.drop(bob)
	nb, w := x.resume(bob.w.ResumeToken)
	if w.SessionID != bob.w.SessionID {
		t.Fatalf("welcome = %+v", w)
	}
	lw := jtDecode[protocol.LobbyWaiting](t, nb.nextOf("lobby.waiting").Payload)
	if lw.Position != 1 {
		t.Fatalf("position = %d", lw.Position)
	}
	nb.requireQuiet()
	host.requireQuiet() // the waiter never went away as far as the others are concerned
	// The waiter is bound to the new connection: it is removed when its session ends.
	x.drop(nb)
	x.clk.Advance(DefaultResumeGrace)
	list := jtDecode[protocol.LobbyList](t, host.recvType("lobby.list").Payload)
	if len(list.Entries) != 0 {
		t.Fatalf("lobby after the grace = %+v", list)
	}
}

// ---- the end of the grace ----

func TestGraceExpiryRemovesTheMemberOnceAndTheWebhookGetsTheRealTime(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	lostAt := x.clk.Now()
	x.drop(b)
	a.nextOf("room.peer.updated")
	x.clk.Advance(DefaultResumeGrace - time.Second)
	a.requireQuiet() // still a member
	if x.mgr.MemberCount("room-a") != 2 {
		t.Fatal("the member left before the grace expired")
	}
	x.clk.Advance(time.Second)
	left := jtDecode[protocol.RoomPeerLeft](t, a.recvType("room.peer.left").Payload)
	if left.PeerID != b.w.PeerID || left.Reason != protocol.LeaveTimeout {
		t.Fatalf("peer.left = %+v", left)
	}
	a.requireQuiet() // exactly one
	if x.mgr.MemberCount("room-a") != 1 || x.mgr.IsMember("room-a", room.SessionID(b.w.SessionID)) {
		t.Fatal("the member is still in the room")
	}
	lefts := []room.PeerLeft{x.events.next(t)}
	if len(lefts) != 1 || !lefts[0].DisconnectedAt().Equal(lostAt) || !lefts[0].At().After(lostAt) {
		t.Fatalf("events = %+v (lost at %v)", lefts, lostAt)
	}
	// The token of the expired session says so.
	_, env := x.resumeAs(b.w.ResumeToken, auth.ConnectIdentity{})
	if env.Type != "ack" || !strings.Contains(string(env.Payload), string(protocol.CodeSessionResumeExpired)) {
		t.Fatalf("late resume: %s %s", env.Type, env.Payload)
	}
}

func TestGraceHostStaysHostAndTheRoleSurvivesTheResume(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	x.drop(a) // the host
	b.nextOf("room.peer.updated")
	b.requireQuiet() // no room.updated: no re-election during the grace
	na, _ := x.resume(a.w.ResumeToken)
	j := jtJoined(t, na.nextOf("room.joined"))
	if j.Self.Role != protocol.RoleHost || j.Room.HostID != a.w.PeerID {
		t.Fatalf("after the resume: role %s host %s", j.Self.Role, j.Room.HostID)
	}
}

// ---- a session that the room ended ----

func TestResumeAfterTheRoomEndedTheSessionIsExpired(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	x.drop(b)
	a.nextOf("room.peer.updated")
	// What hub.endSession does for a member in its grace (a kick, a ban, the time limit): the sink ends the session.
	b.sess().GraceSink().Close(protocol.CloseKicked, "kicked")
	if x.h.Sessions().Get(b.w.SessionID) != nil {
		t.Fatal("the session is still registered")
	}
	cl, env := x.resumeAs(b.w.ResumeToken, auth.ConnectIdentity{})
	if env.Type != "ack" || !strings.Contains(string(env.Payload), string(protocol.CodeSessionResumeExpired)) {
		t.Fatalf("resume after the kick: %s %s", env.Type, env.Payload)
	}
	// The connection stays open for a new attempt, and 4011 follows when nothing valid comes within 10 s.
	x.clk.Advance(HandshakeTimeout) // the 10 s of the failed resume were armed before the answer
	if code := t07Close(cl.c); code != int(protocol.CloseSessionExpired) {
		t.Fatalf("close %d, want 4011", code)
	}
	// The session ended: the member left the room (the leave that follows every end of a session).
	left := jtDecode[protocol.RoomPeerLeft](t, a.recvType("room.peer.left").Payload)
	if left.PeerID != b.w.PeerID {
		t.Fatalf("peer.left = %+v", left)
	}
}

func TestSupersededSessionIsExpiredWhenItsIdentityJoinsAgain(t *testing.T) {
	ann := t14Ident("oidc|ann")
	t.Run("a live older session", func(t *testing.T) {
		x := newT14(t, room.Config{SingleSessionPerIdentity: true})
		old := x.roomAs(ann, "room-a", "Ann1")
		nw := x.dialAs(ann)
		nw.join("room-a", "Ann2")
		nw.recvType("room.joined")
		frames, code := old.readUntilClose()
		var kicked []protocol.SessionKicked
		for _, f := range frames {
			if f.Type == "session.kicked" {
				kicked = append(kicked, jtDecode[protocol.SessionKicked](t, f.Payload))
			}
		}
		if len(kicked) != 1 || kicked[0].Kind != protocol.KickKindDuplicate || code != int(protocol.CloseSuperseded) {
			t.Fatalf("older session: kicked=%+v close=%d frames=%v", kicked, code, t09Types(frames))
		}
		// 4007 would put an ordinary session in grace; here the hub no longer has the member, so the session ends.
		t07Eventually(t, "the superseded session to end", func() bool { return x.h.Sessions().Get(old.w.SessionID) == nil })
		_, env := x.resumeAs(old.w.ResumeToken, ann)
		if env.Type != "ack" || !strings.Contains(string(env.Payload), string(protocol.CodeSessionResumeExpired)) {
			t.Fatalf("resume of the superseded session: %s %s", env.Type, env.Payload)
		}
		if x.mgr.MemberCount("room-a") != 1 || !x.mgr.IsMember("room-a", room.SessionID(nw.w.SessionID)) {
			t.Fatal("membership after the supersession")
		}
	})
	t.Run("an older session in its grace", func(t *testing.T) {
		x := newT14(t, room.Config{SingleSessionPerIdentity: true})
		old := x.roomAs(ann, "room-a", "Ann1")
		x.drop(old)
		nw := x.dialAs(ann)
		nw.join("room-a", "Ann2")
		nw.recvType("room.joined")
		t07Eventually(t, "the session in grace to end", func() bool { return x.h.Sessions().Get(old.w.SessionID) == nil })
		_, env := x.resumeAs(old.w.ResumeToken, ann)
		if env.Type != "ack" || !strings.Contains(string(env.Payload), string(protocol.CodeSessionResumeExpired)) {
			t.Fatalf("resume of the superseded session: %s %s", env.Type, env.Payload)
		}
	})
}

// ---- ordering ----

func TestResumeDuringABreakoutMoveRunsAfterTheWholeMove(t *testing.T) {
	x := newT14(t, room.Config{})
	// A second room that exists already, so that the move needs no breakout machinery.
	other := x.dial()
	other.join("room-b", "Zed")
	other.recvType("room.joined")
	cs := x.room("room-a", "Alice", "Bob")
	b := cs[1]
	hold, release := x.gate.hold("moved") // the reader of b blocks in the hold: the move is in flight, between the leave and the join
	x.release = release
	b.join("room-b", "Bob")
	select {
	case <-hold.entered:
	case <-time.After(t07Wait):
		t.Fatal("the move never started")
	}
	cl, env := x.resumeAs(b.w.ResumeToken, auth.ConnectIdentity{}) // resumes while the move is held
	if env.Type != "session.welcome" {
		t.Fatalf("resume answered %s %s", env.Type, env.Payload)
	}
	_ = cl
	if got := x.gate.commands(); len(got) != 0 {
		t.Fatalf("commands reached the hubs while the move was held: %v", got)
	}
	x.release()
	want := []string{"room-a:leave:moved", "room-b:join", "room-b:resume:" + string(cl.sess().Conn().ID())}
	t07Eventually(t, "the move and then the resume", func() bool { return len(x.gate.commands()) >= len(want) })
	if got := x.gate.commands(); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("commands = %v, want %v: the resume must run before or after the whole move, never in the middle", got, want)
	}
	// The member that resumed is in the room it moved to.
	j := jtJoined(t, cl.recvType("room.joined"))
	for !j.Resumed { // the join answer first, then the snapshot of the resume
		j = jtJoined(t, cl.recvType("room.joined"))
	}
	if j.RoomID != "room-b" || j.Self.PeerID != b.w.PeerID {
		t.Fatalf("resumed snapshot = %s %s", j.RoomID, j.Self.PeerID)
	}
}

// ---- dedupe ----

func TestReplayDedupeSurvivesAResumeAndTheSnapshotDoesNotEvictIt(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	id, frame := a.frame("peer.rename", "room-a", "", protocol.PeerRename{DisplayName: "Alicia"})
	a.write(frame)
	var first protocol.Envelope
	for {
		first = a.recv()
		if first.AckOf == id {
			break
		}
	}
	b.recvType("room.peer.updated")
	cached := a.sess().Dedupe().Len()

	x.drop(a)
	na, _ := x.resume(a.w.ResumeToken)
	na.nextOf("room.joined")
	if got := a.sess().Dedupe().Len(); got != cached {
		t.Fatalf("the dedupe cache holds %d ids after the resume, had %d: a push without ackOf must not pass through it", got, cached)
	}
	for _, want := range []protocol.ConnState{protocol.ConnReconnecting, protocol.ConnOnline} { // what bob saw of the grace
		if peer, st := t14Connection(t, b.nextOf("room.peer.updated")); peer != a.w.PeerID || st != want {
			t.Fatalf("bob was told %s %s, want %s", peer, st, want)
		}
	}
	na.write(frame) // the client never saw the ack
	again := na.nextOf("ack")
	if again.AckOf != id || again.ID != first.ID || string(again.Payload) != string(first.Payload) {
		t.Fatalf("the retry got %+v, want the cached %+v", again, first)
	}
	b.requireQuiet() // not executed twice
}

// ---- session.token.refresh and session.ice_refresh ----

func TestTokenRefreshOverWebSocket(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice")
	a := cs[0]
	id := a.send("session.token.refresh", "room-a", "", nil)
	ack := a.recvAck(id)
	var g protocol.APITokenGrant
	if !ack.OK || json.Unmarshal(ack.Result, &g) != nil || g.APIToken == "" {
		t.Fatalf("ack = %+v %s", ack, ack.Result)
	}
	claims, err := x.tokens.VerifyAPIToken(g.APIToken)
	if err != nil || claims.PeerID != a.w.PeerID || claims.SessionID != a.w.SessionID || claims.Room != "room-a" || claims.Role != protocol.RoleHost {
		t.Fatalf("claims = %+v %v", claims, err)
	}
	if g.ExpiresAt != claims.ExpiresAt.UnixMilli() {
		t.Fatalf("expiresAt = %d, token = %d", g.ExpiresAt, claims.ExpiresAt.UnixMilli())
	}
	// A session that is not a member is told so, and the secret is in no log line.
	stranger := x.dial()
	stranger.wantFailure(stranger.send("session.token.refresh", "", "", nil), protocol.CodeRoomNotJoined)
	if strings.Contains(x.logs.String(), g.APIToken) {
		t.Fatal("the apiToken reached a log line")
	}
}

func TestIceRefreshAfterAResumeIsFreshAndNeverReachesTheHub(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice")
	a := cs[0]
	issued := func() int { x.welcome.mu.Lock(); defer x.welcome.mu.Unlock(); return len(x.welcome.peers) }
	before := issued()
	x.drop(a)
	na, w := x.resume(a.w.ResumeToken)
	if issued() != before+1 || x.welcome.peers[before] != a.w.PeerID || len(w.ICE.Servers) == 0 {
		t.Fatalf("ICE issued for %v after the resume", x.welcome.peers)
	}
	na.nextOf("room.joined")
	x.clk.Advance(time.Minute)
	ack := na.recvAck(na.send("session.ice_refresh", "", "", nil))
	var ice protocol.ICEConfig
	if !ack.OK || json.Unmarshal(ack.Result, &ice) != nil || len(ice.Servers) == 0 || ice.ExpiresAt != x.clk.Now().Add(time.Hour).UnixMilli() {
		t.Fatalf("ack = %+v %s", ack, ack.Result)
	}
	if issued() != before+2 || x.welcome.peers[before+1] != a.w.PeerID {
		t.Fatalf("ICE issued for %v", x.welcome.peers)
	}
}

// ---- the connection that forwards to the grace buffer ----

func TestGraceConnForwardsWhatIsSentAfterItEndedToTheGraceBuffer(t *testing.T) {
	tc := cnNew(t)
	sink := room.NewGraceSink("g", tc.RemoteIP(), nil)
	relay := room.OutboundFrame{Bytes: []byte(`{"type":"webrtc.ice"}`), Relay: true}
	tc.Close(protocol.CloseGoingAway, "bye") // ended, and no grace yet: Send refuses as before
	if tc.Send(relay) {
		t.Fatal("a send on a closed connection without a grace must be refused")
	}
	lost, ended := tc.divert(sink)
	if !lost || ended {
		t.Fatalf("divert = lost %v ended %v: the refused relay was lost and nobody asked for an end", lost, ended)
	}
	if !tc.Send(relay) || !tc.Send(room.OutboundFrame{Bytes: []byte("state")}) {
		t.Fatal("a send after the session entered its grace must not be refused: the hub would count a slow consumer")
	}
	if n, _ := sink.Buffered(); n != 1 {
		t.Fatalf("%d frames in the grace buffer, want the one relay", n)
	}
}

// The relays still in the queue of a connection that is handed over are not lost: they move to the grace buffer, in order,
// whether the connection is already closing (a drop), still live (a superseded tab, which is closed a moment later) or
// torn down with a queue (the window between the detach and the abort).
func TestGraceDivertMovesTheQueuedRelaysOfAConnection(t *testing.T) {
	relay := func(s string) room.OutboundFrame { return room.OutboundFrame{Bytes: []byte(s), Relay: true} }
	state := room.OutboundFrame{Bytes: []byte("state")}
	drained := func(t *testing.T, sink *room.GraceSink) []string {
		t.Helper()
		frames, _, _ := sink.Drain()
		var out []string
		for _, f := range frames {
			out = append(out, string(f.Bytes))
		}
		return out
	}
	t.Run("closing", func(t *testing.T) {
		tc := cnNew(t)
		tc.Send(relay("r1"))
		tc.Send(state)
		tc.Send(relay("r2"))
		tc.Close(protocol.CloseGoingAway, "bye")
		sink := room.NewGraceSink("g", tc.RemoteIP(), nil)
		if lost, _ := tc.divert(sink); lost {
			t.Fatal("nothing was lost")
		}
		if got := drained(t, sink); fmt.Sprint(got) != "[r1 r2]" {
			t.Fatalf("grace buffer = %v", got)
		}
		if n, _ := tc.queued(); n != 1 {
			t.Fatalf("%d frames left in the queue: the relays must have moved, the state stays", n)
		}
	})
	t.Run("live: moved at once, and what follows is forwarded", func(t *testing.T) {
		tc := cnNew(t)
		sink := room.NewGraceSink("g", tc.RemoteIP(), nil)
		tc.Send(relay("r1"))
		tc.Send(state)
		tc.divert(sink)
		if n, _ := sink.Buffered(); n != 1 {
			t.Fatalf("%d relays in the sink, want the one that was queued", n)
		}
		tc.Send(relay("r2")) // a live connection whose session has a newer one: nothing would deliver it
		tc.Send(state)       // the session.error of the superseded tab still goes through its own queue
		if n, _ := tc.queued(); n != 2 {
			t.Fatalf("%d frames in the queue, want the two state frames", n)
		}
		if got := drained(t, sink); fmt.Sprint(got) != "[r1 r2]" {
			t.Fatalf("grace buffer = %v", got)
		}
	})
	t.Run("torn down with a queue", func(t *testing.T) {
		tc := cnNew(t)
		sink := room.NewGraceSink("g", tc.RemoteIP(), nil)
		tc.divert(sink) // Detach: the reader returned, the writer has not noticed yet
		tc.Send(relay("r1"))
		tc.abort()
		if got := drained(t, sink); fmt.Sprint(got) != "[r1]" {
			t.Fatalf("grace buffer = %v: the abort discarded a relay", got)
		}
	})
	slow := func(t *testing.T, queue []room.OutboundFrame, overflow room.OutboundFrame) {
		tc := cnNew(t, func(p *connParams) { p.MaxMessages = 2 })
		for _, f := range queue {
			tc.Send(f)
		}
		if tc.Send(overflow) { // the queue is full of frames that cannot be dropped: 4008, queue discarded
			t.Fatal("the overflow must be refused")
		}
		sink := room.NewGraceSink("g", tc.RemoteIP(), nil)
		if lost, _ := tc.divert(sink); !lost {
			t.Fatal("relays were discarded or refused: the connection must say it lost some")
		}
		if frames, _, _ := sink.Drain(); len(frames) != 0 {
			t.Fatalf("%d frames in the sink: the discarded ones are gone", len(frames))
		}
	}
	t.Run("slow consumer: the queue held relays", func(t *testing.T) {
		slow(t, []room.OutboundFrame{relay("r1"), relay("r2")}, state)
	})
	t.Run("slow consumer: the refused frame is a relay", func(t *testing.T) {
		slow(t, []room.OutboundFrame{state, state}, relay("r3"))
	})
}

func TestGraceSessionRegistryGivesTheVerdictAtResumeAndTheReasonAtTheEnd(t *testing.T) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	var ended []*Session
	reg := NewSessionRegistry(clk, WithSessionEnded(func(s *Session) { ended = append(ended, s) }))
	conn := &t09Rec{}
	s, tok, err := reg.Create(auth.ConnectIdentity{}, netip.MustParseAddr("192.0.2.1"), conn, "")
	if err != nil {
		t.Fatal(err)
	}
	if !reg.Detach(s, conn, true) || s.GraceSink() == nil || !s.LostAt().Equal(clk.Now()) {
		t.Fatal("grace not entered")
	}
	sink := s.GraceSink().(*room.GraceSink)
	sink.SetLimits(1, 1<<20)
	sink.Send(room.OutboundFrame{Bytes: []byte("a"), Relay: true})
	sink.Send(room.OutboundFrame{Bytes: []byte("b"), Relay: true})
	_, tok2, _, err := reg.Resume(tok, auth.ConnectIdentity{}, &t09Rec{}, "")
	if err != nil || !s.ReplayTruncated() {
		t.Fatalf("resume: %v truncated=%v", err, s.ReplayTruncated())
	}
	// The hub drains the buffer at the resume; the next grace starts with an empty buffer and an empty verdict.
	sink.Drain()
	reg.Detach(s, s.Conn(), true)
	if _, _, _, err = reg.Resume(tok2, auth.ConnectIdentity{}, &t09Rec{}, ""); err != nil || s.ReplayTruncated() {
		t.Fatalf("second resume: %v truncated=%v", err, s.ReplayTruncated())
	}
	// The grace expiry ends the session with reason timeout; any other end with left.
	reg.Detach(s, s.Conn(), true)
	clk.Advance(DefaultResumeGrace)
	if len(ended) != 1 || ended[0].EndReason() != protocol.LeaveTimeout {
		t.Fatalf("ended = %v", ended)
	}
	s2, _, _ := reg.Create(auth.ConnectIdentity{}, netip.MustParseAddr("192.0.2.1"), conn, "")
	reg.Detach(s2, conn, false)
	if len(ended) != 2 || s2.EndReason() != protocol.LeaveLeft {
		t.Fatal("a session that ended without grace must end with reason left")
	}
}

// ---- the token ----

// TestResume pins the requirement S4.3-05 of the security checklist: a resume token is 32 random bytes, only its
// SHA-256 is stored, and it rotates at every welcome (a resume, and the Rotate of a live session): the old token
// is dead the moment the new one is issued.
func TestResume(t *testing.T) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	reg := NewSessionRegistry(clk)
	conn := &t09Rec{}
	s, tok, err := reg.Create(auth.ConnectIdentity{}, netip.MustParseAddr("192.0.2.1"), conn, "")
	if err != nil {
		t.Fatal(err)
	}
	if raw, err := base64.RawURLEncoding.DecodeString(tok); err != nil || len(raw) != 32 {
		t.Fatalf("token is not 32 bytes of base64url: %d bytes, %v", len(raw), err)
	}
	other, tok2, _ := reg.Create(auth.ConnectIdentity{}, netip.MustParseAddr("192.0.2.1"), conn, "")
	if tok == tok2 || other == s {
		t.Fatal("two sessions share a token")
	}
	// Only the hash is a key of the registry: the token itself is nowhere in it.
	reg.mu.Lock()
	_, byHash := reg.byResume[resumeHash(sha256.Sum256([]byte(tok)))]
	for k := range reg.byResume {
		if string(k[:]) == tok {
			t.Error("the registry is keyed by the token itself")
		}
	}
	reg.mu.Unlock()
	if !byHash {
		t.Fatal("the registry is not keyed by SHA-256(token)")
	}
	// Rotation at the welcome of a live session and of a resume.
	rot, err := reg.Rotate(s)
	if err != nil || rot == tok {
		t.Fatalf("rotate: %v same=%v", err, rot == tok)
	}
	if _, _, _, err := reg.Resume(tok, auth.ConnectIdentity{}, &t09Rec{}, ""); !errors.Is(err, ErrResumeUnknown) {
		t.Fatalf("the rotated-out token resumed: %v", err)
	}
	reg.Detach(s, conn, true)
	_, next, _, err := reg.Resume(rot, auth.ConnectIdentity{}, &t09Rec{}, "")
	if err != nil || next == rot {
		t.Fatalf("resume: %v same=%v", err, next == rot)
	}
	if _, _, _, err := reg.Resume(rot, auth.ConnectIdentity{}, &t09Rec{}, ""); !errors.Is(err, ErrResumeUnknown) {
		t.Fatalf("the token that a resume consumed resumed again: %v", err)
	}
}

func TestResumeUnknownAfterARestartKeepsTheConnectionForHello(t *testing.T) {
	before := newT14(t, room.Config{})
	cs := before.room("room-a", "Alice")
	staleToken := cs[0].w.ResumeToken // the process restarts: a new server knows nothing of it
	x := newT14(t, room.Config{})
	cl, env := x.resumeAs(staleToken, auth.ConnectIdentity{})
	if env.Type != "ack" || !strings.Contains(string(env.Payload), string(protocol.CodeSessionResumeUnknown)) {
		t.Fatalf("resume after a restart: %s %s", env.Type, env.Payload)
	}
	_, w := x.handshake(cl.c) // the connection is still there for session.hello
	if w.Resumed || w.SessionID == "" {
		t.Fatalf("welcome = %+v", w)
	}
}

// The event that the webhook adapter of cmd/server reads (room.PeerLeft.DisconnectedAt, a METHOD).
var _ interface{ DisconnectedAt() time.Time } = room.PeerLeft{}

// ---- the review of round 1 ----

// t14Relay submits to the hub of the room a webrtc.ice relay from one member to another, as the router would, and
// t14Sync returns when the hub has processed everything submitted before it.
func t14Relay(t *testing.T, hub room.RoomHub, from, to *t09Client, i int) {
	t.Helper()
	ice := t14Ice(i)
	cmd := room.RelayCmd{
		MemberCmd: room.MemberCmd{Session: room.SessionID(from.w.SessionID), ID: logging.NewID(), Reply: room.NewReply[room.MemberResult]()},
		Type:      "webrtc.ice", Target: room.PeerID(to.w.PeerID), Payload: &ice,
	}
	if err := hub.Submit(context.Background(), cmd); err != nil {
		t.Fatal(err)
	}
}

func t14Sync(t *testing.T, hub room.RoomHub) {
	t.Helper()
	reply := room.NewReply[struct{}]()
	if err := hub.Submit(context.Background(), room.Sync{Reply: reply}); err != nil {
		t.Fatal(err)
	}
	if _, err := room.Await(context.Background(), hub, reply); err != nil {
		t.Fatal(err)
	}
}

// t14TakeSlot takes the slot of the membership operations of s (the join that the helpers just made may still be
// giving it back) until the test hands it over with x.disp.handOver(s).
func t14TakeSlot(t *testing.T, x *t14, s *Session) {
	t.Helper()
	t07Eventually(t, "the slot of the session", func() bool {
		started, _, _ := x.disp.acquire(s, func() {}, false)
		return started
	})
}

// t14Idle waits until the membership operations of s are all done (the answer of a join has been delivered, which
// may re-send it to a newer connection of the session: a test that drops the connection waits for that first).
func t14Idle(t *testing.T, x *t14, s *Session) {
	t.Helper()
	t14TakeSlot(t, x, s)
	x.disp.handOver(s)
}

// nextIce reads a webrtc.ice relay and returns its candidate.
func (cl *t09Client) nextIce() string {
	cl.t.Helper()
	var ice protocol.WebRTCIce
	if err := json.Unmarshal(cl.nextOf("webrtc.ice").Payload, &ice); err != nil {
		cl.t.Fatal(err)
	}
	return ice.Candidate
}

// R1: a resume racing with hub.endSession (here: room.single_session_per_identity, the one caller today). The
// connection that resumed a moment ago is closed with the code of the hub: no client is left with welcome{resumed:true} and silence.
func TestResumeRacingWithEndSessionDoesNotLeaveAHalfSession(t *testing.T) {
	ann := t14Ident("oidc|ann")
	x := newT14(t, room.Config{SingleSessionPerIdentity: true})
	old := x.roomAs(ann, "room-a", "Ann1")
	x.drop(old)
	hold, release := x.gate.hold("resume")
	x.release = release
	nb, env := x.resumeAs(old.w.ResumeToken, ann)
	if env.Type != "session.welcome" {
		t.Fatalf("resume: %s %s", env.Type, env.Payload)
	}
	select {
	case <-hold.entered:
	case <-time.After(t07Wait):
		t.Fatal("ResumeCmd never submitted")
	}
	// While the ResumeCmd is on its way, the same identity joins again: the hub supersedes the older session.
	nw := x.dialAs(ann)
	nw.join("room-a", "Ann2")
	nw.recvType("room.joined")
	release()
	frames, code := nb.readUntilClose()
	if code != int(protocol.CloseSuperseded) {
		t.Fatalf("the resumed connection of an ended session: frames %v, close %d, want 4007", t09Types(frames), code)
	}
	if x.h.Sessions().Get(old.w.SessionID) != nil {
		t.Fatal("the session is still registered")
	}
}

// R2 (i): relays refused by a connection that is closing with a resumable code (4008) are lost, and the welcome of
// the resume says so.
func TestGraceRelaysLostWhileClosingWith4008AreReportedAsTruncated(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	b.sess().Conn().Close(protocol.CloseSlowConsumer, "slow_consumer") // what conn.Send does at an overflow
	hub := x.roomHub("room-a")
	for i := range 3 {
		t14Relay(t, hub, a, b, i)
	}
	t14Sync(t, hub) // the hub has offered the three relays to the connection that is closing
	if _, code := b.readUntilClose(); code != int(protocol.CloseSlowConsumer) {
		t.Fatalf("close %d", code)
	}
	t07Eventually(t, "grace", func() bool { s := x.h.Sessions().Get(b.w.SessionID); return s != nil && s.InGrace() })
	nb, w := x.resume(b.w.ResumeToken)
	if !w.ReplayTruncated {
		t.Fatal("3 relays were refused by the closing connection and the welcome says replayTruncated=false")
	}
	nb.nextOf("room.joined")
}

// R2 (ii): the session is resumed from another tab while the older connection is still bound (half-open TCP, a duplicate
// tab). The relays the hub offers between the registry binding the new connection and the ResumeCmd are kept.
func TestResumeOfALiveSessionKeepsTheRelaysThatCameBeforeTheHubBoundIt(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	hold, release := x.gate.hold("resume")
	x.release = release
	nb, w := x.resume(b.w.ResumeToken) // b's connection is live: it is superseded (4007)
	select {
	case <-hold.entered:
	case <-time.After(t07Wait):
		t.Fatal("ResumeCmd never submitted")
	}
	hub := x.roomHub("room-a")
	t14Relay(t, hub, a, b, 1)
	t14Relay(t, hub, a, b, 2)
	t14Sync(t, hub) // the hub still holds the superseded connection
	release()
	if w.ReplayTruncated {
		t.Fatal("nothing was lost before the resume")
	}
	nb.nextOf("room.joined")
	if got := []string{nb.nextIce(), nb.nextIce()}; fmt.Sprint(got) != "[candidate:1 candidate:2]" {
		t.Fatalf("replayed relays = %v", got)
	}
	nb.requireQuiet()
}

// The verdict of a truncated grace does not leak into the resume of a live session from another tab.
func TestResumeFromAnotherTabAfterATruncatedGraceIsNotTruncated(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	x.drop(b)
	a.nextOf("room.peer.updated")
	hub := x.roomHub("room-a")
	for i := range room.GraceBufferMessages + 5 {
		t14Relay(t, hub, a, b, i)
	}
	t14Sync(t, hub)
	nb, w := x.resume(b.w.ResumeToken)
	if !w.ReplayTruncated {
		t.Fatal("the grace was truncated")
	}
	nb.nextOf("room.joined")
	for range room.GraceBufferMessages {
		nb.nextOf("webrtc.ice")
	}
	nb.requireQuiet()
	nc, w2 := x.resume(w.ResumeToken) // nb is live: a duplicate tab
	if w2.ReplayTruncated {
		t.Fatal("the resume of a live session carried the verdict of the grace before it")
	}
	nc.nextOf("room.joined")
}

// R5 (mm), end to end: the connection dies, the hub does not know yet (ConnLostCmd is on its way), the relays it
// sends meanwhile are replayed after the resume.
func TestGraceRelaysSentBetweenTheLossAndTheHubKnowingAreReplayed(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	hold, release := x.gate.hold("lost")
	x.release = release
	_ = b.c.CloseNow()
	select {
	case <-hold.entered:
	case <-time.After(t07Wait):
		t.Fatal("ConnLostCmd never submitted")
	}
	hub := x.roomHub("room-a")
	t14Relay(t, hub, a, b, 1)
	t14Relay(t, hub, a, b, 2)
	t14Sync(t, hub) // the hub still holds the dead connection
	release()
	nb, w := x.resume(b.w.ResumeToken)
	if w.ReplayTruncated {
		t.Fatal("nothing was lost")
	}
	nb.nextOf("room.joined")
	if got := []string{nb.nextIce(), nb.nextIce()}; fmt.Sprint(got) != "[candidate:1 candidate:2]" {
		t.Fatalf("replayed relays = %v", got)
	}
}

// R4: the operation of a resume that runs late, after the connection was lost and resumed again, must not bind the
// member to the newer connection before ITS welcome: it finds another connection than the one it was called for and does
// nothing; the newer resume has its own operation.
func TestResumeOperationOfASupersededConnectionDoesNothing(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	x.drop(b)
	a.nextOf("room.peer.updated")
	s := b.sess()
	t14TakeSlot(t, x, s) // the FIFO of the session is busy
	x.gate.hold("none")  // forgets the log
	nb1, w1 := x.resume(b.w.ResumeToken)
	lost := x.rooms.count(&x.rooms.lost)
	_ = nb1.c.CloseNow()
	t07Eventually(t, "the second loss", func() bool { return x.rooms.count(&x.rooms.lost) == lost+1 })
	nb2, _ := x.resume(w1.ResumeToken)
	// The second loss is not told to the hub: the session has a live connection again when its operation runs.
	want := []string{"room-a:resume:" + string(s.Conn().ID())}
	x.disp.handOver(s) // the queued operations run, in order
	nb2.nextOf("room.joined")
	t07Eventually(t, "the commands", func() bool { return len(x.gate.commands()) >= len(want) })
	if got := x.gate.commands(); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("commands = %v, want %v: the late operation of the first resume bound the member to the newer connection", got, want)
	}
	nb2.requireQuiet()
}

// The loss of a connection that is over before the hub is told (the new connection came in between the detach and the
// call, or the FIFO was busy) is not told: the member would stay "reconnecting" on a live connection. The relays of
// that interval, held by the dead connection's grace buffer, are still replayed by the resume.
func TestResumeLossThatIsOverBeforeTheHubIsToldIsNotTold(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	hub := x.roomHub("room-a")
	t14TakeSlot(t, x, b.sess()) // the FIFO of the session is busy: the loss and the resume queue up in this order
	x.gate.hold("none")         // forgets the log
	x.drop(b)
	t14Relay(t, hub, a, b, 1) // the hub still holds the dead connection
	t14Sync(t, hub)
	nb, w := x.resume(b.w.ResumeToken)
	if w.ReplayTruncated {
		t.Fatal("nothing was lost")
	}
	x.disp.handOver(b.sess())
	nb.nextOf("room.joined")
	if got := nb.nextIce(); got != "candidate:1" {
		t.Fatalf("replayed relay = %s", got)
	}
	want := []string{"room-a:resume:" + string(b.sess().Conn().ID())}
	if got := x.gate.commands(); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("commands = %v, want %v", got, want)
	}
	a.requireQuiet() // nobody was told that Bob was reconnecting, or that he is back
	nb.requireQuiet()
}

// R5 (mg): a connection event is never refused for a full queue (requests are, at 8): twelve pending operations all run.
func TestResumeConnectionEventsAreNotLimitedToEightPending(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice")
	s := cs[0].sess()
	t14TakeSlot(t, x, s)
	var n atomic.Int32
	for range 12 {
		x.disp.enqueue(s, func() { n.Add(1) })
	}
	x.disp.handOver(s)
	t07Eventually(t, "the pending operations", func() bool { return n.Load() == 12 })
}

// ---- hub.endSession in every state of the connection ----

// TestGraceEndSessionEndsTheSessionInEveryStateOfTheConnection is the contract of hub.endSession (room/grace.go): after
// EndSession the session cannot be resumed, also with 4007 and also when the connection is closing with another
// code or no longer known to the hub.
func TestGraceEndSessionEndsTheSessionInEveryStateOfTheConnection(t *testing.T) {
	resumeExpired := func(t *testing.T, e *t07Env, token string) {
		t.Helper()
		c, _, err := e.dial(t07Dial{query: "t=" + e.ticket("127.0.0.1")})
		if err != nil {
			t.Fatal(err)
		}
		t07Send(t, c, "session.resume", json.RawMessage(fmt.Sprintf(`{"resumeToken":%q,"protocol":{"major":1,"minor":0},"client":{"app":"aedes-web","version":"2.0.0"}}`, token)))
		if env := t07Read(t, c); env.Type != "ack" || !strings.Contains(string(env.Payload), string(protocol.CodeSessionResumeExpired)) {
			t.Fatalf("resume after the end of the session: %s %s", env.Type, env.Payload)
		}
	}
	t.Run("a live connection, with a code that a plain close treats as resumable (4007)", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		_, w := e.handshake(c)
		cnServerConn(t, e).EndSession(protocol.CloseSuperseded, "superseded")
		if got := t07Close(c); got != int(protocol.CloseSuperseded) {
			t.Fatalf("client saw %d", got)
		}
		t07Eventually(t, "session ended", func() bool { return e.rooms.count(&e.rooms.ended) == 1 })
		if e.rooms.count(&e.rooms.lost) != 0 || e.h.Sessions().Get(w.SessionID) != nil {
			t.Fatal("the session was given a grace")
		}
		resumeExpired(t, e, w.ResumeToken)
	})
	t.Run("a connection already closing with another code (4008)", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		_, w := e.handshake(c)
		srv := cnServerConn(t, e)
		srv.Close(protocol.CloseSlowConsumer, "slow_consumer")
		srv.EndSession(protocol.CloseKicked, "kicked")
		if got := t07Close(c); got != int(protocol.CloseSlowConsumer) {
			t.Fatalf("client saw %d: the code on the wire stays the first one", got)
		}
		t07Eventually(t, "session ended", func() bool { return e.rooms.count(&e.rooms.ended) == 1 })
		if e.rooms.count(&e.rooms.lost) != 0 {
			t.Fatal("the session was given a grace although the end was requested")
		}
		resumeExpired(t, e, w.ResumeToken)
	})
	t.Run("a dead connection that the hub does not know yet", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		_, w := e.handshake(c)
		srv := cnServerConn(t, e)
		_ = c.CloseNow()
		t07Eventually(t, "grace", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
		srv.EndSession(protocol.CloseKicked, "kicked") // the hub still holds the connection
		if e.h.Sessions().Get(w.SessionID) != nil || e.rooms.count(&e.rooms.ended) != 1 {
			t.Fatal("the request did not reach the session in grace")
		}
		resumeExpired(t, e, w.ResumeToken)
	})
	t.Run("a session in grace, through its buffer", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		_, w := e.handshake(c)
		_ = c.CloseNow()
		t07Eventually(t, "grace", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
		e.h.Sessions().Get(w.SessionID).GraceSink().(room.SessionEnder).EndSession(protocol.CloseKicked, "kicked")
		if e.h.Sessions().Get(w.SessionID) != nil {
			t.Fatal("the session is still there")
		}
		resumeExpired(t, e, w.ResumeToken)
	})
	t.Run("a session that resumed a moment ago: its new connection is closed with the code", func(t *testing.T) {
		e := newT07(t)
		c := e.connect()
		_, w := e.handshake(c)
		s := e.h.Sessions().Get(w.SessionID)
		_ = c.CloseNow()
		t07Eventually(t, "grace", func() bool { return e.rooms.count(&e.rooms.lost) == 1 })
		sink := s.GraceSink() // what the hub holds until it is told about the resume
		c2, _, err := e.dial(t07Dial{query: "t=" + e.ticket("127.0.0.1")})
		if err != nil {
			t.Fatal(err)
		}
		t07Send(t, c2, "session.resume", json.RawMessage(fmt.Sprintf(`{"resumeToken":%q,"protocol":{"major":1,"minor":0},"client":{"app":"aedes-web","version":"2.0.0"}}`, w.ResumeToken)))
		if env := t07Read(t, c2); env.Type != "session.welcome" {
			t.Fatalf("resume: %s", env.Type)
		}
		sink.(room.SessionEnder).EndSession(protocol.CloseBanned, "banned")
		if got := t07Close(c2); got != int(protocol.CloseBanned) {
			t.Fatalf("the resumed connection saw %d, want 4005", got)
		}
	})
	t.Run("the request arrives between the end of the reader and the detach", func(t *testing.T) {
		tc := cnNew(t)
		reg := NewSessionRegistry(room.NewFakeClock(time.Unix(1_800_000_000, 0)))
		s, _, err := reg.Create(auth.ConnectIdentity{}, netip.MustParseAddr("192.0.2.1"), tc.conn, "")
		if err != nil {
			t.Fatal(err)
		}
		tc.EndSession(protocol.CloseSuperseded, "superseded")
		if reg.Detach(s, tc.conn, true) || !s.Ended() {
			t.Fatal("a session whose end was requested entered a grace")
		}
	})
}

func TestGraceNextGraceCarriesWhatTheLastBufferHeldAndSaidTruncated(t *testing.T) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	reg := NewSessionRegistry(clk)
	conn := &t09Rec{}
	s, tok, err := reg.Create(auth.ConnectIdentity{}, netip.MustParseAddr("192.0.2.1"), conn, "")
	if err != nil {
		t.Fatal(err)
	}
	reg.Detach(s, conn, true)
	first := s.GraceSink().(*room.GraceSink)
	first.SetLimits(1, 1<<20)
	first.Send(room.OutboundFrame{Bytes: []byte("a"), Relay: true})
	first.Send(room.OutboundFrame{Bytes: []byte("b"), Relay: true}) // "a" is dropped: truncated
	conn2 := &t09Rec{}
	if _, _, _, err := reg.Resume(tok, auth.ConnectIdentity{}, conn2, ""); err != nil {
		t.Fatal(err)
	}
	reg.Detach(s, conn2, true) // the connection of the resume dies before the hub drained the first buffer
	second := s.GraceSink().(*room.GraceSink)
	first.Send(room.OutboundFrame{Bytes: []byte("c"), Relay: true}) // the hub still holds the first one
	frames, truncated, _ := second.Drain()
	var got []string
	for _, f := range frames {
		got = append(got, string(f.Bytes))
	}
	if fmt.Sprint(got) != "[b c]" || !truncated {
		t.Fatalf("second buffer = %v truncated=%v, want [b c] and truncated", got, truncated)
	}
}

// ---- the seams with the moderation, the lobby and the annotations (round 3) ----

// ackOf reads frames until the answer to id and returns it (the pushes that came first are dropped).
func (cl *t09Client) ackOf(id string) protocol.Ack {
	cl.t.Helper()
	a, _ := cl.ackWithPushes(id)
	return a
}

// ackWithPushes is ackOf that also returns the frames that came before the answer (the pushes it caused).
func (cl *t09Client) ackWithPushes(id string) (protocol.Ack, []protocol.Envelope) {
	cl.t.Helper()
	var before []protocol.Envelope
	for range 40 {
		env := cl.recv()
		if env.AckOf == id {
			return t09Ack(cl.t, env), before
		}
		before = append(before, env)
	}
	cl.t.Fatalf("no answer to %s", id)
	return protocol.Ack{}, nil
}

// requireExpired requires the answer of a resume to be session.resume_expired.
func requireExpired(t *testing.T, env protocol.Envelope) {
	t.Helper()
	if env.Type != "ack" || !strings.Contains(string(env.Payload), string(protocol.CodeSessionResumeExpired)) {
		t.Fatalf("resume: %s %s, want session.resume_expired", env.Type, env.Payload)
	}
}

func TestKickAndBanOfAMemberInGraceAreNotResumable(t *testing.T) {
	for _, tc := range []struct {
		name string
		kind protocol.MessageType
		pay  any
	}{
		{"kick", "moderation.kick", protocol.ModerationKick{}},
		{"ban", "moderation.ban", protocol.ModerationBan{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			x := newT14(t, room.Config{})
			cs := x.room("room-a", "Alice", "Bob")
			a, b := cs[0], cs[1]
			x.drop(b)
			a.nextOf("room.peer.updated")
			if ack := a.ackOf(a.send(tc.kind, "room-a", b.w.PeerID, tc.pay)); !ack.OK {
				t.Fatalf("ack = %+v", ack)
			}
			t07Eventually(t, "the session to end", func() bool { return x.h.Sessions().Get(b.w.SessionID) == nil })
			_, env := x.resumeAs(b.w.ResumeToken, auth.ConnectIdentity{})
			requireExpired(t, env)
			if x.mgr.IsMember("room-a", room.SessionID(b.w.SessionID)) {
				t.Fatal("still a member")
			}
		})
	}
}

// A target whose queue is full has been closed with 4008 by the refused send of session.kicked; the kick still ends its
// session: no grace, no resume.
func TestKickOfAMemberWithAFullQueueIsNotResumable(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	b.sess().Conn().Close(protocol.CloseSlowConsumer, "slow_consumer") // what a full queue does
	lost := x.rooms.count(&x.rooms.lost)
	if ack := a.ackOf(a.send("moderation.kick", "room-a", b.w.PeerID, protocol.ModerationKick{})); !ack.OK {
		t.Fatalf("ack = %+v", ack)
	}
	if _, code := b.readUntilClose(); code != int(protocol.CloseSlowConsumer) {
		t.Fatalf("close %d: the first code stays on the wire", code)
	}
	t07Eventually(t, "the session to end", func() bool { return x.h.Sessions().Get(b.w.SessionID) == nil })
	if x.rooms.count(&x.rooms.lost) != lost {
		t.Fatal("the kicked session was given a grace")
	}
	_, env := x.resumeAs(b.w.ResumeToken, auth.ConnectIdentity{})
	requireExpired(t, env)
}

// waiterRoom is a room with a lobby: Alice is the host, the others wait.
func (x *t14) waiter(roomID, name string) *t09Client {
	x.t.Helper()
	w := x.dial()
	w.n = 0 // the first join of every client of the harness carries the same client uuid
	w.join(roomID, name)
	w.recvType("lobby.waiting")
	t14Idle(x.t, x, w.sess())
	return w
}

func TestEjectAllEndsTheSessionsOfWaitersLiveAndInGrace(t *testing.T) {
	x := newT14(t, room.Config{LobbyDefault: true})
	host := x.dial()
	host.join("room-a", "Alice")
	host.recvType("room.joined")
	t14Idle(t, x, host.sess())
	live, lost := x.waiter("room-a", "Live"), x.waiter("room-a", "Lost")
	x.drop(lost)
	if ack := host.ackOf(host.send("moderation.eject_all", "room-a", "", protocol.ModerationEjectAll{})); !ack.OK {
		t.Fatalf("ack = %+v", ack)
	}
	if _, code := live.readUntilClose(); code != int(protocol.CloseKicked) {
		t.Fatalf("the live waiter saw %d", code)
	}
	t07Eventually(t, "both sessions to end", func() bool {
		return x.h.Sessions().Get(live.w.SessionID) == nil && x.h.Sessions().Get(lost.w.SessionID) == nil
	})
	_, env := x.resumeAs(lost.w.ResumeToken, auth.ConnectIdentity{})
	requireExpired(t, env)
}

// A waiter whose connection is lost and that leaves the lobby meanwhile (rejected, timed out) is told when it comes back:
// its session is alive, in no room, and the word it missed is the first frame after the welcome.
func TestResumeOfALobbyWaiterThatWasRejectedInGracePlaysTheRejection(t *testing.T) {
	for _, tc := range []struct {
		name   string
		reason protocol.LobbyRejectReason
		do     func(x *t14, host, bob *t09Client)
	}{
		{"rejected", protocol.LobbyRejectedByPresenter, func(x *t14, host, bob *t09Client) {
			if ack := host.ackOf(host.send("lobby.reject", "room-a", bob.w.PeerID, protocol.LobbyReject{})); !ack.OK {
				t.Fatalf("ack = %+v", ack)
			}
		}},
		{"timed out", protocol.LobbyRejectedTimeout, func(x *t14, host, bob *t09Client) {
			x.clk.Advance(11 * time.Second)
			host.recvType("lobby.list")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			x := newT14(t, room.Config{LobbyDefault: true, LobbyMaxWait: 10 * time.Second})
			host := x.dial()
			host.join("room-a", "Alice")
			host.recvType("room.joined")
			bob := x.waiter("room-a", "Bob")
			host.recvType("lobby.list")
			t14Idle(t, x, host.sess())
			x.drop(bob)
			// drop returns when the loss is queued, not when the hub knows it: what the hub is told next (a rejection, the
			// lobby timeout) must find the waiter already "reconnecting", or the loss reaches a hub that has released the
			// waiter and the session ends as a ghost (session.resume_expired). The idle slot is the hub's answer.
			t14Idle(t, x, bob.sess())
			tc.do(x, host, bob)
			nb, w := x.resume(bob.w.ResumeToken)
			if w.SessionID != bob.w.SessionID {
				t.Fatalf("welcome = %+v", w)
			}
			rej := jtDecode[protocol.LobbyRejected](t, nb.nextOf("lobby.rejected").Payload)
			if rej.Reason != tc.reason {
				t.Fatalf("reason = %s, want %s", rej.Reason, tc.reason)
			}
			nb.requireQuiet()
			s := x.h.Sessions().Get(bob.w.SessionID)
			if s == nil || s.Ended() || s.Membership() != nil {
				t.Fatalf("the session after the rejection: %v", s)
			}
		})
	}
}

func TestResumeOfALobbyWaiterRefusedAtTheAdmissionInGracePlaysTheDenial(t *testing.T) {
	x := newT14(t, room.Config{LobbyDefault: true})
	host := x.dial()
	host.join("room-a", "Alice")
	host.recvType("room.joined")
	t14Idle(t, x, host.sess())
	// Mem is a verified guest (no lobby) of the same browser as Bob (the same client uuid): banning Mem bans Bob.
	mem := x.dialAs(t14Ident("oidc|mem"))
	mem.n = 0 // the first join of every client of the harness carries the same client uuid
	mem.join("room-a", "Mem")
	mem.recvType("room.joined")
	host.recvType("room.peer.joined")
	bob := x.waiter("room-a", "Bob")
	host.recvType("lobby.list")
	t14Idle(t, x, mem.sess())
	x.drop(bob)
	t14Idle(t, x, bob.sess()) // the hub knows the loss before the ban and the accept (see the rejected-in-grace test)
	if ack := host.ackOf(host.send("moderation.ban", "room-a", mem.w.PeerID, protocol.ModerationBan{})); !ack.OK {
		t.Fatalf("ban: %+v", ack)
	}
	ack := host.ackOf(host.send("lobby.accept", "room-a", bob.w.PeerID, protocol.LobbyAccept{}))
	if !ack.OK || !strings.Contains(string(ack.Result), `"changed":false`) {
		t.Fatalf("accept = %+v %s", ack, ack.Result)
	}
	nb, _ := x.resume(bob.w.ResumeToken)
	den := jtDecode[protocol.RoomDenied](t, nb.nextOf("room.denied").Payload)
	if den.Reason != protocol.DenyBanned {
		t.Fatalf("denied = %+v", den)
	}
	nb.requireQuiet()
}

func TestResumeOfALobbyWaiterAdmittedInGraceGetsTheSnapshot(t *testing.T) {
	x := newT14(t, room.Config{LobbyDefault: true})
	host := x.dial()
	host.join("room-a", "Alice")
	host.recvType("room.joined")
	bob := x.waiter("room-a", "Bob")
	host.recvType("lobby.list")
	t14Idle(t, x, host.sess())
	x.drop(bob)
	t14Idle(t, x, bob.sess()) // the hub knows the loss before the accept (see the rejected-in-grace test)
	ack, pushes := host.ackWithPushes(host.send("lobby.accept", "room-a", bob.w.PeerID, protocol.LobbyAccept{}))
	if !ack.OK {
		t.Fatalf("accept = %+v", ack)
	}
	// the others see Bob join and, right after, reconnecting
	var seen []string
	for _, env := range pushes {
		switch env.Type {
		case "room.peer.joined":
			seen = append(seen, "joined")
		case "room.peer.updated":
			if peer, st := t14Connection(t, env); peer == bob.w.PeerID {
				seen = append(seen, string(st))
			}
		}
	}
	if fmt.Sprint(seen) != "[joined reconnecting]" {
		t.Fatalf("host was told %v", seen)
	}
	nb, _ := x.resume(bob.w.ResumeToken)
	j := jtJoined(t, nb.nextOf("room.joined"))
	if !j.Resumed || j.Self.PeerID != bob.w.PeerID || j.Self.Connection != protocol.ConnOnline {
		t.Fatalf("snapshot = %+v", j.Self)
	}
	if peer, st := t14Connection(t, host.recvType("room.peer.updated")); peer != bob.w.PeerID || st != protocol.ConnOnline {
		t.Fatalf("host was told %s %s", peer, st)
	}
	if m := nb.sess().Membership(); m == nil || m.Waiting() {
		t.Fatalf("membership after the admission = %v", m)
	}
}

// A moderation action sent while the target is in its grace is played after the snapshot of the resume.
func TestResumeReplaysAModerationActionSentDuringTheGrace(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	x.drop(b)
	a.nextOf("room.peer.updated")
	id := a.send("moderation.mute", "room-a", b.w.PeerID, protocol.ModerationMute{})
	ack := a.ackOf(id)
	if !ack.OK || !strings.Contains(string(ack.Result), b.w.PeerID) {
		t.Fatalf("mute = %+v %s: a member in grace is affected", ack, ack.Result)
	}
	nb, _ := x.resume(b.w.ResumeToken)
	nb.nextOf("room.joined")
	mute := nb.nextOf("moderation.mute")
	if mute.SenderID != a.w.PeerID || mute.TargetPeerID != b.w.PeerID {
		t.Fatalf("mute = %+v", mute)
	}
}

// The hub releases the waiter between the moment the resume operation read the pointer and the ResumeCmd: the hub no
// longer has a waiter, but the session is no ghost, it has the rejection to play.
func TestResumeOfAWaiterRejectedBetweenTheWelcomeAndTheResumeCommandPlaysTheRejection(t *testing.T) {
	x := newT14(t, room.Config{LobbyDefault: true})
	host := x.dial()
	host.join("room-a", "Alice")
	host.recvType("room.joined")
	bob := x.waiter("room-a", "Bob")
	host.recvType("lobby.list")
	t14Idle(t, x, host.sess())
	x.drop(bob)
	hold, release := x.gate.hold("resume")
	x.release = release
	nb, _ := x.resume(bob.w.ResumeToken)
	select {
	case <-hold.entered:
	case <-time.After(t07Wait):
		t.Fatal("ResumeCmd never submitted")
	}
	if ack := host.ackOf(host.send("lobby.reject", "room-a", bob.w.PeerID, protocol.LobbyReject{})); !ack.OK {
		t.Fatalf("reject = %+v", ack)
	}
	release()
	if rej := jtDecode[protocol.LobbyRejected](t, nb.nextOf("lobby.rejected").Payload); rej.Reason != protocol.LobbyRejectedByPresenter {
		t.Fatalf("rejected = %+v", rej)
	}
	nb.requireQuiet()
	if s := x.h.Sessions().Get(bob.w.SessionID); s == nil || s.Membership() != nil {
		t.Fatalf("the session after the rejection: %v", s)
	}
}

// ---- the time limit (round 4) ----

// timeLimitHost joins the host of a room whose limit is 10 s (the grace of a session is 30 s, so the limit runs out
// inside it).
func (x *t14) timeLimitHost(roomID string) *t09Client {
	x.t.Helper()
	host := x.dial()
	p := t10JoinPayload("Alice", 1)
	p.DurationSec = 10
	host.send("room.join", roomID, "", p)
	host.recvType("room.joined")
	t14Idle(x.t, x, host.sess())
	return host
}

func TestResumeDuringTheTimeLimitGraceIsToldWhenItWillBeDisconnected(t *testing.T) {
	x := newT14(t, room.Config{})
	host := x.timeLimitHost("room-a")
	bob := x.dial()
	bob.join("room-a", "Bob")
	bob.recvType("room.joined")
	host.recvType("room.peer.joined")
	t14Idle(t, x, bob.sess())
	x.drop(bob)
	host.nextOf("room.peer.updated")
	x.clk.Advance(10 * time.Second)
	hostEnded := jtDecode[protocol.TimeLimitEnded](t, host.recvType("room.timelimit.ended").Payload)
	x.clk.Advance(3 * time.Second)
	nb, _ := x.resume(bob.w.ResumeToken)
	nb.nextOf("room.joined")
	end := jtDecode[protocol.TimeLimitEnded](t, nb.nextOf("room.timelimit.ended").Payload)
	if end != hostEnded {
		t.Fatalf("the resumed member was told %+v, the others %+v: disconnectAt is not recomputed", end, hostEnded)
	}
}

// The members and the waiters in grace when the limit runs out have their sessions ended with the room: a resume afterwards
// is session.resume_expired.
func TestResumeAfterTheTimeLimitClosedTheRoomIsExpired(t *testing.T) {
	x := newT14(t, room.Config{LobbyDefault: true})
	host := x.timeLimitHost("room-a")
	mem := x.dialAs(t14Ident("oidc|mem")) // verified: no lobby
	mem.join("room-a", "Mem")
	mem.recvType("room.joined")
	host.recvType("room.peer.joined")
	wait := x.waiter("room-a", "Waiter")
	host.recvType("lobby.list")
	t14Idle(t, x, mem.sess())
	x.drop(mem)
	x.drop(wait)
	x.clk.Advance(10 * time.Second)
	host.recvType("room.timelimit.ended") // the hub has handled the deadline and armed the grace
	x.clk.Advance(15 * time.Second)
	t07Eventually(t, "the sessions to end", func() bool {
		return x.h.Sessions().Get(mem.w.SessionID) == nil && x.h.Sessions().Get(wait.w.SessionID) == nil
	})
	for _, c := range []*t09Client{mem, wait} {
		ident := auth.ConnectIdentity{}
		if c == mem {
			ident = t14Ident("oidc|mem")
		}
		_, env := x.resumeAs(c.w.ResumeToken, ident)
		requireExpired(t, env)
	}
	left := map[room.PeerID]room.PeerLeft{}
	for range 2 { // the host and the member in grace
		pl := x.events.next(t)
		left[pl.Peer] = pl
	}
	if pl := left[room.PeerID(mem.w.PeerID)]; pl.Reason != protocol.LeaveTimeLimit {
		t.Fatalf("PeerLeft of the member in grace: %+v (all %+v)", pl, left)
	}
}

// ---- the review of round 2 ----

// N1, end to end with the real chain of the registry: the connection of a resume dies before the hub drained the first
// buffer, so the registry chains sink1 -> sink2 (Detach) and the hub, which still holds sink1, is told ConnLost(sink2).
// The relays of the first grace, the ones sent while the hub still held sink1 and the ones of the rest of the grace
// are all replayed.
func TestGraceSecondLossWithTheRegistryChainKeepsTheRelaysOfBothBuffers(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	a, b := cs[0], cs[1]
	hub := x.roomHub("room-a")
	x.drop(b)
	a.nextOf("room.peer.updated")
	t14Relay(t, hub, a, b, 1) // the first grace
	t14Sync(t, hub)
	t14TakeSlot(t, x, b.sess()) // the FIFO is busy: the resume operation and the second loss queue up
	x.gate.hold("none")
	nb1, w1 := x.resume(b.w.ResumeToken) // freezes sink1
	lost := x.rooms.count(&x.rooms.lost)
	_ = nb1.c.CloseNow()
	t07Eventually(t, "the second loss", func() bool { return x.rooms.count(&x.rooms.lost) == lost+1 })
	t14Relay(t, hub, a, b, 2) // the hub still holds sink1: it is chained to sink2
	t14Sync(t, hub)
	x.disp.handOver(b.sess()) // the second ConnLostCmd reaches the hub now: the session is in grace
	t07Eventually(t, "ConnLostCmd of the second loss", func() bool { return len(x.gate.commands()) >= 1 })
	t14Relay(t, hub, a, b, 3) // the rest of the grace
	t14Sync(t, hub)
	nb2, w2 := x.resume(w1.ResumeToken)
	if w2.ReplayTruncated {
		t.Fatal("nothing was lost: the verdict must say so")
	}
	nb2.nextOf("room.joined")
	if got := []string{nb2.nextIce(), nb2.nextIce(), nb2.nextIce()}; fmt.Sprint(got) != "[candidate:1 candidate:2 candidate:3]" {
		t.Fatalf("replayed relays = %v: the relays of the first buffer or of the chain were lost", got)
	}
	nb2.requireQuiet()
}

// N2: the hub ended the session of a member whose connection is still bound (a kick: EndSession on the connection,
// dropMember) and a resume with the same token comes in before the reader has ended: the session is over, the answer is
// session.resume_expired, not a welcome followed by a close.
func TestResumeAfterEndSessionOnALiveConnectionIsExpired(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	b := cs[1]
	ender, ok := b.sess().Conn().(room.SessionEnder)
	if !ok {
		t.Fatal("the connection is not a SessionEnder")
	}
	ender.EndSession(protocol.CloseKicked, "kicked") // the client does not read: the close handshake hangs
	nb, env := x.resumeAs(b.w.ResumeToken, auth.ConnectIdentity{})
	requireExpired(t, env)
	_ = nb
	if x.h.Sessions().Get(b.w.SessionID) != nil {
		t.Fatal("the session is still registered")
	}
	_, env = x.resumeAs(b.w.ResumeToken, auth.ConnectIdentity{}) // and it stays expired
	requireExpired(t, env)
}

// N3 (x19): a resume from another tab, while the older connection is still bound and had lost a relay, says so.
func TestResumeFromAnotherTabSaysTruncatedWhenTheOlderConnectionLostARelay(t *testing.T) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	reg := NewSessionRegistry(clk)
	tc := cnNew(t)
	s, tok, err := reg.Create(auth.ConnectIdentity{}, netip.MustParseAddr("192.0.2.1"), tc.conn, "")
	if err != nil {
		t.Fatal(err)
	}
	tc.Close(protocol.CloseSlowConsumer, "slow_consumer")
	if tc.Send(room.OutboundFrame{Bytes: []byte("r"), Relay: true}) { // refused: closing, not handed over
		t.Fatal("a closing connection accepted a relay")
	}
	if _, _, _, err := reg.Resume(tok, auth.ConnectIdentity{}, &t09Rec{}, ""); err != nil {
		t.Fatal(err)
	}
	if !s.ReplayTruncated() {
		t.Fatal("the relay lost by the older connection is not declared")
	}
}

// N3 (x13): a relay whose write failed on a connection that was handed over goes to the grace buffer (at least once).
func TestGraceFailedWriteOfARelayGoesToTheGraceBuffer(t *testing.T) {
	tc := cnNew(t)
	tc.f.blockWrite.Store(true)
	tc.start()
	sink := room.NewGraceSink("g", tc.RemoteIP(), nil)
	tc.Send(room.OutboundFrame{Bytes: []byte("r1"), Relay: true})
	cnReceive(t, tc.f.writeStarted, "write start") // the frame is in flight
	tc.divert(sink)
	tc.dl.Advance(defaultWriteTimeout) // the write deadline fires: the write fails
	cnWait(t, "the relay in the grace buffer", func() bool { n, _ := sink.Buffered(); return n == 1 })
	tc.finish()
}

// N4: the room port is given the connection the welcome went to. An operation for a connection that is no longer the
// one of the session does nothing, whatever the session says now.
func TestResumeRoomPortUsesTheConnectionTheHandlerGave(t *testing.T) {
	x := newT14(t, room.Config{})
	cs := x.room("room-a", "Alice", "Bob")
	b := cs[1]
	s := b.sess()
	stale := &t09Rec{} // a connection of an earlier resume
	x.gate.hold("none")
	x.disp.ConnectionResumed(s, stale)
	t14Idle(t, x, s)
	if got := x.gate.commands(); len(got) != 0 {
		t.Fatalf("a resume of a connection that is not the session's reached the hub: %v", got)
	}
	cur := s.Conn()
	x.disp.ConnectionResumed(s, cur)
	t14Idle(t, x, s)
	t07Eventually(t, "the resume of the current connection", func() bool { return len(x.gate.commands()) == 1 })
	if got := x.gate.commands(); got[0] != "room-a:resume:"+string(cur.ID()) {
		t.Fatalf("commands = %v", got)
	}
	b.recvType("room.joined") // the snapshot of the resume (b's connection is the same live one)
}
