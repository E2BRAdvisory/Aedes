package room_test

import (
	"fmt"
	"net/netip"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the resume grace (P2-T14): ConnLostCmd, ResumeCmd, the grace sink, the departure after the
// grace, hub.endSession, room.single_session_per_identity and session.token.refresh. Helpers carry the gr prefix.

// grSink is a room.GraceSink that records the closes the hub asked for (what ends the session in production).
type grSink struct {
	*room.GraceSink
	mu     sync.Mutex
	closes []protocol.CloseCode
}

func (g *grSink) closed() []protocol.CloseCode {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]protocol.CloseCode(nil), g.closes...)
}

func grNewSink(id string) *grSink {
	g := &grSink{}
	g.GraceSink = room.NewGraceSink(room.ConnID("grace-"+id), netip.MustParseAddr("127.0.0.1"), func(code protocol.CloseCode, _ string) {
		g.mu.Lock()
		g.closes = append(g.closes, code)
		g.mu.Unlock()
	})
	return g
}

// grLose tells the hub that the connection of c is gone and returns its sink and the answer.
func (e *jtEnv) grLose(hub room.RoomHub, c *jtClient) (*grSink, room.Reply[room.SessionConnResult]) {
	e.t.Helper()
	g := grNewSink(string(c.sid))
	ch := room.NewReply[room.SessionConnResult]()
	if err := hub.Submit(bg(), room.ConnLostCmd{Session: c.sid, At: e.h.Clock.Now(), Sink: g.GraceSink, Reply: ch}); err != nil {
		e.t.Fatalf("submit: %v", err)
	}
	rep, err := room.Await(bg(), hub, ch)
	if err != nil {
		e.t.Fatalf("await: %v", err)
	}
	return g, rep
}

// grResume binds the session of c to conn and returns the answer.
func (e *jtEnv) grResume(hub room.RoomHub, c *jtClient, conn room.PeerConn) room.Reply[room.SessionConnResult] {
	e.t.Helper()
	ch := room.NewReply[room.SessionConnResult]()
	if err := hub.Submit(bg(), room.ResumeCmd{Session: c.sid, Conn: conn, Reply: ch}); err != nil {
		e.t.Fatalf("submit: %v", err)
	}
	rep, err := room.Await(bg(), hub, ch)
	if err != nil {
		e.t.Fatalf("await: %v", err)
	}
	return rep
}

// grEvents is the event sink of the tests that look at PeerLeft: the events on a channel (no polling).
type grEvents struct{ ch chan room.PeerLeft }

// Publish implements room.EventSink.
func (g *grEvents) Publish(ev room.Event) {
	if pl, ok := ev.(room.PeerLeft); ok {
		select {
		case g.ch <- pl:
		default:
		}
	}
}

// next waits for the next PeerLeft (the timeout only bounds a failing test).
func (g *grEvents) next(t testing.TB) room.PeerLeft {
	t.Helper()
	select {
	case pl := <-g.ch:
		return pl
	case <-time.After(5 * time.Second):
		t.Fatal("no PeerLeft event")
		return room.PeerLeft{}
	}
}

// newGrJT is newJT with the channel sink in place of the recorder.
func newGrJT(t *testing.T, cfg room.Config) (*jtEnv, *grEvents) {
	t.Helper()
	ev := &grEvents{ch: make(chan room.PeerLeft, 32)}
	return newJT(t, cfg, func(_ *jtEnv, d *room.Deps) { d.Sink = ev }), ev
}

func grICE(i int) *protocol.WebRTCIce {
	return &protocol.WebRTCIce{Gen: 1, Candidate: fmt.Sprintf("candidate:%d", i)}
}

// grTypes lists the types of the frames conn holds from index n on.
func grTypes(t testing.TB, c *roomtest.FakeConn, n int) []string {
	t.Helper()
	all := jtTypes(t, c)
	if n > len(all) {
		t.Fatalf("mark %d beyond %d frames", n, len(all))
	}
	return all[n:]
}

func grConnection(t testing.TB, env protocol.Envelope) (peer string, st protocol.ConnState) {
	t.Helper()
	if env.Type != "room.peer.updated" {
		t.Fatalf("got %s, want room.peer.updated", env.Type)
	}
	up := jtDecode[protocol.RoomPeerUpdated](t, env.Payload)
	if up.Changes.Connection == nil {
		t.Fatalf("no connection change in %s", env.Payload)
	}
	return up.PeerID, *up.Changes.Connection
}

