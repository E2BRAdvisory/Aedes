package room_test

import (
	"encoding/base64"
	"fmt"
	"net/netip"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// The seams of the resume grace with the moderation, the lobby and the annotations (P2-T14 closing P2-T15, P2-T16
// and P2-T21): every test here is one line of the list of the seams. Helpers carry the gs prefix.

// gsKept are the types of the frames a grace buffer holds, in order (the buffer is emptied).
func gsKept(t testing.TB, g *grSink) []protocol.Envelope {
	t.Helper()
	frames, _, _ := g.Drain()
	var out []protocol.Envelope
	for _, f := range frames {
		out = append(out, jtEnvelope(t, f.Bytes))
	}
	return out
}

// ---- S3: removal of a member in grace ----

func TestGraceKickAndBanOfAMemberInGraceEndTheSession(t *testing.T) {
	r := newMT(t, room.Config{})
	g1, _ := r.grLose(r.hub, r.g1)
	g2, _ := r.grLose(r.hub, r.g2)
	if res := mtResult(t, r.kick(r.pres, r.g1, "")); len(res.Affected) != 1 {
		t.Fatalf("kick = %+v", res)
	}
	if res := mtResult(t, r.ban(r.pres, r.g2, "")); !res.Banned {
		t.Fatalf("ban = %+v", res)
	}
	if got := g1.closed(); len(got) != 1 || got[0] != protocol.CloseKicked {
		t.Fatalf("the session of the kicked member in grace: %v", got)
	}
	if got := g2.closed(); len(got) != 1 || got[0] != protocol.CloseBanned {
		t.Fatalf("the session of the banned member in grace: %v", got)
	}
}

func TestGraceEjectAllEndsTheSessionsOfTheWaitersLiveAndInGrace(t *testing.T) {
	x := newLB(t, lbOpts{})
	live, lost := x.wait("Live"), x.wait("Lost")
	g, _ := x.grLose(x.hub, lost)
	o := x.rlSubmit(x.hub, x.host, func(b room.MemberCmd) room.Command { return room.EjectAllCmd{MemberCmd: b} })
	if o.Err != nil {
		t.Fatal(o.Err)
	}
	if got := g.closed(); len(got) != 1 || got[0] != protocol.CloseKicked {
		t.Fatalf("the waiter in grace: %v", got)
	}
	if ends := live.conn.Ends(); len(ends) != 1 || ends[0].Code != protocol.CloseKicked {
		t.Fatalf("the live waiter: its session was not ended: %+v", ends)
	}
	if x.releases(live) != 1 || x.releases(lost) != 1 || len(x.waiting()) != 0 {
		t.Fatalf("released %d/%d, waiting %v", x.releases(live), x.releases(lost), x.waiting())
	}
}

// ---- S1: moderation toward a member in grace ----

func TestGraceModerationToAMemberInGraceIsReplayedAfterTheSnapshot(t *testing.T) {
	r := newMT(t, room.Config{})
	g, _ := r.grLose(r.hub, r.g1)
	single := mtResult(t, r.action(r.pres, r.g1, "moderation.mute", &protocol.ModerationMute{}))
	if len(single.Affected) != 1 || single.Affected[0] != string(r.g1.pid) {
		t.Fatalf("a mute of a member in grace is delivered (buffered counts): %+v", single)
	}
	all := mtResult(t, r.action(r.host, nil, "moderation.hide", &protocol.ModerationHide{}))
	found := false
	for _, id := range all.Affected {
		found = found || id == string(r.g1.pid)
	}
	if !found {
		t.Fatalf("a hide for everybody does not count the member in grace: %+v", all)
	}
	nb := roomtest.NewFakeConn("conn-g1b")
	r.grResume(r.hub, r.g1, nb)
	types := jtTypes(t, nb)
	if len(types) != 3 || types[0] != "room.joined" || types[1] != "moderation.mute" || types[2] != "moderation.hide" {
		t.Fatalf("after the resume: %v, want the snapshot then the mute and the hide in order", types)
	}
	_ = g
}

// ---- S1: annotation ownership in grace ----

func TestGraceAnnotationOwnerInGraceStaysOwnerUntilItLeaves(t *testing.T) {
	e, hub, cs := anRoom(t, room.Config{}, "Alice", "Bob")
	a, b := cs[0], cs[1]
	anOK(t, e.anShapeCreate(hub, a, a, "s1", `{"k":"line"}`))
	e.grLose(hub, a) // the owner of the shared screen loses its connection
	if s := anStats(t, hub); s.Shapes != 1 {
		t.Fatalf("the annotations of an owner in grace were dropped: %+v", s)
	}
	anOK(t, e.anShapeCreate(hub, b, a, "s2", `{"k":"line"}`)) // its screen is still a screen
	if s := anStats(t, hub); s.Shapes != 2 {
		t.Fatalf("stats = %+v", s)
	}
	if err := e.leave(hub, a, protocol.LeaveTimeout); err != nil { // the grace ended
		t.Fatal(err)
	}
	if s := anStats(t, hub); s.Items != 0 {
		t.Fatalf("the cleanup must run when the member really leaves: %+v", s)
	}
}

// ---- the resume goes through encodeJoined ----

func TestResumeSnapshotOfALargeRoomStaysUnderTheCap(t *testing.T) {
	e := newJT(t, room.Config{LobbyDefault: false})
	e.limits.MaxParticipants = 64
	hub := e.hub("room-a")
	png := append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 33*1024)...)
	big := "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)
	var last *jtClient
	for i := range 26 {
		last = e.client(fmt.Sprintf("p%d", i))
		last.join.Avatar = big
		e.mustJoin(hub, last)
	}
	e.grLose(hub, last)
	nb := roomtest.NewFakeConn("conn-b2")
	if rep := e.grResume(hub, last, nb); rep.Err != nil {
		t.Fatalf("resume: %+v", rep.Err)
	}
	f := nb.Frames()
	if len(f) == 0 || len(f[0].Bytes) > protocol.OutboundEnvelopeMaxBytes {
		t.Fatalf("the snapshot of the resume is %d bytes, cap %d", len(f[0].Bytes), protocol.OutboundEnvelopeMaxBytes)
	}
	j := jtDecodeJoined(t, f[0].Bytes)
	if !j.Resumed || len(j.Peers) != 25 || j.Peers[0].Avatar != "" || j.Self.Avatar != big {
		t.Fatalf("resumed=%v peers=%d first avatar %d bytes, own avatar kept=%v", j.Resumed, len(j.Peers), len(j.Peers[0].Avatar), j.Self.Avatar == big)
	}
}

