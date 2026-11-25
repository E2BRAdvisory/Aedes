package room_test

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the lobby (P2-T16): the commands of the presenters, the admission that re-runs the join, the end of
// a wait, and the budget. Helpers carry the lb prefix.

// lbEnv is an access environment (the password pool and the attempt limiter are wired) whose rooms hold guests in
// the lobby, with the host already in room-a.
type lbEnv struct {
	*acEnv
	hub  room.RoomHub
	host *jtClient

	mu       sync.Mutex
	released map[room.PeerID]int // how many times JoinCmd.Released ran for a peer
}

type lbOpts struct {
	cfg room.Config
	max int // room.max_participants (0: 8)
}

func newLB(t *testing.T, o lbOpts) *lbEnv {
	t.Helper()
	o.cfg.LobbyDefault = true
	x := &lbEnv{released: map[room.PeerID]int{}}
	x.acEnv = newAC(t, acOpts{cfg: o.cfg, max: o.max})
	x.hub, x.host = x.acRoom("room-a")
	return x
}

func (x *lbEnv) releases(c *jtClient) int {
	x.mu.Lock()
	defer x.mu.Unlock()
	return x.released[c.pid]
}

// cmd is the JoinCmd of c with the Released hook recorded.
func (x *lbEnv) cmd(c *jtClient) (room.JoinCmd, chan room.Reply[room.JoinResult]) {
	cmd, ch := c.cmd(fmt.Sprintf("01892222-0000-7000-8000-%012d", x.seq.Add(1)))
	pid := c.pid
	cmd.Released = func() {
		x.mu.Lock()
		x.released[pid]++
		x.mu.Unlock()
	}
	return cmd, ch
}

// tryJoin joins c to the hub and returns the outcome.
func (x *lbEnv) tryJoin(c *jtClient) joinOutcome {
	x.t.Helper()
	cmd, ch := x.cmd(c)
	if err := x.hub.Submit(bg(), cmd); err != nil {
		x.t.Fatalf("submit: %v", err)
	}
	rep, err := room.Await(bg(), x.hub, ch)
	if err != nil {
		x.t.Fatalf("await: %v", err)
	}
	return joinOutcome{Res: rep.Value, Err: rep.Err}
}

// wait makes a new guest that waits in the lobby.
func (x *lbEnv) wait(name string) *jtClient {
	x.t.Helper()
	c := x.client(name)
	x.h.Clock.Advance(time.Second) // every waiter has its own instant
	if o := x.tryJoin(c); o.Err != nil || o.Res.Type != "lobby.waiting" {
		x.t.Fatalf("%s: outcome = %s, want lobby.waiting", name, o)
	}
	return c
}

// member joins a verified guest, who is not held in the lobby and is no presenter.
func (x *lbEnv) member(name string) *jtClient {
	x.t.Helper()
	c := x.client(name)
	c.ident = jtVerifiedIdentity("oidc:i|"+name, name, false)
	x.h.Clock.Advance(time.Second)
	if o := x.tryJoin(c); o.Err != nil || o.Res.Type != "room.joined" {
		x.t.Fatalf("%s: outcome = %s, want room.joined", name, o)
	}
	return c
}

func (x *lbEnv) accept(from, target *jtClient) rlOut {
	x.t.Helper()
	return x.rlSubmit(x.hub, from, func(b room.MemberCmd) room.Command { return room.LobbyAcceptCmd{MemberCmd: b, Target: target.pid} })
}

func (x *lbEnv) reject(from, target *jtClient) rlOut {
	x.t.Helper()
	return x.rlSubmit(x.hub, from, func(b room.MemberCmd) room.Command { return room.LobbyRejectCmd{MemberCmd: b, Target: target.pid} })
}

func (x *lbEnv) acceptAll(from *jtClient) rlOut {
	x.t.Helper()
	return x.rlSubmit(x.hub, from, func(b room.MemberCmd) room.Command { return room.LobbyAcceptAllCmd{MemberCmd: b} })
}

func (x *lbEnv) rejectAll(from *jtClient) rlOut {
	x.t.Helper()
	return x.rlSubmit(x.hub, from, func(b room.MemberCmd) room.Command { return room.LobbyRejectAllCmd{MemberCmd: b} })
}

func (x *lbEnv) set(from *jtClient, on bool) rlOut {
	x.t.Helper()
	return x.rlSubmit(x.hub, from, func(b room.MemberCmd) room.Command { return room.LobbySetCmd{MemberCmd: b, Enabled: on} })
}

// check verifies the invariants of the lobby on the hub goroutine.
func (x *lbEnv) check() {
	x.t.Helper()
	var err error
	run(x.t, x.hub, func(a room.HubAccess) { err = a.LobbyCheck() })
	if err != nil {
		x.t.Fatalf("lobby invariant: %v", err)
	}
}

func (x *lbEnv) waiting() []room.PeerID {
	x.t.Helper()
	var ids []room.PeerID
	run(x.t, x.hub, func(a room.HubAccess) { ids = a.LobbyIDs() })
	return ids
}

func (x *lbEnv) isMember(c *jtClient) bool {
	_, ok := x.h.Manager.Member(x.hub.ID(), c.pid)
	return ok
}

func lbOK(t testing.TB, o rlOut) {
	t.Helper()
	if o.Err != nil {
		t.Fatalf("request failed: %+v", o.Err)
	}
}

// lbResult decodes the result of the ack of o.
func lbResult[T any](t testing.TB, o rlOut) T {
	t.Helper()
	lbOK(t, o)
	if o.Res.Type != "ack" {
		t.Fatalf("answer type = %q, want an ack", o.Res.Type)
	}
	ack := jtDecode[protocol.Ack](t, jtEnvelope(t, o.Res.Frame).Payload)
	if !ack.OK {
		t.Fatalf("ack = %+v", ack)
	}
	var v T
	if err := json.Unmarshal(ack.Result, &v); err != nil {
		t.Fatalf("result %s: %v", ack.Result, err)
	}
	return v
}

// lbTypes are the types of the frames c received after the first n, with ack for an answer and "(push)" never
// added: a frame with an ackOf is "ack" or the typed answer, anything else is its type.
func lbTypes(t testing.TB, c *jtClient, n int) []string {
	t.Helper()
	var out []string
	for _, env := range rlSince(t, c, n) {
		out = append(out, string(env.Type))
	}
	return out
}

func lbWant(t testing.TB, what string, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("%s = %v, want %v", what, got, want)
	}
}

// lbList is the last lobby.list that c received after n frames, as the names of the entries.
func lbList(t testing.TB, c *jtClient, n int) []string {
	t.Helper()
	var payload json.RawMessage
	for _, env := range rlSince(t, c, n) {
		if env.Type == "lobby.list" {
			payload = env.Payload
		}
	}
	if payload == nil {
		t.Fatalf("%s got no lobby.list", c.join.DisplayName)
	}
	l := jtDecode[protocol.LobbyList](t, payload)
	if l.Entries == nil {
		t.Fatalf("lobby.list entries is null: %s", payload)
	}
	out := make([]string, len(l.Entries))
	for i, e := range l.Entries {
		out[i] = e.DisplayName
	}
	return out
}

func lbFrameOf(t testing.TB, c *jtClient, n int, typ protocol.MessageType) protocol.Envelope {
	t.Helper()
	for _, env := range rlSince(t, c, n) {
		if env.Type == typ {
			return env
		}
	}
	t.Fatalf("%s got no %s after %d frames: %v", c.join.DisplayName, typ, n, lbTypes(t, c, n))
	return protocol.Envelope{}
}