func TestGraceConnLostKeepsTheMemberAndTellsTheOthers(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	marks := rlMark(a, b, c)

	g, rep := e.grLose(hub, b)
	if rep.Err != nil || rep.Value.Waiting {
		t.Fatalf("answer = %+v", rep)
	}
	for i, o := range []*jtClient{a, c} {
		got := rlSince(t, o, marks[[]int{0, 2}[i]])
		if len(got) != 1 {
			t.Fatalf("%s got %v, want one room.peer.updated", o.join.DisplayName, got)
		}
		if peer, st := grConnection(t, got[0]); peer != string(b.pid) || st != protocol.ConnReconnecting {
			t.Fatalf("%s got %s %s", o.join.DisplayName, peer, st)
		}
	}
	if got := rlSince(t, b, marks[1]); len(got) != 0 {
		t.Fatalf("the dead connection received %v", grTypes(t, b.conn, marks[1]))
	}
	if mi, ok := e.h.Manager.Member("room-a", b.pid); !ok || mi.Connection != protocol.ConnReconnecting {
		t.Fatalf("member = %+v %v", mi, ok)
	}
	if n := e.h.Manager.MemberCount("room-a"); n != 3 {
		t.Fatalf("members = %d: a session in grace stays a member", n)
	}

	// A second loss of the same grace tells nobody again.
	marks = rlMark(a, c)
	e.grLose(hub, b)
	rlQuiet(t, []*jtClient{a, c}, marks)

	// State pushes are dropped for the sink (the snapshot of the resume supersedes them) and never count as a slow consumer.
	if o := e.rlSubmit(hub, c, func(base room.MemberCmd) room.Command { return room.RenameCmd{MemberCmd: base, DisplayName: "Carla"} }); o.Err != nil {
		t.Fatal(o.Err)
	}
	if n, _ := g.Buffered(); n != 0 {
		t.Fatalf("%d frames buffered: a state push is not kept", n)
	}
	if e.h.Metrics.SendsDropped.Load() != 0 || len(b.conn.Closes()) != 0 || len(g.closed()) != 0 {
		t.Fatalf("a send to the sink was handled as a failure: dropped=%d closes=%v sink=%v", e.h.Metrics.SendsDropped.Load(), b.conn.Closes(), g.closed())
	}
}

func TestGraceHostIsNotReelectedDuringGraceButAfterIt(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	e.grLose(hub, a)
	run(t, hub, func(h room.HubAccess) {
		if h.HostID() != a.pid {
			t.Errorf("host = %s, want the member in grace", h.HostID())
		}
	})
	for _, f := range jtOfType(t, b.conn, "room.updated") {
		t.Fatalf("the host was re-elected during the grace: %s", f.Payload)
	}
	// The grace ends: the usual departure, and only now the re-election.
	if err := e.leave(hub, a, protocol.LeaveTimeout); err != nil {
		t.Fatal(err)
	}
	left := jtOfType(t, b.conn, "room.peer.left")
	if len(left) != 1 || jtDecode[protocol.RoomPeerLeft](t, left[0].Payload).Reason != protocol.LeaveTimeout {
		t.Fatalf("peer.left = %v", left)
	}
	if up := jtOfType(t, b.conn, "room.updated"); len(up) != 1 {
		t.Fatalf("room.updated after the grace = %d", len(up))
	}
	run(t, hub, func(h room.HubAccess) {
		if h.HostID() != b.pid {
			t.Errorf("host = %s, want Bob", h.HostID())
		}
	})
}

func TestGraceRelaysAreBufferedAndReplayedAfterTheSnapshot(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	g, _ := e.grLose(hub, b)
	deadMark := rlMark(b)[0]

	var ids []string
	for i, typ := range []protocol.MessageType{"webrtc.ice", "webrtc.restart", "webrtc.ice"} {
		var p protocol.Payload = grICE(i)
		if typ == "webrtc.restart" {
			p = &protocol.WebRTCRestart{Gen: 1, Reason: protocol.RestartICEFailed}
		}
		from := a
		if i == 1 {
			from = c
		}
		o := e.rlSubmit(hub, from, rlRelay(typ, b, p))
		if o.Err != nil {
			t.Fatalf("relay %d: %+v", i, o.Err)
		}
		ids = append(ids, o.ID)
	}
	if got := rlSince(t, b, deadMark); len(got) != 0 {
		t.Fatalf("the dead connection received %v", grTypes(t, b.conn, deadMark))
	}
	if n, _ := g.Buffered(); n != 3 {
		t.Fatalf("%d relays buffered, want 3", n)
	}
	if e.h.Metrics.SendsDropped.Load() != 0 || len(g.closed()) != 0 {
		t.Fatal("a relay to a member in grace was handled as a failure")
	}

	nb := roomtest.NewFakeConn("conn-b2")
	if rep := e.grResume(hub, b, nb); rep.Err != nil {
		t.Fatal(rep.Err)
	}
	got := jtFrames(t, nb)
	if len(got) != 4 || got[0].Type != "room.joined" || got[1].Type != "webrtc.ice" || got[2].Type != "webrtc.restart" || got[3].Type != "webrtc.ice" {
		t.Fatalf("the resumed connection got %v", jtTypes(t, nb))
	}
	for i, id := range ids {
		if got[1+i].ID != id || got[1+i].AckOf != "" {
			t.Fatalf("relay %d: id %s ackOf %q, want the id of the sender's envelope %s", i, got[1+i].ID, got[1+i].AckOf, id)
		}
	}
	if got[1].SenderID != string(a.pid) || got[2].SenderID != string(c.pid) || got[1].TargetPeerID != string(b.pid) {
		t.Fatalf("the replayed relays lost their sender or target: %+v %+v", got[1], got[2])
	}
	j := jtDecodeJoined(t, e.frameOf(nb, 0))
	if !j.Resumed || j.Self.PeerID != string(b.pid) || j.Self.Connection != protocol.ConnOnline || len(j.Peers) != 2 {
		t.Fatalf("snapshot = resumed:%v self:%+v peers:%d", j.Resumed, j.Self, len(j.Peers))
	}
	if got[0].AckOf != "" {
		t.Fatalf("the snapshot of a resume is a push, ackOf = %q", got[0].AckOf)
	}
	claims, err := e.tokens.VerifyAPIToken(j.APIToken.APIToken)
	if err != nil || claims.PeerID != string(b.pid) || claims.SessionID != string(b.sid) || claims.Role != protocol.RoleGuest {
		t.Fatalf("apiToken: %+v %v", claims, err)
	}
	// The others learn that Bob is back, after the replay.
	for _, o := range []*jtClient{a, c} {
		upd := jtOfType(t, o.conn, "room.peer.updated")
		last := upd[len(upd)-1]
		if peer, st := grConnection(t, last); peer != string(b.pid) || st != protocol.ConnOnline {
			t.Fatalf("%s: last update %s %s", o.join.DisplayName, peer, st)
		}
	}
	if mi, _ := e.h.Manager.Member("room-a", b.pid); mi.Connection != protocol.ConnOnline {
		t.Fatalf("member = %+v", mi)
	}
	// The sink is spent: nothing is kept any more, and the next relay goes to the new connection.
	if n, _ := g.Buffered(); n != 0 {
		t.Fatalf("%d frames left in the sink", n)
	}
	m := len(nb.Frames())
	if o := e.rlSubmit(hub, a, rlRelay("webrtc.ice", b, grICE(9))); o.Err != nil {
		t.Fatal(o.Err)
	}
	if len(nb.Frames()) != m+1 {
		t.Fatal("a relay after the resume did not reach the new connection")
	}
}