// ---- single_session_per_identity and the ban ----

// The step of the ban comes before the commit that supersedes: a banned identity gets no way back through a second
// session, and the session it has is not touched by a join that was refused.
func TestSupersededNeverLetsABannedIdentityBackIn(t *testing.T) {
	e := newJT(t, room.Config{SingleSessionPerIdentity: true})
	hub := e.hub("room-a")
	host := e.client("Host")
	e.mustJoin(hub, host)
	ann := jtVerifiedIdentity("oidc|ann", "Ann", false)
	ann1 := e.client("Ann1")
	ann1.ident = ann
	e.mustJoin(hub, ann1)
	o := e.rlSubmit(hub, host, func(b room.MemberCmd) room.Command {
		return room.BanCmd{MemberCmd: b, Target: ann1.pid}
	})
	if mtResult(t, o); o.Err != nil {
		t.Fatal(o.Err)
	}
	ann2 := e.client("Ann2") // another browser, the same identity
	ann2.ident = ann
	out := e.join(hub, ann2)
	if out.Err != nil || out.Res.Type != "room.denied" || out.Res.Denied == nil || out.Res.Denied.Reason != protocol.DenyBanned {
		t.Fatalf("the duplicate of a banned identity: %s", out)
	}
	if _, ok := e.h.Manager.Member("room-a", ann2.pid); ok || e.h.Manager.MemberCount("room-a") != 1 {
		t.Fatal("the banned identity is in the room")
	}
}

// ---- S4: a waiter of the lobby in grace ----