// ---- holding a guest and telling the presenters ----

// lobby.list reaches the presenter-level members on every change of the lobby, and nobody else.
func TestLobbyListGoesToPresentersOnEveryChange(t *testing.T) {
	x := newLB(t, lbOpts{})
	p := x.acPresenter(x.hub, "Presenter")
	v := x.member("Verified") // a guest member: not a presenter
	mv := rlMark(v)

	// each step: what the presenters are told, as the names in the list
	step := func(what string, do func(), want ...string) {
		t.Helper()
		mh, mp := rlMark(x.host), rlMark(p)
		do()
		if got := lbList(t, x.host, mh[0]); !slices.Equal(got, want) {
			t.Fatalf("%s: the host's list = %v, want %v", what, got, want)
		}
		if got := lbList(t, p, mp[0]); !slices.Equal(got, want) {
			t.Fatalf("%s: the presenter's list = %v, want %v", what, got, want)
		}
	}
	var w1, w2, w3 *jtClient
	step("a guest arrives", func() { w1 = x.wait("W1") }, "W1")
	step("another arrives", func() { w2 = x.wait("W2") }, "W1", "W2")
	step("the first leaves of its own accord", func() {
		if err := x.leave(x.hub, w1, protocol.LeaveLeft); err != nil {
			t.Fatal(err)
		}
	}, "W2")
	if x.releases(w1) != 0 {
		t.Fatal("a waiter that leaves of its own accord is not released: the caller clears its pointer")
	}
	step("a rejection", func() { lbOK(t, x.reject(x.host, w2)) })
	step("a third arrives", func() { w3 = x.wait("W3") }, "W3")
	step("an admission", func() { lbOK(t, x.accept(p, w3)) })

	// the guest member never heard of the lobby
	for _, env := range rlSince(t, v, mv[0]) {
		if env.Type == "lobby.list" {
			t.Fatal("a guest got lobby.list")
		}
	}
	x.check()
}