// frameOf returns the bytes of frame i of conn.
func (e *jtEnv) frameOf(c *roomtest.FakeConn, i int) []byte { return c.Frames()[i].Bytes }

func TestGraceChatRelayToAMemberInGraceCountsAsDelivered(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	g, _ := e.grLose(hub, b)
	o := e.rlSubmit(hub, a, func(base room.MemberCmd) room.Command {
		return room.ChatRelayCmd{MemberCmd: base, Target: b.pid, Relay: protocol.ChatRelay{Body: []byte(`{"msgId":"01890000-0000-7000-8000-000000000001","text":"hi","kind":"text"}`)}}
	})
	if o.Err != nil {
		t.Fatal(o.Err)
	}
	ack := jtDecode[protocol.Ack](t, jtEnvelope(t, o.Res.Frame).Payload)
	if res := jtDecode[protocol.ChatRelayResult](t, ack.Result); res.Delivered != 1 {
		t.Fatalf("delivered = %d: a relay kept for the resume counts as delivered", res.Delivered)
	}
	if n, _ := g.Buffered(); n != 1 {
		t.Fatalf("%d buffered", n)
	}
}

func TestGraceBufferOverflowKeepsTheNewestRelaysInOrderAndTruncates(t *testing.T) {
	for _, tc := range []struct {
		name  string
		msgs  int
		bytes int
	}{{"messages", 3, 1 << 20}, {"bytes", 256, 3 * 280}} {
		t.Run(tc.name, func(t *testing.T) {
			e := newJT(t, room.Config{})
			hub := e.hub("room-a")
			cs := e.rlRoom(hub, "Alice", "Bob")
			a, b := cs[0], cs[1]
			g, _ := e.grLose(hub, b)
			g.SetLimits(tc.msgs, tc.bytes)
			var ids []string
			for i := range 6 {
				o := e.rlSubmit(hub, a, rlRelay("webrtc.ice", b, grICE(i)))
				if o.Err != nil {
					t.Fatal(o.Err)
				}
				ids = append(ids, o.ID)
			}
			if !g.Freeze() {
				t.Fatal("the verdict must say truncated")
			}
			nb := roomtest.NewFakeConn("conn-b2")
			if rep := e.grResume(hub, b, nb); rep.Err != nil {
				t.Fatal(rep.Err)
			}
			got := jtFrames(t, nb)
			if len(got) < 3 || got[0].Type != "room.joined" {
				t.Fatalf("frames = %v", jtTypes(t, nb))
			}
			relays := got[1:]
			if len(relays) == 0 || len(relays) >= 6 {
				t.Fatalf("%d relays replayed: the oldest must have been dropped", len(relays))
			}
			for i, r := range relays { // the newest ones, in the order they were sent
				if want := ids[6-len(relays)+i]; r.ID != want {
					t.Fatalf("replayed relay %d is %s, want %s", i, r.ID, want)
				}
			}
		})
	}
}

func TestGraceSinkKeepsOnlyRelaysThatCanBeReplayed(t *testing.T) {
	g := room.NewGraceSink("g", netip.Addr{}, nil)
	frame := func(s string) []byte { return []byte(s) }
	for _, f := range []room.OutboundFrame{
		{Bytes: frame("state")},                                   // a state push: the snapshot supersedes it
		{Bytes: frame("droppable"), Relay: true, Droppable: true}, // never kept
		{Bytes: nil, Relay: true},                                 // nothing to keep
	} {
		if !g.Send(f) {
			t.Fatalf("Send(%+v) refused: the hub would count a slow consumer", f)
		}
	}
	if n, b := g.Buffered(); n != 0 || b != 0 {
		t.Fatalf("buffered %d/%d", n, b)
	}
	g.Send(room.OutboundFrame{Bytes: frame("relay"), Relay: true})
	frames, truncated, lost := g.Drain()
	if len(frames) != 1 || string(frames[0].Bytes) != "relay" || truncated || lost {
		t.Fatalf("drain = %v %v %v", frames, truncated, lost)
	}
	if !g.Send(room.OutboundFrame{Bytes: frame("late"), Relay: true}) {
		t.Fatal("a send after the drain must still be accepted")
	}
	if n, _ := g.Buffered(); n != 0 {
		t.Fatal("a drained sink keeps nothing")
	}
}