func TestGraceLobbyWaiterAdmittedInGraceIsAMemberInGrace(t *testing.T) {
	x := newLB(t, lbOpts{})
	w := x.wait("Bob")
	lostAt := x.h.Clock.Now()
	g, _ := x.grLose(x.hub, w)
	x.h.Clock.Advance(5 * time.Second)
	m := rlMark(x.host)
	lbOK(t, x.accept(x.host, w))
	if mi, ok := x.h.Manager.Member("room-a", w.pid); !ok || mi.Connection != protocol.ConnReconnecting {
		t.Fatalf("member = %+v %v: it must be a member in grace", mi, ok)
	}
	var states []protocol.ConnState
	for _, env := range rlSince(t, x.host, m[0]) {
		if env.Type == "room.peer.updated" {
			if peer, st := grConnection(t, env); peer == string(w.pid) {
				states = append(states, st)
			}
		}
	}
	if len(states) != 1 || states[0] != protocol.ConnReconnecting {
		t.Fatalf("the others saw %v", states)
	}
	if n, _ := g.Buffered(); n != 0 {
		t.Fatalf("%d frames kept: the admission frames are not for a grace buffer", n)
	}
	// The time of the loss is kept for the departure (webhook disconnect), as for any member in grace.
	var at time.Time
	run(t, x.hub, func(h room.HubAccess) { at = h.DisconnectedAtOf(w.pid) })
	if !at.Equal(lostAt) {
		t.Fatalf("disconnectedAt = %v, want %v", at, lostAt)
	}
}

func TestResumeOfALobbyWaiterAdmittedInGraceGetsTheSnapshot(t *testing.T) {
	x := newLB(t, lbOpts{})
	w := x.wait("Bob")
	x.grLose(x.hub, w)
	lbOK(t, x.accept(x.host, w))
	m := rlMark(x.host)
	nb := roomtest.NewFakeConn("conn-b2")
	if rep := x.grResume(x.hub, w, nb); rep.Err != nil || rep.Value.Waiting {
		t.Fatalf("resume = %+v", rep)
	}
	types := jtTypes(t, nb)
	if len(types) != 1 || types[0] != "room.joined" {
		t.Fatalf("the client got %v: the snapshot of a resume, and no lobby.admitted (it was not there to see it)", types)
	}
	j := jtDecodeJoined(t, nb.Frames()[0].Bytes)
	if !j.Resumed || j.Self.PeerID != string(w.pid) || j.Self.Connection != protocol.ConnOnline {
		t.Fatalf("snapshot = %+v", j.Self)
	}
	last := rlSince(t, x.host, m[0])
	if peer, st := grConnection(t, last[len(last)-1]); peer != string(w.pid) || st != protocol.ConnOnline {
		t.Fatalf("the others saw %s %s", peer, st)
	}
}

// The last word of a waiter that leaves the lobby while its connection is lost is kept in the grace buffer, as a relay:
// the resume plays it (signaling) and the client does not stay on the waiting screen.
func TestGraceLobbyWaiterLeavesTheLobbyInGraceItsLastWordIsKept(t *testing.T) {
	var banned *jtClient
	type tc struct {
		name string
		do   func(x *lbEnv, w *jtClient)
		typ  protocol.MessageType
	}
	for _, c := range []tc{
		{"rejected", func(x *lbEnv, w *jtClient) { lbOK(t, x.reject(x.host, w)) }, "lobby.rejected"},
		{"timed out", func(x *lbEnv, w *jtClient) { x.h.Clock.Advance(3 * time.Minute); roomtest.Sync(t, x.hub) }, "lobby.rejected"},
		{"refused at the admission", func(x *lbEnv, w *jtClient) {
			ban := x.rlSubmit(x.hub, x.host, func(b room.MemberCmd) room.Command { return room.BanCmd{MemberCmd: b, Target: banned.pid} })
			mtResult(t, ban)
			if got := lbResult[protocol.LobbyChangedResult](t, x.accept(x.host, w)); got.Changed {
				t.Fatal("the admission was refused: changed must be false")
			}
		}, "room.denied"},
	} {
		t.Run(c.name, func(t *testing.T) {
			x := newLB(t, lbOpts{cfg: room.Config{LobbyMaxWait: 2 * time.Minute}})
			w := x.client("Bob")
			if c.name == "refused at the admission" {
				banned = x.member("Mem")
				w.uuid, w.join.ClientUUID = banned.uuid, banned.uuid // the same browser as the member that gets banned
			}
			x.h.Clock.Advance(time.Second)
			if o := x.tryJoin(w); o.Err != nil || o.Res.Type != "lobby.waiting" {
				t.Fatalf("join = %s", o)
			}
			g, _ := x.grLose(x.hub, w)
			c.do(x, w)
			kept := gsKept(t, g)
			if len(kept) != 1 || kept[0].Type != c.typ {
				t.Fatalf("the grace buffer holds %v, want exactly one %s", t09TypesOf(kept), c.typ)
			}
			if x.releases(w) != 1 || len(x.waiting()) != 0 {
				t.Fatalf("released %d times, waiting %v", x.releases(w), x.waiting())
			}
		})
	}
}