// A waiter is held with the right frames, is no member, and costs no PeerLeft.
func TestLobbyWaiterIsNoMember(t *testing.T) {
	x := newLB(t, lbOpts{})
	w := x.wait("Wendy")
	if x.isMember(w) {
		t.Fatal("a waiter is a member")
	}
	if got := x.waiting(); !slices.Equal(got, []room.PeerID{w.pid}) {
		t.Fatalf("lobby = %v", got)
	}
	if err := x.leave(x.hub, w, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	x.check()
	// the events: one member came, nobody left
	evs := x.h.Events.Wait(t, 2)
	if jtCountEvents(evs, "peer.left") != 0 {
		t.Fatalf("events = %v", x.h.Events.Names())
	}
}

// ---- accept ----

func TestLobbyAcceptAdmitsWithAPushedSnapshot(t *testing.T) {
	x := newLB(t, lbOpts{})
	p := x.acPresenter(x.hub, "Presenter")
	v := x.member("Verified")
	w := x.wait("Wendy")
	mh, mp, mv, mw := rlMark(x.host), rlMark(p), rlMark(v), rlMark(w)

	o := x.accept(x.host, w)
	if res := lbResult[protocol.LobbyChangedResult](t, o); !res.Changed {
		t.Fatalf("result = %+v", res)
	}
	// the waiter: lobby.admitted, then room.joined, both pushes (no ackOf)
	lbWant(t, "waiter frames", lbTypes(t, w, mw[0]), "lobby.admitted", "room.joined")
	fr := rlSince(t, w, mw[0])
	if fr[0].AckOf != "" || fr[1].AckOf != "" {
		t.Fatalf("the admission is a push, not an answer: ackOf %q %q", fr[0].AckOf, fr[1].AckOf)
	}
	if adm := jtDecode[protocol.LobbyAdmitted](t, fr[0].Payload); adm.By != string(x.host.pid) {
		t.Fatalf("admitted by %q, want the host %q", adm.By, x.host.pid)
	}
	j := jtDecodeJoined(t, jtFrameBytes(t, w, mw[0]+1))
	if j.Self.PeerID != string(w.pid) || j.Self.Role != protocol.RoleGuest || j.Room.HostID != string(x.host.pid) || j.RoomID != "room-a" {
		t.Fatalf("snapshot = self %+v host %q", j.Self, j.Room.HostID)
	}
	if len(j.Peers) != 3 || len(j.Lobby) != 0 || j.APIToken.APIToken == "" || len(j.ICE.Servers) == 0 || !strings.Contains(j.ICE.Servers[0].Username, string(w.pid)) {
		t.Fatalf("snapshot = %d peers, lobby %v, token %v, ice %+v", len(j.Peers), j.Lobby, j.APIToken.APIToken != "", j.ICE.Servers)
	}
	// the session pointer: Committed(true) at the wait, Committed(false) before the snapshot, and the first is not repeated
	if !slices.Equal(w.committed, []bool{true, false}) || w.framesAtCommit[1] != mw[0] {
		t.Fatalf("committed = %v at frames %v: the pointer must change before the first frame of the admission (%d frames)", w.committed, w.framesAtCommit, mw[0])
	}
	// the others hear a member joined, then the list; the presenter who decided gets the ack last
	lbWant(t, "host frames", lbTypes(t, x.host, mh[0]), "room.peer.joined", "lobby.list", "ack")
	lbWant(t, "presenter frames", lbTypes(t, p, mp[0]), "room.peer.joined", "lobby.list")
	lbWant(t, "guest member frames", lbTypes(t, v, mv[0]), "room.peer.joined")
	if got := lbList(t, x.host, mh[0]); len(got) != 0 {
		t.Fatalf("the list after the admission = %v", got)
	}
	if pj := jtDecode[protocol.RoomPeerJoined](t, lbFrameOf(t, v, mv[0], "room.peer.joined").Payload); pj.Peer.PeerID != string(w.pid) || pj.Peer.DisplayName != "Wendy" {
		t.Fatalf("peer.joined = %+v", pj)
	}
	if !x.isMember(w) || x.releases(w) != 0 {
		t.Fatalf("member = %v, releases = %d", x.isMember(w), x.releases(w))
	}
	x.check()

	// one PeerJoined per membership: the sequence of events, closed by a PeerLeft, has no duplicate
	if err := x.leave(x.hub, w, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	evs := x.h.Events.Wait(t, 6)
	var names []string
	for _, e := range evs {
		names = append(names, e.EventName())
	}
	want := []string{"room.created", "peer.joined", "peer.joined", "peer.joined", "peer.joined", "peer.left"}
	if !slices.Equal(names, want) {
		t.Fatalf("events = %v, want %v", names, want)
	}
}

// The admission frame bytes at position n of c.
func jtFrameBytes(t testing.TB, c *jtClient, n int) []byte {
	t.Helper()
	fr := c.conn.Frames()
	if n >= len(fr) {
		t.Fatalf("no frame %d of %d", n, len(fr))
	}
	return fr[n].Bytes
}

// lobby.accept and lobby.reject look in the LOBBY: a member, the sender and a stranger are room.not_in_lobby, and a
// member is never touched.
func TestLobbyTargetsTheLobbyOnly(t *testing.T) {
	x := newLB(t, lbOpts{})
	p := x.acPresenter(x.hub, "Presenter")
	w := x.wait("Wendy")
	stranger := x.client("Stranger") // never joined
	marks := rlMark(x.host, p, w)
	for _, tc := range []struct {
		name   string
		target *jtClient
	}{{"a member", p}, {"the sender", x.host}, {"a stranger", stranger}} {
		for kind, do := range map[string]func(*jtClient, *jtClient) rlOut{"accept": x.accept, "reject": x.reject} {
			acWantErr(t, do(x.host, tc.target), protocol.CodeRoomNotInLobby)
			_ = kind
		}
		_ = tc
	}
	rlQuiet(t, []*jtClient{x.host, p, w}, marks)
	if !x.isMember(p) || len(x.waiting()) != 1 {
		t.Fatal("something changed")
	}
}

// Only a presenter-level member decides, from the member table; a waiter is no member and gets room.not_joined.
func TestLobbyCommandsNeedAPresenter(t *testing.T) {
	x := newLB(t, lbOpts{})
	w := x.wait("Wendy")
	v := x.member("Verified")
	w2 := x.wait("Other")
	marks := rlMark(x.host, w, v, w2)
	for name, do := range map[string]func(*jtClient) rlOut{
		"accept":     func(c *jtClient) rlOut { return x.accept(c, w2) },
		"reject":     func(c *jtClient) rlOut { return x.reject(c, w2) },
		"accept_all": x.acceptAll,
		"reject_all": x.rejectAll,
		"set":        func(c *jtClient) rlOut { return x.set(c, false) },
	} {
		acWantErr(t, do(v), protocol.CodeAuthForbidden)
		acWantErr(t, do(w), protocol.CodeRoomNotJoined) // a waiter cannot admit itself or anybody
		_ = name
	}
	rlQuiet(t, []*jtClient{x.host, w, v, w2}, marks)
	if got := x.waiting(); !slices.Equal(got, []room.PeerID{w.pid, w2.pid}) || x.isMember(w) {
		t.Fatalf("lobby = %v", got)
	}
	// a guest that is made a presenter can decide
	run(t, x.hub, func(a room.HubAccess) { a.SetRole(v.pid, protocol.RolePresenter) })
	if res := lbResult[protocol.LobbyChangedResult](t, x.accept(v, w)); !res.Changed {
		t.Fatalf("result = %+v", res)
	}
}

// ---- reject ----

func TestLobbyRejectTellsTheWaiterAndFreesItsSession(t *testing.T) {
	x := newLB(t, lbOpts{})
	w := x.wait("Wendy")
	other := x.wait("Other")
	mh, mw, mo := rlMark(x.host), rlMark(w), rlMark(other)

	if res := lbResult[protocol.LobbyChangedResult](t, x.reject(x.host, w)); !res.Changed {
		t.Fatalf("result = %+v", res)
	}
	lbWant(t, "waiter frames", lbTypes(t, w, mw[0]), "lobby.rejected")
	rej := jtDecode[protocol.LobbyRejected](t, lbFrameOf(t, w, mw[0], "lobby.rejected").Payload)
	if rej.Reason != protocol.LobbyRejectedByPresenter || rej.By != string(x.host.pid) {
		t.Fatalf("rejected = %+v", rej)
	}
	lbWant(t, "host frames", lbTypes(t, x.host, mh[0]), "lobby.list", "ack")
	if got := lbList(t, x.host, mh[0]); !slices.Equal(got, []string{"Other"}) {
		t.Fatalf("list = %v", got)
	}
	lbWant(t, "the other waiter", lbTypes(t, other, mo[0])) // untouched
	if x.releases(w) != 1 || x.releases(other) != 0 || x.isMember(w) {
		t.Fatalf("releases = %d/%d member = %v", x.releases(w), x.releases(other), x.isMember(w))
	}
	x.check()

	// the session may join again at once: it is no longer in the lobby
	if o := x.tryJoin(w); o.Err != nil || o.Res.Type != "lobby.waiting" {
		t.Fatalf("second join = %s", o)
	}
	if !slices.Equal(w.committed, []bool{true, true}) {
		t.Fatalf("committed = %v", w.committed)
	}
	x.check()
}

// ---- accept all / reject all ----

func TestLobbyAcceptAllAndRejectAll(t *testing.T) {
	x := newLB(t, lbOpts{})
	// nothing waits: a success that pushes nothing
	mh := rlMark(x.host)
	if res := lbResult[protocol.LobbyCountResult](t, x.acceptAll(x.host)); res.Count != 0 {
		t.Fatalf("count = %+v", res)
	}
	if res := lbResult[protocol.LobbyCountResult](t, x.rejectAll(x.host)); res.Count != 0 {
		t.Fatalf("count = %+v", res)
	}
	lbWant(t, "host frames", lbTypes(t, x.host, mh[0]), "ack", "ack")

	ws := []*jtClient{x.wait("W1"), x.wait("W2"), x.wait("W3")}
	mh = rlMark(x.host)
	m := rlMark(ws...)
	if res := lbResult[protocol.LobbyCountResult](t, x.acceptAll(x.host)); res.Count != 3 {
		t.Fatalf("count = %+v", res)
	}
	// in order of arrival, one list for the operation, the ack last
	lbWant(t, "host frames", lbTypes(t, x.host, mh[0]), "room.peer.joined", "room.peer.joined", "room.peer.joined", "lobby.list", "ack")
	for i, env := range rlSince(t, x.host, mh[0])[:3] {
		if got := jtDecode[protocol.RoomPeerJoined](t, env.Payload).Peer.PeerID; got != string(ws[i].pid) {
			t.Fatalf("admission %d is %s, want %s", i, got, ws[i].pid)
		}
	}
	for i, w := range ws {
		lbWant(t, w.join.DisplayName, lbTypes(t, w, m[i]), append([]string{"lobby.admitted", "room.joined"}, slices.Repeat([]string{"room.peer.joined"}, len(ws)-1-i)...)...)
		if !x.isMember(w) {
			t.Fatalf("%s is no member", w.join.DisplayName)
		}
	}
	x.check()

	// reject all
	ws = []*jtClient{x.wait("W4"), x.wait("W5")}
	mh, m = rlMark(x.host), rlMark(ws...)
	if res := lbResult[protocol.LobbyCountResult](t, x.rejectAll(x.host)); res.Count != 2 {
		t.Fatalf("count = %+v", res)
	}
	lbWant(t, "host frames", lbTypes(t, x.host, mh[0]), "lobby.list", "ack")
	for i, w := range ws {
		lbWant(t, w.join.DisplayName, lbTypes(t, w, m[i]), "lobby.rejected")
		if x.releases(w) != 1 || x.isMember(w) {
			t.Fatalf("%s: releases %d member %v", w.join.DisplayName, x.releases(w), x.isMember(w))
		}
	}
	x.check()
}

// accept_all counts the waiters that are members; the ones that no longer fit are told room.denied and are out.
func TestLobbyAcceptAllCountsOnlyTheAdmitted(t *testing.T) {
	x := newLB(t, lbOpts{max: 3})
	ws := []*jtClient{x.wait("W1"), x.wait("W2"), x.wait("W3"), x.wait("W4")}
	m := rlMark(ws...)
	if res := lbResult[protocol.LobbyCountResult](t, x.acceptAll(x.host)); res.Count != 2 {
		t.Fatalf("count = %+v, want the 2 that fit", res)
	}
	for i, w := range ws {
		want := []string{"lobby.admitted", "room.joined"}
		if i == 0 {
			want = append(want, "room.peer.joined")
		}
		if i >= 2 {
			want = []string{"room.denied"}
		}
		lbWant(t, w.join.DisplayName, lbTypes(t, w, m[i]), want...)
	}
	if got := x.waiting(); len(got) != 0 {
		t.Fatalf("lobby = %v: the refused are out, not left waiting", got)
	}
	x.check()
}

// ---- lobby.set ----

func TestLobbySetPushesAndIsIdempotent(t *testing.T) {
	x := newLB(t, lbOpts{})
	p := x.acPresenter(x.hub, "Presenter")
	mh, mp := rlMark(x.host), rlMark(p)

	lbOK(t, x.set(x.host, false))
	// to every member, the sender included, before the ack
	lbWant(t, "host frames", lbTypes(t, x.host, mh[0]), "room.updated", "ack")
	lbWant(t, "presenter frames", lbTypes(t, p, mp[0]), "room.updated")
	up := jtDecode[protocol.RoomUpdated](t, lbFrameOf(t, p, mp[0], "room.updated").Payload)
	if up.LobbyEnabled == nil || *up.LobbyEnabled || up.By != string(x.host.pid) || up.ByName != "Host" {
		t.Fatalf("room.updated = %+v", up)
	}
	// a guest now joins without waiting, and its snapshot says so
	g := x.client("Guest")
	j := acWantJoined(t, x.tryJoin(g))
	if j.Room.LobbyEnabled {
		t.Fatal("the snapshot still says the lobby is on")
	}
	// the same state again: a success that pushes nothing
	mh, mp = rlMark(x.host), rlMark(p)
	lbOK(t, x.set(x.host, false))
	lbWant(t, "host frames", lbTypes(t, x.host, mh[0]), "ack")
	rlQuiet(t, []*jtClient{p}, mp)

	// and on again: a guest is held
	lbOK(t, x.set(p, true))
	if o := x.tryJoin(x.client("Late")); o.Res.Type != "lobby.waiting" {
		t.Fatalf("late = %s", o)
	}
	x.check()
}

// Turning the lobby off admits everybody, in order, before the ack, with the lobby off in their snapshots.
func TestLobbySetOffAdmitsEveryoneInOrder(t *testing.T) {
	x := newLB(t, lbOpts{})
	ws := []*jtClient{x.wait("W1"), x.wait("W2"), x.wait("W3")}
	mh, m := rlMark(x.host), rlMark(ws...)

	lbOK(t, x.set(x.host, false))
	lbWant(t, "host frames", lbTypes(t, x.host, mh[0]), "room.updated", "room.peer.joined", "room.peer.joined", "room.peer.joined", "lobby.list", "ack")
	if got := lbList(t, x.host, mh[0]); len(got) != 0 {
		t.Fatalf("list = %v", got)
	}
	for i, w := range ws {
		types := lbTypes(t, w, m[i])
		if types[0] != "room.updated" && types[0] != "lobby.admitted" {
			t.Fatalf("%s frames = %v", w.join.DisplayName, types)
		}
		j := jtDecodeJoined(t, jtFrameBytes(t, w, m[i]+slices.Index(types, "room.joined")))
		if j.Room.LobbyEnabled || len(j.Peers) != 1+i { // the host and the waiters admitted before it
			t.Fatalf("%s snapshot: lobbyEnabled %v, %d peers", w.join.DisplayName, j.Room.LobbyEnabled, len(j.Peers))
		}
		if !x.isMember(w) {
			t.Fatalf("%s is no member", w.join.DisplayName)
		}
	}
	// the first to be admitted is the first to have waited
	for i, env := range rlSince(t, x.host, mh[0])[1:4] {
		if jtDecode[protocol.RoomPeerJoined](t, env.Payload).Peer.PeerID != string(ws[i].pid) {
			t.Fatalf("admission %d out of order", i)
		}
	}
	x.check()
}

// ---- the admission re-runs the join ----

// What changed while the guest waited still holds at the admission: the answer is the push the step gives, the
// waiter is out of the lobby and released, and the presenter's ack says nothing changed.
func TestLobbyAdmissionRechecksTheJoin(t *testing.T) {
	type lbCase struct {
		x *lbEnv
		w *jtClient
	}
	cases := []struct {
		name string
		opts lbOpts
		// arrange runs while the waiter waits.
		arrange func(t *testing.T, e lbCase)
		// denied: the room.denied the waiter gets; rejected: it is told lobby.rejected instead; neither: it is admitted.
		denied   *protocol.RoomDenied
		rejected bool
	}{
		{
			name: "the room became full", opts: lbOpts{max: 2},
			arrange: func(t *testing.T, e lbCase) { e.x.member("Verified") },
			denied:  &protocol.RoomDenied{Reason: protocol.DenyFull},
		},
		{
			name: "the room was locked", opts: lbOpts{},
			arrange: func(t *testing.T, e lbCase) { lbOK(t, e.x.lock(e.x.hub, e.x.host, "secret")) },
			denied:  &protocol.RoomDenied{Reason: protocol.DenyLocked, Detail: "password_required"},
		},
		{
			name: "the name was taken", opts: lbOpts{},
			// a verified user whose name is locked to the one the waiter asked for: a verified name is not checked for uniqueness
			arrange: func(t *testing.T, e lbCase) {
				c := e.x.client("Whatever")
				c.ident = jtVerifiedIdentity("oidc:i|wendy", "Wendy", true)
				if o := e.x.tryJoin(c); o.Res.Type != "room.joined" {
					t.Fatalf("verified Wendy = %s", o)
				}
			},
			rejected: true,
		},
		{
			name: "the join lock does not apply to an admission", opts: lbOpts{},
			arrange: func(t *testing.T, e lbCase) { lbOK(t, e.x.joinLockSet(e.x.hub, e.x.host, true)) },
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			x := newLB(t, tc.opts)
			w := x.wait("Wendy")
			tc.arrange(t, lbCase{x, w})
			mh, mw := rlMark(x.host), rlMark(w)

			o := x.accept(x.host, w)
			res := lbResult[protocol.LobbyChangedResult](t, o)
			switch {
			case tc.denied != nil:
				lbWant(t, "waiter frames", lbTypes(t, w, mw[0]), "room.denied")
				env := rlSince(t, w, mw[0])[0]
				got := jtDecode[protocol.RoomDenied](t, env.Payload)
				if env.AckOf != "" || got.Reason != tc.denied.Reason || got.Detail != tc.denied.Detail {
					t.Fatalf("denied = %+v ackOf %q, want %+v as a push", got, env.AckOf, tc.denied)
				}
			case tc.rejected:
				lbWant(t, "waiter frames", lbTypes(t, w, mw[0]), "lobby.rejected")
			default:
				lbWant(t, "waiter frames", lbTypes(t, w, mw[0]), "lobby.admitted", "room.joined")
			}
			admitted := tc.denied == nil && !tc.rejected
			if res.Changed != admitted || x.isMember(w) != admitted {
				t.Fatalf("changed = %v member = %v, want %v", res.Changed, x.isMember(w), admitted)
			}
			if got := x.releases(w); (got == 1) == admitted {
				t.Fatalf("releases = %d with admitted = %v", got, admitted)
			}
			if wantCommitted := map[bool][]bool{true: {true, false}, false: {true}}[admitted]; !slices.Equal(w.committed, wantCommitted) {
				t.Fatalf("committed = %v, want %v", w.committed, wantCommitted)
			}
			if !admitted {
				for _, c := range rlSince(t, x.host, mh[0]) {
					if c.Type == "room.peer.joined" {
						t.Fatal("the others were told of a member that did not join")
					}
				}
			}
			if got := lbList(t, x.host, mh[0]); len(got) != 0 {
				t.Fatalf("list = %v: the waiter is out of the lobby either way", got)
			}
			x.check()
		})
	}
}

// A password verified before the wait is not asked again (the join keeps no password), while a lock that changed
// meanwhile (a new generation) is.
func TestLobbyAdmissionKeepsAVerifiedPasswordUntilTheLockChanges(t *testing.T) {
	x := newLB(t, lbOpts{})
	lbOK(t, x.lock(x.hub, x.host, "secret"))

	w := x.client("Wendy")
	w.join.Password = "secret"
	if o := x.tryJoin(w); o.Res.Type != "lobby.waiting" {
		t.Fatalf("wendy = %s", o)
	}
	if got := x.pool.verifies.Load(); got != 1 {
		t.Fatalf("comparisons = %d", got)
	}
	run(t, x.hub, func(a room.HubAccess) {
		for _, pw := range a.LobbyPasswords() {
			if pw != "" {
				t.Error("the waiting join keeps the password")
			}
		}
	})
	mw := rlMark(w)
	if res := lbResult[protocol.LobbyChangedResult](t, x.accept(x.host, w)); !res.Changed {
		t.Fatalf("result = %+v", res)
	}
	lbWant(t, "waiter frames", lbTypes(t, w, mw[0]), "lobby.admitted", "room.joined")
	if got := x.pool.verifies.Load(); got != 1 {
		t.Fatalf("the password was compared again: %d comparisons", got)
	}

	// another waiter verified against the first lock; the lock is then replaced
	w2 := x.client("Other")
	w2.join.Password = "secret"
	if o := x.tryJoin(w2); o.Res.Type != "lobby.waiting" {
		t.Fatalf("other = %s", o)
	}
	lbOK(t, x.unlock(x.hub, x.host))
	lbOK(t, x.lock(x.hub, x.host, "secret")) // the same password, a new lock
	mw2 := rlMark(w2)
	if res := lbResult[protocol.LobbyChangedResult](t, x.accept(x.host, w2)); res.Changed {
		t.Fatalf("result = %+v, want the join refused", res)
	}
	d := jtDecode[protocol.RoomDenied](t, rlSince(t, w2, mw2[0])[0].Payload)
	if d.Reason != protocol.DenyLocked || d.Detail != "password_required" {
		t.Fatalf("denied = %+v", d)
	}
	x.check()
}

// The admission uses the CURRENT connection of the waiter (a resume replaces it): the frames and the member go there.
func TestLobbyAdmissionUsesTheCurrentConnection(t *testing.T) {
	x := newLB(t, lbOpts{})
	w := x.wait("Wendy")
	fresh := roomtest.NewFakeConn("conn-after-resume")
	run(t, x.hub, func(a room.HubAccess) { a.SetWaiterConn(w.pid, fresh) })
	oldFrames := len(w.conn.Frames())

	lbOK(t, x.accept(x.host, w))
	if got := len(w.conn.Frames()); got != oldFrames {
		t.Fatalf("the old connection got %d more frames", got-oldFrames)
	}
	var types []string
	for _, f := range fresh.Frames() {
		types = append(types, string(jtEnvelope(t, f.Bytes).Type))
	}
	lbWant(t, "new connection frames", types, "lobby.admitted", "room.joined")
	// and it is the member's connection: a push to the member lands there
	b := x.rlSubmit(x.hub, x.host, func(base room.MemberCmd) room.Command {
		return room.PeerStatusCmd{MemberCmd: base, Media: protocol.PeerMediaPatch{Hand: lbPtr(true)}}
	})
	lbOK(t, b)
	if got := len(fresh.Frames()); got != 3 {
		t.Fatalf("the new connection has %d frames, want the status push too", got)
	}
}

func lbPtr[T any](v T) *T { return &v }

// A waiter whose connection is dead (its queue refuses frames; after P2-T14 a waiter in grace) is admitted like any
// join whose connection dies right after the commit: it is a member whose connection is closed, and the end of its
// session removes it: no ghost.
func TestLobbyAdmissionOfADeadConnectionLeavesNoGhost(t *testing.T) {
	x := newLB(t, lbOpts{})
	w := x.wait("Wendy")
	w.conn.SetSendOK(false)
	res := lbResult[protocol.LobbyChangedResult](t, x.accept(x.host, w))
	if !res.Changed || !hasClose(w.conn, protocol.CloseSlowConsumer) {
		t.Fatalf("changed = %v closes = %+v", res.Changed, w.conn.Closes())
	}
	if !x.isMember(w) {
		t.Fatal("the commit did not happen")
	}
	mh := rlMark(x.host)
	if err := x.leave(x.hub, w, protocol.LeaveLeft); err != nil { // what the end of the session does
		t.Fatal(err)
	}
	if x.isMember(w) || !slices.Contains(lbTypes(t, x.host, mh[0]), "room.peer.left") {
		t.Fatal("the member stays")
	}
	x.check()
}

// ---- the end of a wait ----

func TestLobbyWaitTimesOut(t *testing.T) {
	x := newLB(t, lbOpts{})
	w1 := x.wait("W1") // t0 + 1 s
	x.h.Clock.Advance(4*time.Minute + 59*time.Second)
	w2 := x.wait("W2") // t0 + 5 min
	mh, m := rlMark(x.host), rlMark(w1, w2)
	x.wait("W3") // one timer serves the lobby (the timer table of the hub has one entry per kind): LobbyCheck below

	// 15 minutes after W1 began to wait, less a second: nothing
	x.h.Clock.Advance(10*time.Minute - 2*time.Second)
	roomtest.Sync(t, x.hub)
	lbWant(t, "w1", lbTypes(t, w1, m[0]))
	// the instant it is reached
	x.h.Clock.Advance(time.Second)
	roomtest.Sync(t, x.hub)
	rej := jtDecode[protocol.LobbyRejected](t, lbFrameOf(t, w1, m[0], "lobby.rejected").Payload)
	if rej.Reason != protocol.LobbyRejectedTimeout || rej.By != "" {
		t.Fatalf("rejected = %+v", rej)
	}
	lbWant(t, "w2", lbTypes(t, w2, m[1])) // not its turn yet
	if x.releases(w1) != 1 || x.releases(w2) != 0 {
		t.Fatalf("releases = %d %d", x.releases(w1), x.releases(w2))
	}
	if got := lbList(t, x.host, mh[0]); !slices.Equal(got, []string{"W2", "W3"}) {
		t.Fatalf("list = %v", got)
	}
	x.check()

	// the timer follows the next oldest: W2 began 4 min after W1 + 1 s... it expires 5 min after W1's instant
	x.h.Clock.Advance(4*time.Minute + 59*time.Second)
	roomtest.Sync(t, x.hub)
	lbWant(t, "w2 before its time", lbTypes(t, w2, m[1]))
	x.h.Clock.Advance(time.Second)
	roomtest.Sync(t, x.hub)
	if got := jtDecode[protocol.LobbyRejected](t, lbFrameOf(t, w2, m[1], "lobby.rejected").Payload).Reason; got != protocol.LobbyRejectedTimeout {
		t.Fatalf("w2 rejected = %s", got)
	}
	x.check()

	// the last one goes, and nothing is left armed
	x.h.Clock.Advance(time.Hour)
	roomtest.Sync(t, x.hub)
	if got := x.waiting(); len(got) != 0 {
		t.Fatalf("lobby = %v", got)
	}
	x.check()
}

// Several waiters that reach the limit at the same instant leave in one operation: one list.
func TestLobbyTimeoutOfSeveralIsOneOperation(t *testing.T) {
	x := newLB(t, lbOpts{cfg: room.Config{LobbyMaxWait: 2 * time.Minute}})
	var ws []*jtClient
	for i := range 3 {
		ws = append(ws, x.client(fmt.Sprintf("W%d", i)))
	}
	for _, w := range ws { // the same instant
		if o := x.tryJoin(w); o.Res.Type != "lobby.waiting" {
			t.Fatalf("%s = %s", w.join.DisplayName, o)
		}
	}
	mh, m := rlMark(x.host), rlMark(ws...)
	x.h.Clock.Advance(2*time.Minute - time.Second)
	roomtest.Sync(t, x.hub)
	rlQuiet(t, []*jtClient{x.host}, mh)
	x.h.Clock.Advance(time.Second)
	roomtest.Sync(t, x.hub)
	for i, w := range ws {
		lbWant(t, w.join.DisplayName, lbTypes(t, w, m[i]), "lobby.rejected")
	}
	lbWant(t, "host frames", lbTypes(t, x.host, mh[0]), "lobby.list")
	x.check()
}

// A waiter that leaves moves the timer to the next one, and the last one to leave stops it.
func TestLobbyTimerFollowsTheLeavers(t *testing.T) {
	x := newLB(t, lbOpts{})
	w1 := x.wait("W1")
	x.h.Clock.Advance(5 * time.Minute)
	w2 := x.wait("W2")
	x.check()
	if err := x.leave(x.hub, w1, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	x.check()
	m := rlMark(w2)
	x.h.Clock.Advance(14 * time.Minute) // past the old timer (W1 + 15 min), W2 has waited 14
	roomtest.Sync(t, x.hub)
	lbWant(t, "w2", lbTypes(t, w2, m[0]))
	x.check()
	x.h.Clock.Advance(time.Minute + time.Second)
	roomtest.Sync(t, x.hub)
	lbWant(t, "w2 at its time", lbTypes(t, w2, m[0]), "lobby.rejected")
	x.check()

	// nobody waits: no timer, and the clock can go on
	w3 := x.wait("W3")
	if err := x.leave(x.hub, w3, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	x.check()
	x.h.Clock.Advance(time.Hour)
	roomtest.Sync(t, x.hub)
}

// A rebuilt hub keeps the waiters and arms its own timer: the wait still ends at the same instant.
func TestLobbyRebuiltHubKeepsTheWaitersAndTheirTimer(t *testing.T) {
	x := newLB(t, lbOpts{})
	w := x.wait("Wendy")
	x.h.Clock.Advance(10 * time.Minute)
	old := x.hub
	for range 5 {
		panicOnce(t, old)
	}
	waitDone(t, old)
	cur := mustGet(t, x.h, "room-a")
	roomtest.Sync(t, cur)
	x.hub = cur
	x.check()
	m := rlMark(w)
	x.h.Clock.Advance(5*time.Minute - time.Second)
	roomtest.Sync(t, cur)
	lbWant(t, "before the limit", lbTypes(t, w, m[0]))
	x.h.Clock.Advance(time.Second)
	roomtest.Sync(t, cur)
	lbWant(t, "at the limit", lbTypes(t, w, m[0]), "lobby.rejected")
	if x.releases(w) != 1 { // the callbacks live in the seed
		t.Fatalf("releases = %d", x.releases(w))
	}
	x.check()
}

// Closing the room tells the waiters, before the close; stopping the server does not (they have session.shutdown).
func TestLobbyRoomClosedIsToldToTheWaiters(t *testing.T) {
	x := newLB(t, lbOpts{})
	w := x.wait("Wendy")
	m := rlMark(w)
	run(t, x.hub, func(a room.HubAccess) { a.CloseAll(protocol.CloseRoomClosed) })
	lbWant(t, "waiter frames", lbTypes(t, w, m[0]), "lobby.rejected")
	rej := jtDecode[protocol.LobbyRejected](t, rlSince(t, w, m[0])[0].Payload)
	if rej.Reason != protocol.LobbyRejectedRoomClosed || !hasClose(w.conn, protocol.CloseRoomClosed) {
		t.Fatalf("rejected = %+v closes = %+v", rej, w.conn.Closes())
	}
}

func TestLobbyServerShutdownIsNotARoomClosedNotice(t *testing.T) {
	x := newLB(t, lbOpts{})
	w := x.wait("Wendy")
	if err := x.hub.Submit(bg(), room.ShutdownCmd{}); err != nil {
		t.Fatal(err)
	}
	roomtest.Sync(t, x.hub)
	// a decision that arrives while the room is closing is refused
	acWantErr(t, x.accept(x.host, w), protocol.CodeServerShuttingDown)
	acWantErr(t, x.acceptAll(x.host), protocol.CodeServerShuttingDown)
	acWantErr(t, x.rejectAll(x.host), protocol.CodeServerShuttingDown)
	acWantErr(t, x.reject(x.host, w), protocol.CodeServerShuttingDown)
	acWantErr(t, x.set(x.host, false), protocol.CodeServerShuttingDown)
	x.h.Clock.Advance(time.Second)
	waitDone(t, x.hub)
	if len(jtOfType(t, w.conn, "lobby.rejected")) != 0 || len(jtOfType(t, w.conn, "session.shutdown")) != 1 || !hasClose(w.conn, protocol.CloseServerShutdown) {
		t.Fatalf("waiter frames = %v closes = %+v", jtTypes(t, w.conn), w.conn.Closes())
	}
}

// ---- the cap ----

// A lobby holds lobbyWaitersMax (64) waiters; the next one is denied full (detail lobby_full), is not held and
// does not move the session pointer, and a place that frees up is usable.
func TestLobbyIsCapped(t *testing.T) {
	x := newLB(t, lbOpts{})
	var ws []*jtClient
	for i := range 64 {
		ws = append(ws, x.wait(fmt.Sprintf("W%02d", i)))
	}
	extra := x.client("Extra")
	o := x.tryJoin(extra)
	acWantDenied(t, o, protocol.DenyFull, "lobby_full")
	if len(extra.committed) != 0 || len(x.waiting()) != 64 {
		t.Fatalf("committed = %v, waiting = %d", extra.committed, len(x.waiting()))
	}
	if err := x.leave(x.hub, ws[10], protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if o := x.tryJoin(extra); o.Res.Type != "lobby.waiting" {
		t.Fatalf("after a place freed up: %s", o)
	}
	x.check()
}

// With a full lobby of the worst names and the largest avatars, room.joined and lobby.list stay under the cap: the
// avatars go first, and an entry is never more than lobbyEntryBytes.
func TestLobbyFullStaysUnderTheFrameCap(t *testing.T) {
	x := newLB(t, lbOpts{})
	avatar := "data:image/webp;base64," + strings.Repeat("A", 20<<10)
	for i := range 64 {
		c := x.client(strings.Repeat("<", 60) + fmt.Sprintf("%04d", i)) // "<" is six bytes once escaped
		c.join.Avatar = avatar
		x.h.Clock.Advance(time.Second)
		if o := x.tryJoin(c); o.Res.Type != "lobby.waiting" {
			t.Fatalf("waiter %d = %s", i, o)
		}
	}
	for _, f := range x.host.conn.Frames() {
		if len(f.Bytes) > protocol.OutboundEnvelopeMaxBytes {
			t.Fatalf("a frame of %d bytes was sent", len(f.Bytes))
		}
	}
	frames := jtOfType(t, x.host.conn, "lobby.list")
	full := jtDecode[protocol.LobbyList](t, frames[len(frames)-1].Payload)
	if len(full.Entries) != 64 {
		t.Fatalf("the last list has %d entries", len(full.Entries))
	}
	for _, e := range full.Entries {
		if e.Avatar != "" {
			t.Fatal("the avatars were not dropped from the list that would exceed the cap")
		}
		raw, _ := json.Marshal(e)
		if len(raw) > 512 {
			t.Fatalf("an entry takes %d bytes", len(raw))
		}
	}
	// the snapshot of a presenter who joins now
	p := x.client("Presenter")
	p.ident = jtPresenterIdentity("jwt:late")
	o := x.tryJoin(p)
	if len(o.Res.Frame) > protocol.OutboundEnvelopeMaxBytes {
		t.Fatalf("room.joined of %d bytes", len(o.Res.Frame))
	}
	if j := acWantJoined(t, o); len(j.Lobby) != 64 {
		t.Fatalf("the snapshot has %d waiters", len(j.Lobby))
	}
}

// ---- a model of the lobby under random operations ----

// Whatever a presenter and the waiters do, the lobby stays consistent with a model: the waiters are exactly the
// ones that joined and were neither admitted, rejected, timed out nor gone, in order; each ends in one state;
// every wait ended by the hub released its session once, and no waiter is ever a member as well.
func TestLobbyRandomOperationsKeepTheModel(t *testing.T) {
	for seed := uint64(1); seed <= 8; seed++ {
		t.Run(fmt.Sprintf("seed%d", seed), func(t *testing.T) {
			x := newLB(t, lbOpts{max: 6, cfg: room.Config{LobbyMaxWait: 10 * time.Minute}})
			rng := rand.New(rand.NewPCG(seed, 99))
			var queue []*jtClient // the model: who waits, in order
			members := map[room.PeerID]*jtClient{}
			ended := map[room.PeerID]int{} // times the hub ended the wait of a client (released)
			n := 0
			lobbyOn := true
			drop := func(c *jtClient) {
				i := slices.Index(queue, c)
				queue = slices.Delete(queue, i, i+1)
			}
			for step := range 120 {
				switch op := rng.IntN(10); {
				case op <= 2 && len(queue) < 60: // a guest arrives
					n++
					c := x.client(fmt.Sprintf("G%d", n))
					x.h.Clock.Advance(time.Duration(1+rng.IntN(30)) * time.Second)
					o := x.tryJoin(c)
					switch {
					case !lobbyOn && o.Res.Type == "room.joined":
						members[c.pid] = c
					case o.Res.Type == "room.denied" && o.Res.Denied.Reason == protocol.DenyFull: // step 13 comes before the lobby: a full room holds nobody
					case lobbyOn && o.Res.Type == "lobby.waiting":
						queue = append(queue, c)
					default:
						t.Fatalf("step %d: join = %s (lobby on: %v)", step, o, lobbyOn)
					}
				case op == 3 && len(queue) > 0: // accept one
					c := queue[rng.IntN(len(queue))]
					res := lbResult[protocol.LobbyChangedResult](t, x.accept(x.host, c))
					drop(c)
					if res.Changed {
						members[c.pid] = c
					} else {
						ended[c.pid]++
					}
				case op == 4 && len(queue) > 0: // reject one
					c := queue[rng.IntN(len(queue))]
					lbResult[protocol.LobbyChangedResult](t, x.reject(x.host, c))
					drop(c)
					ended[c.pid]++
				case op == 5 && len(queue) > 0: // one leaves
					c := queue[rng.IntN(len(queue))]
					if err := x.leave(x.hub, c, protocol.LeaveLeft); err != nil {
						t.Fatalf("step %d: leave: %+v", step, err)
					}
					drop(c)
				case op == 6: // accept all, or reject all
					if rng.IntN(2) == 0 {
						res := lbResult[protocol.LobbyCountResult](t, x.acceptAll(x.host))
						got := 0
						for _, c := range queue {
							if x.isMember(c) {
								members[c.pid] = c
								got++
							} else {
								ended[c.pid]++
							}
						}
						if res.Count != got {
							t.Fatalf("step %d: accept_all counted %d, %d are members", step, res.Count, got)
						}
					} else {
						res := lbResult[protocol.LobbyCountResult](t, x.rejectAll(x.host))
						if res.Count != len(queue) {
							t.Fatalf("step %d: reject_all counted %d of %d", step, res.Count, len(queue))
						}
						for _, c := range queue {
							ended[c.pid]++
						}
					}
					queue = nil
				case op == 7: // the switch
					lobbyOn = !lobbyOn
					lbOK(t, x.set(x.host, lobbyOn))
					if !lobbyOn {
						for _, c := range queue {
							if x.isMember(c) {
								members[c.pid] = c
							} else {
								ended[c.pid]++
							}
						}
						queue = nil
					}
				case op == 8 && len(members) > 0: // a member leaves, which makes room
					var ids []room.PeerID
					for pid := range members {
						ids = append(ids, pid)
					}
					slices.Sort(ids)
					c := members[ids[rng.IntN(len(ids))]]
					if err := x.leave(x.hub, c, protocol.LeaveLeft); err != nil {
						t.Fatalf("step %d: member leave: %+v", step, err)
					}
					delete(members, c.pid)
				default: // time passes
					x.h.Clock.Advance(time.Duration(rng.IntN(240)) * time.Second)
					roomtest.Sync(t, x.hub)
					var keep []*jtClient
					for _, c := range queue {
						if len(jtOfType(t, c.conn, "lobby.rejected")) > 0 {
							ended[c.pid]++
							continue
						}
						keep = append(keep, c)
					}
					queue = keep
				}
				got := x.waiting()
				var want []room.PeerID
				for _, c := range queue {
					want = append(want, c.pid)
				}
				if !slices.Equal(got, want) {
					t.Fatalf("step %d: lobby = %v, model = %v", step, got, want)
				}
				x.check()
			}
			// every wait that the hub ended released its session once; a member never was released
			for _, c := range append([]*jtClient(nil), queue...) {
				if x.releases(c) != 0 {
					t.Fatalf("%s still waits but was released", c.join.DisplayName)
				}
			}
			for pid, k := range ended {
				if got := func() int { x.mu.Lock(); defer x.mu.Unlock(); return x.released[pid] }(); got != 1 || k != 1 {
					t.Fatalf("peer %s: ended %d times, released %d", pid, k, got)
				}
			}
			for _, c := range members {
				if x.releases(c) != 0 {
					t.Fatalf("member %s was released", c.join.DisplayName)
				}
			}
		})
	}
}

// ---- review 1: the switch in the seed, the rule of step 16, ejection, ban ----

// The state of the switch is part of the rebuild seed: after lobby.set a rebuilt hub starts with the same one.
func TestLobbySwitchSurvivesARebuild(t *testing.T) {
	for _, on := range []bool{true, false} {
		t.Run(fmt.Sprintf("set %v", on), func(t *testing.T) {
			x := newLB(t, lbOpts{}) // the lobby starts on
			if on {
				lbOK(t, x.set(x.host, false)) // from off to on
			}
			lbOK(t, x.set(x.host, on)) // nobody waits: only the seed can carry the new state
			old := x.hub
			for range 5 {
				panicOnce(t, old)
			}
			waitDone(t, old)
			cur := mustGet(t, x.h, "room-a")
			roomtest.Sync(t, cur)
			x.hub = cur
			var got bool
			run(t, cur, func(a room.HubAccess) { got = a.LobbyEnabled() })
			if got != on {
				t.Fatalf("lobby enabled after the rebuild = %v, want %v", got, on)
			}
			o := x.tryJoin(x.client("Guest"))
			if want := map[bool]protocol.MessageType{true: "lobby.waiting", false: "room.joined"}[on]; o.Res.Type != want {
				t.Fatalf("a guest after the rebuild: %s, want %s", o, want)
			}
		})
	}
}

// The rule of step 16: a lobby that is off but still has waiters (lobby.set(false) interrupted) is emptied by the
// next join, in order, once each, after the join itself.
func TestLobbyOffWithWaitersIsDrainedByTheNextJoin(t *testing.T) {
	x := newLB(t, lbOpts{})
	w1, w2, w3 := x.wait("W1"), x.wait("W2"), x.wait("W3")
	run(t, x.hub, func(a room.HubAccess) { a.ForceLobbyOff() })
	mh, m := rlMark(x.host), rlMark(w1, w2, w3)

	g := x.client("Guest")
	if o := x.tryJoin(g); o.Res.Type != "room.joined" {
		t.Fatalf("guest = %s", o)
	}
	roomtest.Sync(t, x.hub) // the join was answered; the net runs right after it, in the same command
	for i, w := range []*jtClient{w1, w2, w3} {
		if got := lbTypes(t, w, m[i]); !slices.Equal(got[:2], []string{"lobby.admitted", "room.joined"}) || count(got, "room.joined") != 1 {
			t.Fatalf("%s frames = %v", w.join.DisplayName, got)
		}
		if !x.isMember(w) {
			t.Fatalf("%s is no member", w.join.DisplayName)
		}
	}
	var joined []string
	for _, env := range rlSince(t, x.host, mh[0]) {
		if env.Type == "room.peer.joined" {
			joined = append(joined, jtDecode[protocol.RoomPeerJoined](t, env.Payload).Peer.DisplayName)
		}
	}
	if !slices.Equal(joined, []string{"Guest", "W1", "W2", "W3"}) {
		t.Fatalf("admission order = %v", joined)
	}
	if got := lbList(t, x.host, mh[0]); len(got) != 0 {
		t.Fatalf("list = %v", got)
	}
	x.check()
}

// The net does nothing while the lobby is on or when nobody waits.
func TestLobbyDrainIsANoOpWhileOnOrEmpty(t *testing.T) {
	x := newLB(t, lbOpts{})
	w := x.wait("Wendy")
	mw := rlMark(w)
	x.member("Verified") // a join while the lobby is on and somebody waits
	roomtest.Sync(t, x.hub)
	lbWant(t, "waiter frames", lbTypes(t, w, mw[0]))
	if got := x.waiting(); !slices.Equal(got, []room.PeerID{w.pid}) {
		t.Fatalf("lobby = %v", got)
	}
	lbOK(t, x.reject(x.host, w))
	run(t, x.hub, func(a room.HubAccess) { a.ForceLobbyOff() })
	mh := rlMark(x.host)
	x.tryJoin(x.client("Guest")) // off and empty
	roomtest.Sync(t, x.hub)
	for _, typ := range lbTypes(t, x.host, mh[0]) {
		if typ == "lobby.list" {
			t.Fatal("the net pushed a list for an empty lobby")
		}
	}
	x.check()
}

// eject_all: the waiters are told session.kicked and closed (the spec of 5.6 does not name them; P2-T15 chose this),
// and the lobby is left consistent: empty, no timer, no pointer still saying "waiting".
func TestLobbyEjectAllLeavesTheLobbyConsistent(t *testing.T) {
	x := newLB(t, lbOpts{})
	p := x.acPresenter(x.hub, "Presenter")
	w1, w2 := x.wait("W1"), x.wait("W2")
	m := rlMark(w1, w2)
	mp := rlMark(p)

	if o := x.rlSubmit(x.hub, x.host, func(b room.MemberCmd) room.Command { return room.EjectAllCmd{MemberCmd: b, Reason: "bye"} }); o.Err != nil {
		t.Fatalf("eject_all: %+v", o.Err)
	}
	for i, w := range []*jtClient{w1, w2} {
		lbWant(t, w.join.DisplayName, lbTypes(t, w, m[i]), "session.kicked")
		k := jtDecode[protocol.SessionKicked](t, rlSince(t, w, m[i])[0].Payload)
		if k.Kind != protocol.KickKindEjectAll || !hasClose(w.conn, protocol.CloseKicked) {
			t.Fatalf("%s: kicked = %+v closes = %+v", w.join.DisplayName, k, w.conn.Closes())
		}
		if x.releases(w) != 1 {
			t.Fatalf("%s: releases = %d", w.join.DisplayName, x.releases(w))
		}
	}
	if got := x.waiting(); len(got) != 0 {
		t.Fatalf("lobby = %v", got)
	}
	x.check() // the timer is stopped with the last waiter
	_ = mp
	x.h.Clock.Advance(time.Hour)
	roomtest.Sync(t, x.hub)
	if len(jtOfType(t, w1.conn, "lobby.rejected")) != 0 {
		t.Fatal("a timeout fired for a waiter that was ejected")
	}
	x.check()
}

// Edge case of the task: a ban recorded while the guest waits is applied at the admission, as a push; the waiter
// is out of the lobby, released, and the presenters' list is updated.
func TestLobbyAdmissionDeniesAWaiterBannedMeanwhile(t *testing.T) {
	x := newLB(t, lbOpts{})
	lbOK(t, x.set(x.host, false))
	mallory := x.client("Mallory")
	acWantJoined(t, x.tryJoin(mallory))
	lbOK(t, x.set(x.host, true))

	w := x.client("Wendy")
	w.uuid, w.join.ClientUUID = mallory.uuid, mallory.uuid // the same browser
	x.h.Clock.Advance(time.Second)
	if o := x.tryJoin(w); o.Res.Type != "lobby.waiting" {
		t.Fatalf("wendy = %s", o) // not banned yet: held
	}
	if o := x.rlSubmit(x.hub, x.host, func(b room.MemberCmd) room.Command {
		return room.BanCmd{MemberCmd: b, Target: mallory.pid, Reason: "x"}
	}); o.Err != nil {
		t.Fatalf("ban: %+v", o.Err)
	}
	mh, mw := rlMark(x.host), rlMark(w)

	if res := lbResult[protocol.LobbyChangedResult](t, x.accept(x.host, w)); res.Changed {
		t.Fatalf("result = %+v, want the admission refused", res)
	}
	lbWant(t, "waiter frames", lbTypes(t, w, mw[0]), "room.denied")
	env := rlSince(t, w, mw[0])[0]
	if d := jtDecode[protocol.RoomDenied](t, env.Payload); d.Reason != protocol.DenyBanned || env.AckOf != "" {
		t.Fatalf("denied = %+v ackOf %q", d, env.AckOf)
	}
	if x.isMember(w) || x.releases(w) != 1 || !slices.Equal(w.committed, []bool{true}) {
		t.Fatalf("member %v releases %d committed %v", x.isMember(w), x.releases(w), w.committed)
	}
	if got := lbList(t, x.host, mh[0]); len(got) != 0 {
		t.Fatalf("list = %v", got)
	}
	x.check()
}