func TestGraceSinkFreezeFixesTheVerdictAndKeepsUpToTheHardBound(t *testing.T) {
	g := room.NewGraceSink("g", netip.Addr{}, nil)
	g.SetLimits(2, 1<<20)
	send := func(s string) { g.Send(room.OutboundFrame{Bytes: []byte(s), Relay: true}) }
	send("1")
	send("2")
	if g.Freeze() {
		t.Fatal("nothing was dropped yet")
	}
	send("3") // after the verdict: over the normal limit, kept
	send("4") // the hard bound is twice the limit
	frames, truncated, lost := g.Drain()
	if len(frames) != 4 || truncated || lost {
		t.Fatalf("drain = %d frames truncated=%v lost=%v", len(frames), truncated, lost)
	}

	g = room.NewGraceSink("g", netip.Addr{}, nil)
	g.SetLimits(1, 1<<20)
	send("a")
	g.Freeze()
	send("b")
	send("c") // beyond the hard bound: the oldest goes and the verdict that was given is now wrong
	frames, truncated, lost = g.Drain()
	if len(frames) != 2 || string(frames[0].Bytes) != "b" || truncated || !lost {
		t.Fatalf("drain = %v truncated=%v lost=%v", frames, truncated, lost)
	}
}

func TestGraceSinkCloseEndsTheSessionOnce(t *testing.T) {
	var n int
	var code protocol.CloseCode
	g := room.NewGraceSink("g", netip.Addr{}, func(c protocol.CloseCode, _ string) { n++; code = c })
	g.Send(room.OutboundFrame{Bytes: []byte("x"), Relay: true})
	g.Close(protocol.CloseKicked, "kicked")
	g.Close(protocol.CloseBanned, "banned")
	if n != 1 || code != protocol.CloseKicked {
		t.Fatalf("onClose ran %d times with %d", n, code)
	}
	if m, _ := g.Buffered(); m != 0 {
		t.Fatal("a closed sink keeps nothing")
	}
}

func TestGraceSinkConcurrentUse(t *testing.T) {
	g := room.NewGraceSink("g", netip.Addr{}, func(protocol.CloseCode, string) {})
	g.SetLimits(8, 1<<10)
	var wg sync.WaitGroup
	for w := range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range 500 {
				g.Send(room.OutboundFrame{Bytes: []byte(fmt.Sprintf("%d-%d", w, i)), Relay: true})
				g.Buffered()
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		g.Freeze()
		g.Drain()
		g.Close(protocol.CloseKicked, "")
	}()
	wg.Wait()
}

func TestGraceExpiryEmitsOnePeerLeftWithTheRealDisconnectTime(t *testing.T) {
	e, events := newGrJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	lostAt := e.h.Clock.Now()
	e.grLose(hub, b)
	e.h.Clock.Advance(30 * time.Second)
	if err := e.leave(hub, b, protocol.LeaveTimeout); err != nil {
		t.Fatal(err)
	}
	pl := events.next(t)
	if pl.Peer != b.pid || pl.Reason != protocol.LeaveTimeout || !pl.DisconnectedAt().Equal(lostAt) || !pl.At().After(lostAt) {
		t.Fatalf("PeerLeft = %+v, disconnected at %v (lost at %v)", pl, pl.DisconnectedAt(), lostAt)
	}
	// A second leave of the same session is idempotent: not a member any more, no second event.
	if err := e.leave(hub, b, protocol.LeaveTimeout); err == nil || err.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("second leave = %+v", err)
	}
	if n := e.h.Manager.MemberCount("room-a"); n != 1 {
		t.Fatalf("members = %d", n)
	}
	// A member that leaves while online has no disconnect time of its own.
	if err := e.leave(hub, a, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	// The events arrive in the order of the hub: the next one is the departure of Alice, and it is the only one.
	if pl := events.next(t); pl.Peer != a.pid || !pl.DisconnectedAt().IsZero() {
		t.Fatalf("online member left with %+v", pl)
	}
}