func t09TypesOf(envs []protocol.Envelope) []string {
	out := make([]string, len(envs))
	for i, e := range envs {
		out[i] = string(e.Type)
	}
	return out
}

// A waiter that resumed is no longer "in grace": admitted afterwards it is a member like any other, online.
func TestGraceLobbyWaiterResumedAndThenAdmittedIsOnline(t *testing.T) {
	x := newLB(t, lbOpts{})
	w := x.wait("Bob")
	x.grLose(x.hub, w)
	nb := roomtest.NewFakeConn("conn-b2")
	x.grResume(x.hub, w, nb)
	lbOK(t, x.accept(x.host, w))
	if mi, ok := x.h.Manager.Member("room-a", w.pid); !ok || mi.Connection != protocol.ConnOnline {
		t.Fatalf("member = %+v %v", mi, ok)
	}
	types := jtTypes(t, nb)
	if len(types) != 3 || types[0] != "lobby.waiting" || types[1] != "lobby.admitted" || types[2] != "room.joined" {
		t.Fatalf("the waiter on its new connection got %v", types)
	}
}

// ---- the time limit (P2-T17) and the close of the room ----

// newGrTL is a time limit environment whose PeerLeft events arrive on a channel.
func newGrTL(t *testing.T, cfg room.Config) (*tlEnv, *grEvents) {
	t.Helper()
	ev := &grEvents{ch: make(chan room.PeerLeft, 32)}
	return newTL(t, cfg, func(_ *jtEnv, d *room.Deps) { d.Sink = ev }), ev
}

// A member in its grace when the time limit ends has its session ended with the close of the room (4006), leaves once with
// PeerLeft{time_limit} carrying the time of the loss, and so does a waiter of the lobby in its grace (its session ends).
func TestGraceMemberAndWaiterInGraceWhenTheTimeLimitEndsHaveTheirSessionsEnded(t *testing.T) {
	e, events := newGrTL(t, room.Config{LobbyDefault: true})
	a := e.tlJoin("Alice", tlPresenter(), 60)
	b := e.tlJoin("Bob", tlPresenter(), 0)
	w := e.client("Waiter")
	if o := e.join(e.rm, w); o.Res.Type != "lobby.waiting" {
		t.Fatalf("the guest did not wait: %v", o)
	}
	lostAt := e.h.Clock.Now()
	gb, _ := e.grLose(e.rm, b)
	gw, _ := e.grLose(e.rm, w)
	e.h.Clock.Advance(60 * time.Second) // the deadline
	e.tlFlush()                         // and the grace
	if got := gb.closed(); len(got) != 1 || got[0] != protocol.CloseRoomClosed {
		t.Fatalf("the member in grace: %v", got)
	}
	if got := gw.closed(); len(got) != 1 || got[0] != protocol.CloseRoomClosed {
		t.Fatalf("the waiter in grace: %v", got)
	}
	if ends := a.conn.Ends(); len(ends) != 1 || ends[0].Code != protocol.CloseRoomClosed {
		t.Fatalf("the live member: its session was not ended: %v", ends)
	}
	left := map[room.PeerID]room.PeerLeft{}
	for range 2 {
		pl := events.next(t)
		left[pl.Peer] = pl
	}
	if pb, ok := left[b.pid]; !ok || pb.Reason != protocol.LeaveTimeLimit || !pb.DisconnectedAt().Equal(lostAt) {
		t.Fatalf("PeerLeft of the member in grace: %+v", left[b.pid])
	}
	if pa := left[a.pid]; pa.Reason != protocol.LeaveTimeLimit || !pa.DisconnectedAt().IsZero() {
		t.Fatalf("PeerLeft of the live member: %+v", pa)
	}
}