func TestResumeResetsTheDisconnectTime(t *testing.T) {
	e, events := newGrJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	b := cs[1]
	e.grLose(hub, b)
	e.h.Clock.Advance(5 * time.Second)
	e.grResume(hub, b, roomtest.NewFakeConn("conn-b2"))
	e.h.Clock.Advance(5 * time.Second)
	if err := e.leave(hub, b, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if pl := events.next(t); pl.Peer != b.pid || !pl.DisconnectedAt().IsZero() {
		t.Fatalf("a resumed member that leaves later carries the old disconnect time: %+v", pl)
	}
}

func TestGraceEndSessionClosesALiveConnectionAndTheSinkOfAMemberInGrace(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	b, c := cs[1], cs[2]
	g, _ := e.grLose(hub, b)
	run(t, hub, func(h room.HubAccess) {
		h.EndSession(b.pid, protocol.CloseKicked, "kicked")
		h.EndSession(c.pid, protocol.CloseBanned, "banned")
	})
	if got := g.closed(); len(got) != 1 || got[0] != protocol.CloseKicked {
		t.Fatalf("the session of the member in grace was not ended: %v", got)
	}
	if cl := c.conn.Closes(); len(cl) != 1 || cl[0].Code != protocol.CloseBanned {
		t.Fatalf("live connection closes = %v", cl)
	}
	if len(b.conn.Closes()) != 0 {
		t.Fatalf("the dead connection was closed: %v", b.conn.Closes())
	}
}

func TestResumeOfASessionThatIsNotAMemberIsRefused(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	b := cs[1]
	e.grLose(hub, b)
	if err := e.leave(hub, b, protocol.LeaveKicked); err != nil { // removed during the grace
		t.Fatal(err)
	}
	nb := roomtest.NewFakeConn("conn-b2")
	if rep := e.grResume(hub, b, nb); rep.Err == nil || rep.Err.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("resume of a removed member = %+v", rep)
	}
	if len(nb.Frames()) != 0 {
		t.Fatalf("the new connection received %v", jtTypes(t, nb))
	}
	if _, rep := e.grLose(hub, b); rep.Err == nil || rep.Err.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("a connection loss of a removed member = %+v", rep)
	}
}