// A member that resumes during the grace of the limit is told when it will be disconnected: the original disconnectAt,
// after the snapshot and before the buffered relays.
func TestResumeDuringTheTimeLimitGraceIsToldWhenItWillBeDisconnected(t *testing.T) {
	e := newTL(t, room.Config{})
	a := e.tlJoin("Alice", tlPresenter(), 60)
	b := e.tlJoin("Bob", auth.ConnectIdentity{}, 0)
	e.grLose(e.rm, b)
	e.h.Clock.Advance(60 * time.Second)
	roomtest.Sync(t, e.rm)
	in := tlInfo(t, e.rm)
	if !in.Reached {
		t.Fatalf("the limit is not reached: %+v", in)
	}
	if o := e.rlSubmit(e.rm, a, rlRelay("webrtc.ice", b, grICE(1))); o.Err != nil { // sent while Bob is away
		t.Fatal(o.Err)
	}
	e.h.Clock.Advance(5 * time.Second) // the original disconnectAt is not the moment of the resume
	roomtest.Sync(t, e.rm)
	nb := roomtest.NewFakeConn("conn-b2")
	e.grResume(e.rm, b, nb)
	got := jtFrames(t, nb)
	if len(got) != 3 || got[0].Type != "room.joined" || got[1].Type != "room.timelimit.ended" || got[2].Type != "webrtc.ice" {
		t.Fatalf("the resumed connection got %v", jtTypes(t, nb))
	}
	end := jtDecode[protocol.TimeLimitEnded](t, got[1].Payload)
	if end.GraceMs != 15000 || end.DisconnectAt != in.DisconnectAt.UnixMilli() {
		t.Fatalf("ended = %+v, want graceMs 15000 and disconnectAt %d", end, in.DisconnectAt.UnixMilli())
	}
	if j := jtDecodeJoined(t, nb.Frames()[0].Bytes); j.Room.TimeLimit == nil || !j.Room.TimeLimit.Reached {
		t.Fatalf("the snapshot says %+v", j.Room.TimeLimit)
	}
}

// Without a limit, or before it is reached, a resume says nothing about it.
func TestResumeSaysNothingOfATimeLimitThatIsNotReached(t *testing.T) {
	e := newTL(t, room.Config{})
	e.tlJoin("Alice", tlPresenter(), 60)
	b := e.tlJoin("Bob", auth.ConnectIdentity{}, 0)
	e.grLose(e.rm, b)
	nb := roomtest.NewFakeConn("conn-b2")
	e.grResume(e.rm, b, nb)
	if got := jtTypes(t, nb); len(got) != 1 || got[0] != "room.joined" {
		t.Fatalf("the resumed connection got %v", got)
	}
}