func TestResumeOfALobbyWaiterGetsLobbyWaitingAgainWithItsPosition(t *testing.T) {
	e := newJT(t, room.Config{LobbyDefault: true})
	hub := e.hub("room-a")
	host := e.client("Alice")
	e.mustJoin(hub, host)
	w1, w2 := e.client("Bob"), e.client("Carol")
	for _, w := range []*jtClient{w1, w2} {
		if o := e.join(hub, w); o.Res.Type != "lobby.waiting" {
			t.Fatalf("join = %s", o)
		}
	}
	_, rep := e.grLose(hub, w2)
	if rep.Err != nil || !rep.Value.Waiting {
		t.Fatalf("answer = %+v", rep)
	}
	nw := roomtest.NewFakeConn("conn-c2")
	rep = e.grResume(hub, w2, nw)
	if rep.Err != nil || !rep.Value.Waiting {
		t.Fatalf("resume answer = %+v", rep)
	}
	got := jtFrames(t, nw)
	if len(got) != 1 || got[0].Type != "lobby.waiting" || jtDecode[protocol.LobbyWaiting](t, got[0].Payload).Position != 2 {
		t.Fatalf("the waiter got %v", jtTypes(t, nw))
	}
	// The waiter now lives on the new connection: the admission list and the departure still work.
	marks := rlMark(host)
	if err := e.leave(hub, w1, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if got := rlSince(t, host, marks[0]); len(got) != 1 || got[0].Type != "lobby.list" {
		t.Fatalf("host got %v", grTypes(t, host.conn, marks[0]))
	}
	if n := len(w2.conn.Frames()); n != 1 { // only the lobby.waiting of its own join: nothing went to the dead connection since
		t.Fatalf("the dead connection of the waiter received %d frames", n)
	}
}

func TestResumeOfAnOnlineMemberIsADuplicateTab(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	marks := rlMark(a)
	nb := roomtest.NewFakeConn("conn-b2")
	if rep := e.grResume(hub, b, nb); rep.Err != nil {
		t.Fatal(rep.Err)
	}
	if got := jtTypes(t, nb); len(got) != 1 || got[0] != "room.joined" {
		t.Fatalf("the new connection got %v", got)
	}
	rlQuiet(t, []*jtClient{a}, marks) // nobody saw the member go away: nothing to tell
	run(t, hub, func(h room.HubAccess) {
		if h.ConnOf(b.pid) != room.PeerConn(nb) {
			t.Errorf("the member is not bound to the new connection")
		}
	})
}

func TestResumeKeepsRoleAndPollKeyAndShowsOthersInGrace(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob", "Carol")
	a, b, c := cs[0], cs[1], cs[2]
	e.grLose(hub, a) // the host is in grace
	e.grLose(hub, c)
	nb := roomtest.NewFakeConn("conn-b2")
	e.grResume(hub, b, nb) // Bob was never lost: duplicate tab
	j := jtDecodeJoined(t, e.frameOf(nb, 0))
	if j.Room.HostID != string(a.pid) {
		t.Fatalf("hostId = %s, want the host in grace", j.Room.HostID)
	}
	states := map[string]protocol.ConnState{}
	for _, p := range j.Peers {
		states[p.PeerID] = p.Connection
	}
	if states[string(a.pid)] != protocol.ConnReconnecting || states[string(c.pid)] != protocol.ConnReconnecting {
		t.Fatalf("peers in the snapshot = %v", states)
	}
	// Alice comes back: she is still the host.
	na := roomtest.NewFakeConn("conn-a2")
	e.grResume(hub, a, na)
	ja := jtDecodeJoined(t, e.frameOf(na, 0))
	if ja.Self.Role != protocol.RoleHost || ja.Room.HostID != string(a.pid) {
		t.Fatalf("host after the grace: self %+v hostId %s", ja.Self, ja.Room.HostID)
	}
}

func TestGraceRelayToADeadConnectionNotYetKnownToTheHubIsNotASlowConsumer(t *testing.T) {
	// The connection is dead but the hub has not been told: a refused Send is the existing slow-consumer path
	// (the signaling layer forwards such a Send to the grace sink, see conn.forwardTo). Once the hub is told, nothing
	// is refused any more.
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	e.grLose(hub, b)
	b.conn.SetSendOK(false) // were the hub to write to the old connection, it would count a failure
	for i := range 5 {
		if o := e.rlSubmit(hub, a, rlRelay("webrtc.ice", b, grICE(i))); o.Err != nil {
			t.Fatal(o.Err)
		}
	}
	if e.h.Metrics.SendsDropped.Load() != 0 || len(b.conn.Closes()) != 0 {
		t.Fatalf("dropped=%d closes=%v", e.h.Metrics.SendsDropped.Load(), b.conn.Closes())
	}
}

func TestSupersededSessionOfTheSameIdentityIsKickedAsDuplicate(t *testing.T) {
	ident := jtVerifiedIdentity("oidc|ann", "Ann", false)
	other := jtVerifiedIdentity("oidc|bea", "Bea", false)
	join := func(e *jtEnv, hub room.RoomHub, name string, id auth.ConnectIdentity) *jtClient {
		c := e.client(name)
		c.ident = id
		e.mustJoin(hub, c)
		return c
	}
	t.Run("a live older session", func(t *testing.T) {
		e := newJT(t, room.Config{SingleSessionPerIdentity: true})
		hub := e.hub("room-a")
		watcher := e.client("Watcher")
		e.mustJoin(hub, watcher)
		old := join(e, hub, "Ann1", ident)
		marks := rlMark(watcher)
		nw := e.client("Ann2")
		nw.ident = ident
		j := e.mustJoin(hub, nw)
		for _, p := range j.Peers {
			if p.PeerID == string(old.pid) {
				t.Fatal("the snapshot of the new session lists the one it replaces")
			}
		}
		kicked := jtOfType(t, old.conn, "session.kicked")
		if len(kicked) != 1 || jtDecode[protocol.SessionKicked](t, kicked[0].Payload).Kind != protocol.KickKindDuplicate {
			t.Fatalf("the older session got %v", jtTypes(t, old.conn))
		}
		if cl := old.conn.Closes(); len(cl) != 1 || cl[0].Code != protocol.CloseSuperseded {
			t.Fatalf("closes = %v, want 4007", cl)
		}
		if types := jtTypes(t, old.conn); types[len(types)-1] != "session.kicked" {
			t.Fatalf("session.kicked must be the last frame before the close: %v", types)
		}
		got := rlSince(t, watcher, marks[0])
		var left []protocol.RoomPeerLeft
		for _, f := range got {
			if f.Type == "room.peer.left" {
				left = append(left, jtDecode[protocol.RoomPeerLeft](t, f.Payload))
			}
		}
		if len(left) != 1 || left[0].PeerID != string(old.pid) || left[0].Reason != protocol.LeaveSuperseded {
			t.Fatalf("watcher got %v", grTypes(t, watcher.conn, marks[0]))
		}
		if e.h.Manager.IsMember("room-a", old.sid) || !e.h.Manager.IsMember("room-a", nw.sid) || e.h.Manager.MemberCount("room-a") != 2 {
			t.Fatal("membership after the supersession")
		}
	})
	t.Run("an older session in its grace ends its session", func(t *testing.T) {
		e := newJT(t, room.Config{SingleSessionPerIdentity: true})
		hub := e.hub("room-a")
		e.mustJoin(hub, e.client("Watcher"))
		old := join(e, hub, "Ann1", ident)
		g, _ := e.grLose(hub, old)
		join(e, hub, "Ann2", ident)
		if got := g.closed(); len(got) != 1 || got[0] != protocol.CloseSuperseded {
			t.Fatalf("the session of the member in grace was not ended: %v", got)
		}
	})
	t.Run("the host seat goes to the new session of the identity", func(t *testing.T) {
		e := newJT(t, room.Config{SingleSessionPerIdentity: true})
		hub := e.hub("room-a")
		old := join(e, hub, "Ann1", ident) // alone: the host of a fresh room
		nw := e.client("Ann2")
		nw.ident = ident
		j := e.mustJoin(hub, nw)
		if j.Self.Role != protocol.RoleHost || j.Room.HostID != string(nw.pid) {
			t.Fatalf("new session: role %s host %s (the old one %s was the host)", j.Self.Role, j.Room.HostID, old.pid)
		}
	})
	for _, tc := range []struct {
		name string
		cfg  room.Config
		id2  auth.ConnectIdentity
		anon bool
	}{
		{"policy off", room.Config{}, ident, false},
		{"another identity", room.Config{SingleSessionPerIdentity: true}, other, false},
		{"anonymous sessions", room.Config{SingleSessionPerIdentity: true}, auth.ConnectIdentity{}, true},
	} {
		t.Run("untouched: "+tc.name, func(t *testing.T) {
			e := newJT(t, tc.cfg)
			hub := e.hub("room-a")
			id1 := ident
			if tc.anon {
				id1 = auth.ConnectIdentity{}
			}
			first := join(e, hub, "Ann1", id1)
			join(e, hub, "Ann2", tc.id2)
			if !e.h.Manager.IsMember("room-a", first.sid) || e.h.Manager.MemberCount("room-a") != 2 || len(first.conn.Closes()) != 0 {
				t.Fatalf("the first session was disturbed: closes=%v", first.conn.Closes())
			}
		})
	}
}

func TestTokenRefreshReissuesTheApiTokenWithTheRoleOfNow(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	refresh := func(c *jtClient) (protocol.APITokenGrant, rlOut) {
		o := e.rlSubmit(hub, c, func(base room.MemberCmd) room.Command { return room.TokenRefreshCmd{MemberCmd: base} })
		if o.Err != nil {
			return protocol.APITokenGrant{}, o
		}
		env := jtEnvelope(t, o.Res.Frame)
		if o.Res.Type != "ack" || env.AckOf != o.ID {
			t.Fatalf("answer %s ackOf %q", o.Res.Type, env.AckOf)
		}
		ack := jtDecode[protocol.Ack](t, env.Payload)
		return jtDecode[protocol.APITokenGrant](t, ack.Result), o
	}
	g, _ := refresh(b)
	claims, err := e.tokens.VerifyAPIToken(g.APIToken)
	if err != nil || claims.Role != protocol.RoleGuest || claims.PeerID != string(b.pid) || claims.SessionID != string(b.sid) || claims.Room != "room-a" {
		t.Fatalf("claims = %+v %v", claims, err)
	}
	if g.ExpiresAt != claims.ExpiresAt.UnixMilli() {
		t.Fatalf("expiresAt %d != token %d", g.ExpiresAt, claims.ExpiresAt.UnixMilli())
	}
	// The host makes Bob a presenter: the next token carries the role of the hub, not the one of the token it replaces.
	if o := e.rlSubmit(hub, a, func(base room.MemberCmd) room.Command {
		return room.RoleSetCmd{MemberCmd: base, Target: b.pid, Role: protocol.RolePresenter}
	}); o.Err != nil {
		t.Fatal(o.Err)
	}
	e.h.Clock.Advance(time.Minute)
	g2, _ := refresh(b)
	claims2, err := e.tokens.VerifyAPIToken(g2.APIToken)
	if err != nil || claims2.Role != protocol.RolePresenter || g2.APIToken == g.APIToken || g2.ExpiresAt <= g.ExpiresAt {
		t.Fatalf("second token: %+v %v (fresh=%v)", claims2, err, g2.APIToken != g.APIToken)
	}
	// Not a member: room.not_joined.
	stranger := e.client("Dave")
	if _, o := refresh(stranger); o.Err == nil || o.Err.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("stranger = %+v", o)
	}
}

func TestTokenRefreshWithoutATokenServiceIsUnavailable(t *testing.T) {
	e := newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) { d.Tokens = nil })
	hub := e.hub("room-a")
	c := e.client("Alice")
	if o := e.join(hub, c); o.Res.Type != "room.joined" { // the snapshot has an empty apiToken, which the validator of the test helpers refuses
		t.Fatalf("join = %s", o)
	}
	o := e.rlSubmit(hub, c, func(base room.MemberCmd) room.Command { return room.TokenRefreshCmd{MemberCmd: base} })
	if o.Err == nil || o.Err.Code != protocol.CodeServerUnavailable {
		t.Fatalf("answer = %+v", o)
	}
}

// A hub that was told twice about the same member after a rebuild keeps the sink: relays kept before the
// rebuild are replayed by the successor.
func TestGraceSurvivesTheRebuildOfTheHub(t *testing.T) {
	e := newJT(t, room.Config{PanicLimit: 1})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	e.grLose(hub, b)
	if o := e.rlSubmit(hub, a, rlRelay("webrtc.ice", b, grICE(1))); o.Err != nil {
		t.Fatal(o.Err)
	}
	cmd, reply := room.ExecCmd(func(room.HubAccess) { panic("boom") })
	if err := hub.Submit(bg(), cmd); err != nil {
		t.Fatal(err)
	}
	if _, err := room.Await(bg(), hub, reply); err != nil {
		t.Fatal(err)
	}
	select { // the hub is replaced by its successor before it reports it is done
	case <-hub.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the hub was not rebuilt")
	}
	var ok bool
	if hub, ok = e.h.Manager.Get("room-a"); !ok { // the successor
		t.Fatal("the room is gone")
	}
	roomtest.Sync(t, hub)
	nb := roomtest.NewFakeConn("conn-b2")
	if rep := e.grResume(hub, b, nb); rep.Err != nil {
		t.Fatalf("resume after the rebuild: %+v", rep.Err)
	}
	if got := grTypes(t, nb, 0); len(got) != 2 || got[0] != "room.joined" || got[1] != "webrtc.ice" {
		t.Fatalf("the resumed connection got %v", got)
	}
}

// R3: a second ConnLostCmd of the same grace (the connection of a resume died before its ResumeCmd ran, or its welcome
// could not be queued) must not drop the relays kept in the first sink: they go to the second one.
func TestGraceSecondLossOfTheSameGraceKeepsTheRelaysOfTheFirstSink(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	g1, _ := e.grLose(hub, b)
	if o := e.rlSubmit(hub, a, rlRelay("webrtc.ice", b, grICE(1))); o.Err != nil {
		t.Fatal(o.Err)
	}
	g1.SetLimits(1, 1<<20)
	if o := e.rlSubmit(hub, a, rlRelay("webrtc.ice", b, grICE(2))); o.Err != nil { // candidate 1 is dropped: truncated
		t.Fatal(o.Err)
	}
	g2, _ := e.grLose(hub, b)
	nb := roomtest.NewFakeConn("conn-b3")
	e.grResume(hub, b, nb)
	if got := jtTypes(t, nb); len(got) != 2 || got[0] != "room.joined" || got[1] != "webrtc.ice" {
		t.Fatalf("after the resume: %v", got)
	}
	if _, truncated, _ := g2.Drain(); !truncated {
		t.Fatal("the second sink must carry the verdict of the first: it was truncated")
	}
}