// The close of a room (idle, shutdown) ends the sessions of the members and of the waiters in grace as well.
func TestGraceShutdownOfTheRoomEndsTheSessionsInGrace(t *testing.T) {
	e := newTL(t, room.Config{LobbyDefault: true})
	live := e.tlJoin("Alice", tlPresenter(), 0)
	b := e.tlJoin("Bob", tlPresenter(), 0)
	w, wLive := e.client("Waiter"), e.client("WaiterLive")
	for _, c := range []*jtClient{w, wLive} {
		if o := e.join(e.rm, c); o.Res.Type != "lobby.waiting" {
			t.Fatalf("the guest did not wait: %v", o)
		}
	}
	gb, _ := e.grLose(e.rm, b)
	gw, _ := e.grLose(e.rm, w)
	if err := e.rm.Submit(bg(), room.ShutdownCmd{}); err != nil {
		t.Fatal(err)
	}
	roomtest.Sync(t, e.rm)
	e.h.Clock.Advance(time.Second) // the flush
	waitDone(t, e.rm)
	for name, g := range map[string]*grSink{"member": gb, "waiter": gw} {
		if got := g.closed(); len(got) != 1 || got[0] != protocol.CloseServerShutdown {
			t.Fatalf("the %s in grace: %v", name, got)
		}
	}
	for name, c := range map[string]*jtClient{"member": live, "waiter": wLive} { // a live connection too: its session is ended, not just closed
		if ends := c.conn.Ends(); len(ends) != 1 || ends[0].Code != protocol.CloseServerShutdown {
			t.Fatalf("the live %s: %v", name, ends)
		}
	}
}

// N1: a second loss of the same grace as production makes it: the registry chains sink1 to sink2 BEFORE the hub, which
// still holds sink1, is told ConnLostCmd(sink2). The relays of the first buffer, the ones sent while the hub still held sink1
// and the ones of the rest of the grace are all replayed, and the verdict says nothing was lost.
func TestGraceSecondLossWithTheRegistryChainKeepsTheRelays(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	cs := e.rlRoom(hub, "Alice", "Bob")
	a, b := cs[0], cs[1]
	g1 := room.NewGraceSink("g1", netip.Addr{}, nil)
	lose := func(s room.PeerConn) {
		ch := room.NewReply[room.SessionConnResult]()
		if err := hub.Submit(bg(), room.ConnLostCmd{Session: b.sid, At: e.h.Clock.Now(), Sink: s, Reply: ch}); err != nil {
			t.Fatal(err)
		}
		if _, err := room.Await(bg(), hub, ch); err != nil {
			t.Fatal(err)
		}
	}
	relay := func(i int) {
		if o := e.rlSubmit(hub, a, rlRelay("webrtc.ice", b, grICE(i))); o.Err != nil {
			t.Fatal(o.Err)
		}
	}
	lose(g1)
	relay(1)
	g1.Freeze() // the resume of the second connection froze the verdict...
	g2 := room.NewGraceSink("g2", netip.Addr{}, nil)
	g1.Supersede(g2) // ...it died: Detach made sink2 and chained sink1 to it
	relay(2)         // the hub still holds sink1
	lose(g2)         // the ConnLostCmd of the second loss
	relay(3)         // the rest of the grace
	nb := roomtest.NewFakeConn("conn-b3")
	e.grResume(hub, b, nb)
	got := jtTypes(t, nb)
	if len(got) != 4 || got[0] != "room.joined" || got[1] != "webrtc.ice" || got[2] != "webrtc.ice" || got[3] != "webrtc.ice" {
		t.Fatalf("after the resume: %v, want the snapshot and the three relays", got)
	}
}

// N3 (x16): a resume during the shutdown of the room is not told about the time limit (the room is closing anyway).
func TestResumeDuringTheShutdownSaysNothingOfATimeLimit(t *testing.T) {
	e := newTL(t, room.Config{})
	e.tlJoin("Alice", tlPresenter(), 60)
	b := e.tlJoin("Bob", auth.ConnectIdentity{}, 0)
	e.grLose(e.rm, b)
	e.h.Clock.Advance(60 * time.Second)
	roomtest.Sync(t, e.rm)
	if !tlInfo(t, e.rm).Reached {
		t.Fatal("the limit is not reached")
	}
	if err := e.rm.Submit(bg(), room.ShutdownCmd{}); err != nil {
		t.Fatal(err)
	}
	roomtest.Sync(t, e.rm)
	nb := roomtest.NewFakeConn("conn-b2")
	if rep := e.grResume(e.rm, b, nb); rep.Err != nil {
		t.Fatal(rep.Err)
	}
	if got := jtTypes(t, nb); len(got) != 1 || got[0] != "room.joined" {
		t.Fatalf("the resumed connection got %v", got)
	}
}