// R5 (mh): relays that overflow the hard bound after the verdict of the welcome was frozen: the member is not carried on
// in doubt, the new connection is closed with 4008.
func TestResumeReplayLostAfterTheVerdictClosesTheNewConnection(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	g, _ := e.grLose(hub, b)
	g.SetLimits(1, 1<<20)
	g.Freeze() // the welcome said "not truncated"
	for i := range 3 {
		if o := e.rlSubmit(hub, a, rlRelay("webrtc.ice", b, grICE(i))); o.Err != nil { // the hard bound is 2
			t.Fatal(o.Err)
		}
	}
	nb := roomtest.NewFakeConn("conn-b2")
	e.grResume(hub, b, nb)
	if cl := nb.Closes(); len(cl) != 1 || cl[0].Code != protocol.CloseSlowConsumer {
		t.Fatalf("closes = %v, want 4008", cl)
	}
}

// R5 (mk), the hostile probe: a joiner whose Subject equals the one of another identity from another SOURCE (a peer JWT
// "admin" against an OIDC "admin") supersedes nobody.
func TestSupersededIsDecidedOnSubjectAndSourceNotOnSubjectAlone(t *testing.T) {
	hostAdmin := auth.ConnectIdentity{Principal: auth.Principal{Subject: "admin", Name: "Admin", Source: auth.SourcePeerJWT, Rooms: []string{"*"}}}
	oidcAdmin := auth.ConnectIdentity{Principal: auth.Principal{Subject: "admin", Name: "Admin", Source: auth.SourceOIDC}}
	for _, tc := range []struct {
		name          string
		first, second auth.ConnectIdentity
	}{{"oidc joins after the jwt", hostAdmin, oidcAdmin}, {"jwt joins after oidc", oidcAdmin, hostAdmin}} {
		t.Run(tc.name, func(t *testing.T) {
			e := newJT(t, room.Config{SingleSessionPerIdentity: true})
			hub := e.hub("room-a")
			first, second := e.client("Admin1"), e.client("Admin2")
			first.ident, second.ident = tc.first, tc.second
			e.mustJoin(hub, first)
			e.mustJoin(hub, second)
			if !e.h.Manager.IsMember("room-a", first.sid) || len(first.conn.Closes()) != 0 || e.h.Manager.MemberCount("room-a") != 2 {
				t.Fatalf("a session of another source was superseded: closes=%v", first.conn.Closes())
			}
		})
	}
}

// grEnder is a live connection that can end its session (what signaling.conn is): hub.endSession must use EndSession,
// not Close, so that the session is not resumable whatever the code.
type grEnder struct {
	*roomtest.FakeConn
	mu   sync.Mutex
	ends []protocol.CloseCode
}

func (g *grEnder) EndSession(code protocol.CloseCode, _ string) {
	g.mu.Lock()
	g.ends = append(g.ends, code)
	g.mu.Unlock()
}

func TestGraceEndSessionAsksTheConnectionToEndTheSessionNotOnlyToClose(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	b := cs[1]
	ender := &grEnder{FakeConn: b.conn}
	cmd := room.ConnLostCmd{Session: b.sid, At: e.h.Clock.Now(), Sink: ender, Reply: room.NewReply[room.SessionConnResult]()}
	if err := hub.Submit(bg(), cmd); err != nil { // any PeerConn the hub holds for a member
		t.Fatal(err)
	}
	roomtest.Sync(t, hub)
	run(t, hub, func(h room.HubAccess) { h.EndSession(b.pid, protocol.CloseSuperseded, "superseded") })
	ender.mu.Lock()
	defer ender.mu.Unlock()
	if len(ender.ends) != 1 || ender.ends[0] != protocol.CloseSuperseded || len(b.conn.Closes()) != 0 {
		t.Fatalf("EndSession calls = %v, plain closes = %v", ender.ends, b.conn.Closes())
	}
}

// A sink that a newer one superseded drains the newer one: the hub may still hold it.
func TestGraceSupersededSinkDrainsTheNewerOne(t *testing.T) {
	g1 := room.NewGraceSink("g1", netip.Addr{}, nil)
	g2 := room.NewGraceSink("g2", netip.Addr{}, nil)
	g1.Send(room.OutboundFrame{Bytes: []byte("a"), Relay: true})
	g1.Supersede(g2)
	g1.Send(room.OutboundFrame{Bytes: []byte("b"), Relay: true}) // the hub still sends to the first
	g2.Send(room.OutboundFrame{Bytes: []byte("c"), Relay: true})
	frames, _, _ := g1.Drain()
	var got []string
	for _, f := range frames {
		got = append(got, string(f.Bytes))
	}
	if fmt.Sprint(got) != "[a b c]" {
		t.Fatalf("drained %v, want [a b c]", got)
	}
	if n, _ := g2.Buffered(); n != 0 {
		t.Fatalf("%d frames left in the newer sink", n)
	}
}
