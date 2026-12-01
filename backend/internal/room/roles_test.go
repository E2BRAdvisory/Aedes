package room_test

import (
	"fmt"
	"math/rand/v2"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

// Tests of the roles (P2-T12): the presenter list of the join, the host, the re-election and
// moderation.role.set. Helpers carry the rs prefix.

// rsEnv is a jtEnv with one room and the names of its clients, for readable assertions.
type rsEnv struct {
	*jtEnv
	hub   room.RoomHub
	names map[string]string // peer id -> display name
}

func newRS(t *testing.T, cfg room.Config) *rsEnv {
	t.Helper()
	e := newJT(t, cfg)
	return &rsEnv{jtEnv: e, hub: e.hub("room-a"), names: map[string]string{}}
}

// add joins a new client one second after the previous one, so that every member has its own age.
func (e *rsEnv) add(name string, ident auth.ConnectIdentity) *jtClient {
	e.t.Helper()
	c := e.client(name)
	c.ident = ident
	e.h.Clock.Advance(time.Second)
	e.mustJoin(e.hub, c)
	e.names[string(c.pid)] = name
	return c
}

var (
	rsAnon      = auth.ConnectIdentity{}
	rsAnonPres  = auth.ConnectIdentity{PresenterRoom: "room-a"} // a presenter service token: presenter-level, not authenticated
	rsMemberSeq int
)

func rsVerified() auth.ConnectIdentity {
	rsMemberSeq++
	return jtVerifiedIdentity(fmt.Sprintf("oidc:i|%d", rsMemberSeq), "V", false)
}

func rsPresenter() auth.ConnectIdentity {
	rsMemberSeq++
	return jtPresenterIdentity(fmt.Sprintf("oidc:i|p%d", rsMemberSeq))
}

func (e *rsEnv) role(c *jtClient) protocol.Role {
	e.t.Helper()
	mi, ok := e.h.Manager.Member(e.hub.ID(), c.pid)
	if !ok {
		return ""
	}
	return mi.Role
}

// roles is the role of every client that is a member.
func (e *rsEnv) roles(cs ...*jtClient) map[string]protocol.Role {
	out := map[string]protocol.Role{}
	for _, c := range cs {
		if r := e.role(c); r != "" {
			out[e.names[string(c.pid)]] = r
		}
	}
	return out
}

// hostName is the name of the host the hub knows ("" for none) and checks the invariants of the roles.
func (e *rsEnv) hostName() string {
	e.t.Helper()
	var id room.PeerID
	var err error
	run(e.t, e.hub, func(a room.HubAccess) { id, err = a.HostID(), a.CheckRoles() })
	if err != nil {
		e.t.Fatalf("roles invariant: %v", err)
	}
	return e.names[string(id)]
}

func (e *rsEnv) set(from, target *jtClient, role protocol.Role) rlOut {
	e.t.Helper()
	return e.rlSubmit(e.hub, from, func(b room.MemberCmd) room.Command {
		return room.RoleSetCmd{MemberCmd: b, Target: target.pid, Role: role}
	})
}

// describe renders the frames c received after the first since.
func (e *rsEnv) describe(c *jtClient, since int) []string {
	e.t.Helper()
	var out []string
	for _, env := range rlSince(e.t, c, since) {
		name := func(id string) string {
			if n, ok := e.names[id]; ok {
				return n
			}
			return "?" + id
		}
		switch {
		case env.AckOf != "":
			out = append(out, "ack")
		case env.Type == "room.peer.left":
			p := jtDecode[protocol.RoomPeerLeft](e.t, env.Payload)
			out = append(out, "left:"+name(p.PeerID)+":"+string(p.Reason))
		case env.Type == "room.peer.updated":
			p := jtDecode[protocol.RoomPeerUpdated](e.t, env.Payload)
			if p.Changes.Role == nil {
				out = append(out, "updated:"+name(p.PeerID)+":other")
				continue
			}
			out = append(out, "updated:"+name(p.PeerID)+":role="+string(*p.Changes.Role))
		case env.Type == "room.updated":
			u := jtDecode[protocol.RoomUpdated](e.t, env.Payload)
			s := "room:"
			if u.HostID != nil {
				s += "host=" + name(*u.HostID)
			}
			if u.By != "" {
				s += " by=" + name(u.By) + "/" + u.ByName
			}
			out = append(out, s)
		default:
			out = append(out, string(env.Type))
		}
	}
	return out
}

func rsEqual(t *testing.T, what string, got []string, want ...string) {
	t.Helper()
	if strings.Join(got, " | ") != strings.Join(want, " | ") {
		t.Fatalf("%s:\n got  %v\n want %v", what, got, want)
	}
}

// ---- the presenter list of the join ----

func TestRolesPresenterList(t *testing.T) {
	tests := []struct {
		name  string
		cfg   room.Config
		first bool // somebody is in the room already (the host)
		ident auth.ConnectIdentity
		asks  string
		want  protocol.Role
	}{
		{"peer JWT with the presenter claim", room.Config{}, true, auth.ConnectIdentity{Principal: auth.Principal{Subject: "jwt:p", Source: auth.SourcePeerJWT, Rooms: []string{"*"}, Presenter: true}}, "Bob", protocol.RolePresenter},
		{"OIDC user that matches auth.presenters", room.Config{}, true, jtPresenterIdentity("oidc:i|1"), "Bob", protocol.RolePresenter},
		{"verified OIDC user without the mark", room.Config{}, true, jtVerifiedIdentity("oidc:i|2", "Vera", false), "Bob", protocol.RoleGuest},
		{"the mark on an anonymous principal is not a verified identity", room.Config{}, true, auth.ConnectIdentity{Principal: auth.Principal{Name: "Eve", Presenter: true, Source: auth.SourceAnonymous}}, "Bob", protocol.RoleGuest},
		{"the mark on a principal without a source", room.Config{}, true, auth.ConnectIdentity{Principal: auth.Principal{Presenter: true}}, "Bob", protocol.RoleGuest},
		{"the mark on a service-token principal", room.Config{}, true, auth.ConnectIdentity{Principal: auth.Principal{Presenter: true, Source: auth.SourceServiceToken}}, "Bob", protocol.RoleGuest},
		{"presenter service token for this room", room.Config{}, true, auth.ConnectIdentity{PresenterRoom: "room-a"}, "Bob", protocol.RolePresenter},
		{"presenter service token for another room", room.Config{}, true, auth.ConnectIdentity{PresenterRoom: "room-b"}, "Bob", protocol.RoleGuest},
		{"host user", room.Config{}, true, jtHostUser(), "Bob", protocol.RolePresenter},
		{"first joiner of a fresh room: the host", room.Config{}, false, auth.ConnectIdentity{}, "Alice", protocol.RoleHost},
		{"first joiner with the rule off", room.Config{NoFirstJoinerPresenter: true}, false, auth.ConnectIdentity{}, "Alice", protocol.RoleGuest},
		{"the rule off does not hold a verified presenter back", room.Config{NoFirstJoinerPresenter: true}, false, jtPresenterIdentity("oidc:i|3"), "Pat", protocol.RoleHost},
		{"the rule off, a host user is the host", room.Config{NoFirstJoinerPresenter: true}, false, jtHostUser(), "Ann", protocol.RoleHost},
		{"second joiner", room.Config{}, true, auth.ConnectIdentity{}, "Bob", protocol.RoleGuest},
		// the display name is never evidence
		{"name host", room.Config{}, true, auth.ConnectIdentity{}, "host", protocol.RoleGuest},
		{"name presenter", room.Config{}, true, auth.ConnectIdentity{}, "Presenter", protocol.RoleGuest},
		{"name of the verified presenter, joined anonymously", room.Config{}, true, auth.ConnectIdentity{}, "Presenter", protocol.RoleGuest},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := newRS(t, tc.cfg)
			if tc.first {
				e.add("First", rsAnon)
			}
			c := e.add(tc.asks, tc.ident)
			if got := e.role(c); got != tc.want {
				t.Fatalf("role = %s, want %s", got, tc.want)
			}
			wantHost := e.names[string(c.pid)]
			if tc.want != protocol.RoleHost {
				wantHost = "First"
				if !tc.first {
					wantHost = ""
				}
			}
			if got := e.hostName(); got != wantHost {
				t.Fatalf("host = %q, want %q", got, wantHost)
			}
		})
	}
}

// The presenter of a breakout ticket, and the first joiner of a breakout sub-room (which is never a fresh room).
func TestRolesBreakoutTicketAndSubRoom(t *testing.T) {
	const bo = "room-a~b1-0123456789ab"
	e := newJT(t, room.Config{IdleTTL: 48 * time.Hour})
	hub := e.hub(bo)
	ticket := func(c *jtClient, presenter bool) {
		tok, cl, err := e.tokens.IssueBreakoutTicket(auth.BreakoutClaims{Room: bo, Main: "room-a", SessionID: "s", UUID: c.uuid, Presenter: presenter})
		if err != nil {
			t.Fatal(err)
		}
		room.BreakoutAllowTicket(hub, cl)
		c.join.BreakoutTicket = tok
	}
	role := func(c *jtClient) protocol.Role {
		mi, _ := e.h.Manager.Member(bo, c.pid)
		return mi.Role
	}
	first := e.client("Nobody")
	ticket(first, false)
	e.mustJoin(hub, first) // an empty sub-room is not a fresh room, so its first joiner is not the first joiner
	if got := role(first); got != protocol.RoleGuest {
		t.Fatalf("first joiner of a sub-room = %s, want guest", got)
	}
	pres := e.client("Pres")
	ticket(pres, true)
	e.mustJoin(hub, pres)
	if got := role(pres); got != protocol.RoleHost { // the sub-room has no host: the first presenter-level member takes it
		t.Fatalf("presenter ticket in a room without host = %s, want host", got)
	}
	pres2 := e.client("Pres2")
	ticket(pres2, true)
	e.mustJoin(hub, pres2)
	plain := e.client("Plain")
	ticket(plain, false)
	e.mustJoin(hub, plain)
	if role(pres2) != protocol.RolePresenter || role(plain) != protocol.RoleGuest {
		t.Fatalf("roles = %s %s, want presenter guest", role(pres2), role(plain))
	}
}

// R4: however many sessions race into a fresh room, exactly one is the first presenter.
func TestFirstPresenterOneUnderConcurrency(t *testing.T) {
	for _, tc := range []struct {
		name   string
		cfg    room.Config
		ident  func(i int) auth.ConnectIdentity
		hosts  int
		guests int // the rest are presenters
	}{
		{"anonymous joiners: the first one is the host and the only presenter-level member", room.Config{}, func(int) auth.ConnectIdentity { return rsAnon }, 1, 99},
		{"rule off: nobody", room.Config{NoFirstJoinerPresenter: true}, func(int) auth.ConnectIdentity { return rsAnon }, 0, 100},
		{"verified presenters: one host, the rest presenters", room.Config{NoFirstJoinerPresenter: true}, func(i int) auth.ConnectIdentity {
			return jtPresenterIdentity(fmt.Sprintf("oidc:i|c%d", i))
		}, 1, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newJT(t, tc.cfg)
			e.limits = room.RoomLimits{MaxParticipants: 200}
			hub := e.hub("room-a")
			const n = 100
			var wg sync.WaitGroup
			roles := make([]protocol.Role, n)
			for i := range n {
				c := e.client(fmt.Sprintf("p%d", i))
				c.ident = tc.ident(i)
				wg.Add(1)
				go func() {
					defer wg.Done()
					o := e.join(hub, c)
					if o.Err != nil || o.Res.Type != "room.joined" {
						t.Errorf("join %d: %+v", i, o)
						return
					}
					roles[i] = jtDecodeJoined(t, o.Res.Frame).Self.Role
				}()
			}
			wg.Wait()
			counts := map[protocol.Role]int{}
			for _, r := range roles {
				counts[r]++
			}
			if counts[protocol.RoleHost] != tc.hosts || counts[protocol.RoleGuest] != tc.guests || counts[protocol.RolePresenter] != n-tc.hosts-tc.guests {
				t.Fatalf("roles = %v, want %d host, %d guests, the rest presenters", counts, tc.hosts, tc.guests)
			}
			var checked error
			var host room.PeerID
			run(t, hub, func(a room.HubAccess) { checked, host = a.CheckRoles(), a.HostID() })
			if checked != nil {
				t.Fatal(checked)
			}
			if (host != "") != (tc.hosts == 1) {
				t.Fatalf("hostID = %q", host)
			}
		})
	}
}

// The first-joiner rule reads the room at the moment of the join: when the room has emptied, the next joiner is the first again.
func TestFirstPresenterAgainAfterTheRoomEmptied(t *testing.T) {
	e := newRS(t, room.Config{})
	a := e.add("Alice", rsAnon)
	if err := e.leave(e.hub, a, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if got := e.hostName(); got != "" {
		t.Fatalf("host of an empty room = %q", got)
	}
	b := e.add("Bob", rsAnon)
	if e.role(b) != protocol.RoleHost || e.hostName() != "Bob" {
		t.Fatalf("role = %s host = %q", e.role(b), e.hostName())
	}
	c := e.add("Carol", rsAnon)
	if e.role(c) != protocol.RoleGuest {
		t.Fatalf("second joiner = %s", e.role(c))
	}
}

// ---- re-election ----

func TestReelectionOrder(t *testing.T) {
	type member struct {
		name  string
		ident func() auth.ConnectIdentity
	}
	anon := func() auth.ConnectIdentity { return rsAnon }
	ver := func() auth.ConnectIdentity { return rsVerified() }
	pres := func() auth.ConnectIdentity { return rsPresenter() }
	anonPres := func() auth.ConnectIdentity { return rsAnonPres }
	tests := []struct {
		name    string
		members []member // the first is the host (anonymous)
		want    string
	}{
		{"the oldest authenticated presenter-level member, over older ones", []member{{"H", anon}, {"G", anon}, {"V", ver}, {"P", pres}}, "P"},
		{"the oldest of two authenticated presenters", []member{{"H", anon}, {"G", anon}, {"P1", pres}, {"P2", pres}}, "P1"},
		{"an authenticated presenter beats an older anonymous presenter", []member{{"H", anon}, {"A", anonPres}, {"P", pres}}, "P"},
		{"no authenticated presenter: the oldest authenticated member", []member{{"H", anon}, {"G", anon}, {"V1", ver}, {"V2", ver}}, "V1"},
		{"an authenticated guest beats an older anonymous presenter", []member{{"H", anon}, {"A", anonPres}, {"V", ver}}, "V"},
		{"nobody authenticated: the oldest member", []member{{"H", anon}, {"G1", anon}, {"G2", anon}}, "G1"},
		{"nobody authenticated: an anonymous presenter is not preferred to an older guest", []member{{"H", anon}, {"G", anon}, {"A", anonPres}}, "G"},
		{"a single remaining member", []member{{"H", anon}, {"Only", anon}}, "Only"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := newRS(t, room.Config{})
			var cs []*jtClient
			for _, m := range tc.members {
				cs = append(cs, e.add(m.name, m.ident()))
			}
			before := e.roles(cs...)
			if e.hostName() != "H" {
				t.Fatalf("host = %q, want H", e.hostName())
			}
			if err := e.leave(e.hub, cs[0], protocol.LeaveLeft); err != nil {
				t.Fatal(err)
			}
			if got := e.hostName(); got != tc.want {
				t.Fatalf("new host = %q, want %q", got, tc.want)
			}
			after := e.roles(cs[1:]...)
			for n, r := range before {
				if n == "H" {
					continue
				}
				if n == tc.want {
					r = protocol.RoleHost
				}
				if after[n] != r {
					t.Fatalf("role of %s = %s, want %s (before %v after %v)", n, after[n], r, before, after)
				}
			}
		})
	}
}

// "Oldest" is the time of the join, not the order of the ids; at the same instant the id breaks the tie.
func TestReelectionOldestByJoinTimeThenId(t *testing.T) {
	e := newRS(t, room.Config{})
	h := e.client("H")
	older, younger := e.client("Older"), e.client("Younger") // ids: older < younger
	for _, c := range []*jtClient{h, younger, older} {       // but younger joins first
		e.h.Clock.Advance(time.Second)
		e.mustJoin(e.hub, c)
		e.names[string(c.pid)] = c.join.DisplayName
	}
	if err := e.leave(e.hub, h, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if got := e.hostName(); got != "Younger" {
		t.Fatalf("host = %q, want the one who joined first", got)
	}

	// the same instant: the smaller id
	e2 := newRS(t, room.Config{})
	h2 := e2.client("H")
	a2, b2 := e2.client("A"), e2.client("B")
	for _, c := range []*jtClient{h2, b2, a2} { // no Advance
		e2.mustJoin(e2.hub, c)
		e2.names[string(c.pid)] = c.join.DisplayName
	}
	if err := e2.leave(e2.hub, h2, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if got := e2.hostName(); got != "A" {
		t.Fatalf("host = %q, want A (smaller id at the same instant)", got)
	}
}

// What the members see: the departure, the new role, the new host, in this order; the elected member too.
func TestReelectionPushes(t *testing.T) {
	e := newRS(t, room.Config{})
	h := e.add("H", rsAnon)
	a := e.add("A", rsAnon)
	b := e.add("B", rsAnon)
	roomtest.Sync(t, e.hub)
	marks := rlMark(h, a, b)
	if err := e.leave(e.hub, h, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	want := []string{"left:H:left", "updated:A:role=host", "room:host=A"}
	rsEqual(t, "A", e.describe(a, marks[1]), want...)
	rsEqual(t, "B", e.describe(b, marks[2]), want...)
	rsEqual(t, "H (gone)", e.describe(h, marks[0]))
	// the room.updated of an election has no actor
	last := rlSince(t, b, marks[2])[2]
	if u := jtDecode[protocol.RoomUpdated](t, last.Payload); u.By != "" || u.ByName != "" {
		t.Fatalf("an election has no actor: %+v", u)
	}
	// a member who joins now is told who the host is
	c := e.client("C")
	if j := e.mustJoin(e.hub, c); j.Room.HostID != string(a.pid) {
		t.Fatalf("hostId of a late joiner = %s", j.Room.HostID)
	}
	// the departure of somebody who is not the host changes nothing about the roles
	marks = rlMark(a, b)
	if err := e.leave(e.hub, b, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	rsEqual(t, "A after B left", e.describe(a, marks[0]), "left:B:left")
	if e.hostName() != "A" {
		t.Fatalf("host = %q", e.hostName())
	}
}

func TestReelectionOffLeavesTheRoomWithoutAHost(t *testing.T) {
	e := newRS(t, room.Config{NoHostReelection: true})
	h := e.add("H", rsAnon)
	a := e.add("A", rsAnon)
	p := e.add("P", rsPresenter())
	marks := rlMark(a, p)
	if err := e.leave(e.hub, h, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	rsEqual(t, "A", e.describe(a, marks[0]), "left:H:left")
	rsEqual(t, "P", e.describe(p, marks[1]), "left:H:left")
	if got := e.hostName(); got != "" {
		t.Fatalf("host = %q, want none", got)
	}
	if got := e.roles(a, p); got["A"] != protocol.RoleGuest || got["P"] != protocol.RolePresenter {
		t.Fatalf("roles = %v", got)
	}
	// host-only actions are unavailable...
	if o := e.set(p, a, protocol.RolePresenter); o.Err == nil || o.Err.Code != protocol.CodeAuthForbidden {
		t.Fatalf("role.set without a host: %+v", o)
	}
	// ...until a presenter-level member joins: it is the host
	n := e.add("N", rsPresenter())
	if e.role(n) != protocol.RoleHost || e.hostName() != "N" {
		t.Fatalf("role = %s host = %q", e.role(n), e.hostName())
	}
}

func TestReelectionWithoutACandidateLeavesNoHost(t *testing.T) {
	t.Run("the host was alone", func(t *testing.T) {
		e := newRS(t, room.Config{})
		h := e.add("H", rsAnon)
		if err := e.leave(e.hub, h, protocol.LeaveLeft); err != nil {
			t.Fatal(err)
		}
		if got := e.hostName(); got != "" {
			t.Fatalf("host = %q", got)
		}
	})
	t.Run("only a waiter of the lobby is left: it is no candidate", func(t *testing.T) {
		e := newRS(t, room.Config{LobbyDefault: true})
		h := e.add("H", rsAnon)
		w := e.client("W")
		if o := e.join(e.hub, w); o.Res.Type != "lobby.waiting" {
			t.Fatalf("waiter: %+v", o)
		}
		marks := rlMark(w)
		if err := e.leave(e.hub, h, protocol.LeaveLeft); err != nil {
			t.Fatal(err)
		}
		if got := e.hostName(); got != "" {
			t.Fatalf("host = %q", got)
		}
		if got := len(rlSince(t, w, marks[0])); got != 0 {
			t.Fatalf("the waiter got %d frames", got)
		}
		if e.h.Manager.IsMember(e.hub.ID(), w.sid) {
			t.Fatal("the waiter became a member")
		}
	})
}

// A host whose connection is lost stays a member and stays the host: nobody replaces it during the grace.
// The election runs when the membership really ends (P2-T14 calls dropMember at the end of the grace;
// here the LeaveCmd stands for it).
func TestReelectionHostInGraceIsNotReplaced(t *testing.T) {
	e := newRS(t, room.Config{})
	h := e.add("H", rsAnon)
	a := e.add("A", rsAnon)
	b := e.add("B", rsAnon)
	run(t, e.hub, func(x room.HubAccess) { x.SetConnection(h.pid, protocol.ConnReconnecting) })
	e.h.Clock.Advance(time.Minute) // longer than any grace: time alone changes nothing
	roomtest.Sync(t, e.hub)
	marks := rlMark(a, b)
	if got := e.hostName(); got != "H" {
		t.Fatalf("host during the grace = %q", got)
	}
	// other membership changes during the grace leave the host alone
	c := e.add("C", rsAnon)
	if err := e.leave(e.hub, b, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if got := e.hostName(); got != "H" || e.role(h) != protocol.RoleHost {
		t.Fatalf("host after other changes = %q role %s", got, e.role(h))
	}
	for _, line := range e.describe(a, marks[0]) {
		if strings.HasPrefix(line, "room:") || strings.Contains(line, "role=") {
			t.Fatalf("a role was pushed during the grace: %v", e.describe(a, marks[0]))
		}
	}
	// the grace ends: the host is removed, the election runs
	marks = rlMark(a, c)
	if err := e.leave(e.hub, h, protocol.LeaveTimeout); err != nil {
		t.Fatal(err)
	}
	if got := e.hostName(); got != "A" {
		t.Fatalf("host after the grace = %q, want A", got)
	}
	rsEqual(t, "C", e.describe(c, marks[1]), "left:H:timeout", "updated:A:role=host", "room:host=A")
}

// The elected host survives a rebuild of the hub: the seed is refreshed by the election, and a
// second election on the successor works.
func TestReelectionSurvivesARebuild(t *testing.T) {
	e := newRS(t, room.Config{})
	h := e.add("H", rsAnon)
	a := e.add("A", rsAnon)
	b := e.add("B", rsAnon)
	if err := e.leave(e.hub, h, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	old := e.hub
	nA, nB := len(a.conn.Frames()), len(b.conn.Frames())
	for range 5 {
		panicOnce(t, old)
	}
	waitDone(t, old)
	e.hub = mustGet(t, e.h, "room-a")
	roomtest.Sync(t, e.hub)
	if e.h.Metrics.Rebuilds.Load() != 1 {
		t.Fatalf("rebuilds = %d", e.h.Metrics.Rebuilds.Load())
	}
	ja := jtDecode[protocol.RoomJoined](t, rlSince(t, a, nA)[0].Payload)
	jb := jtDecode[protocol.RoomJoined](t, rlSince(t, b, nB)[0].Payload)
	if ja.Room.HostID != string(a.pid) || ja.Self.Role != protocol.RoleHost || jb.Room.HostID != string(a.pid) || jb.Self.Role != protocol.RoleGuest {
		t.Fatalf("after the rebuild: a=%s/%s b=%s/%s", ja.Self.Role, ja.Room.HostID, jb.Self.Role, jb.Room.HostID)
	}
	if got := e.hostName(); got != "A" {
		t.Fatalf("host = %q", got)
	}
	// a second election, on the successor
	if err := e.leave(e.hub, a, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if got := e.hostName(); got != "B" || e.role(b) != protocol.RoleHost {
		t.Fatalf("host = %q role %s", got, e.role(b))
	}
}

// A member who is elected and was no presenter learns what presenters see: the lobby.
func TestReelectionPromotedGuestGetsTheLobby(t *testing.T) {
	e := newRS(t, room.Config{LobbyDefault: true})
	h := e.add("H", rsAnon)
	v := e.add("V", rsVerified()) // authenticated: not held by the lobby
	w := e.client("W")
	if o := e.join(e.hub, w); o.Res.Type != "lobby.waiting" {
		t.Fatalf("waiter: %+v", o)
	}
	e.names[string(w.pid)] = "W"
	roomtest.Sync(t, e.hub)
	marks := rlMark(v)
	if err := e.leave(e.hub, h, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	rsEqual(t, "V", e.describe(v, marks[0]), "left:H:left", "updated:V:role=host", "room:host=V", "lobby.list")
	list := jtOfType(t, v.conn, "lobby.list")
	if got := jtDecode[protocol.LobbyList](t, list[len(list)-1].Payload); len(got.Entries) != 1 || got.Entries[0].PeerID != string(w.pid) {
		t.Fatalf("lobby.list = %+v", got)
	}
}

// A member that cannot keep up is closed (4008) and does not stop the election for the others.
func TestReelectionSlowMemberDoesNotStopIt(t *testing.T) {
	e := newRS(t, room.Config{})
	h := e.add("H", rsAnon)
	a := e.add("A", rsAnon)
	b := e.add("B", rsAnon)
	a.conn.SetSendOK(false)
	marks := rlMark(b)
	if err := e.leave(e.hub, h, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	rsEqual(t, "B", e.describe(b, marks[0]), "left:H:left", "updated:A:role=host", "room:host=A")
	if !hasClose(a.conn, protocol.CloseSlowConsumer) {
		t.Fatalf("closes = %+v", a.conn.Closes())
	}
	if got := e.hostName(); got != "A" {
		t.Fatalf("host = %q", got)
	}
}

// ---- moderation.role.set ----

func rsRoom(t *testing.T) (*rsEnv, *jtClient, *jtClient, *jtClient) {
	t.Helper()
	e := newRS(t, room.Config{})
	h := e.add("Alice", rsAnon)      // host
	p := e.add("Pat", rsPresenter()) // presenter
	g := e.add("Gus", rsAnon)        // guest
	roomtest.Sync(t, e.hub)
	return e, h, p, g
}

func TestRoleSetRefusals(t *testing.T) {
	type ask struct {
		from, target func(h, p, g *jtClient) *jtClient
		role         protocol.Role
		raw          room.PeerID // a target id that is not a client of the room
	}
	hh := func(h, _, _ *jtClient) *jtClient { return h }
	pp := func(_, p, _ *jtClient) *jtClient { return p }
	gg := func(_, _, g *jtClient) *jtClient { return g }
	tests := []struct {
		name string
		ask  ask
		code protocol.ErrorCode
	}{
		{"a presenter is not the host", ask{from: pp, target: gg, role: protocol.RolePresenter}, protocol.CodeAuthForbidden},
		{"a presenter cannot take the host role", ask{from: pp, target: pp, role: protocol.RoleHost}, protocol.CodeAuthForbidden},
		{"a guest is not the host", ask{from: gg, target: pp, role: protocol.RoleGuest}, protocol.CodeAuthForbidden},
		{"the host cannot demote itself to presenter", ask{from: hh, target: hh, role: protocol.RolePresenter}, protocol.CodeAuthForbidden},
		{"the host cannot demote itself to guest", ask{from: hh, target: hh, role: protocol.RoleGuest}, protocol.CodeAuthForbidden},
		{"an unknown target", ask{from: hh, raw: "01890000-0000-7000-8000-00000000dead", role: protocol.RolePresenter}, protocol.CodePeerNotFound},
		{"no target", ask{from: hh, raw: "", role: protocol.RolePresenter}, protocol.CodePeerNotFound},
		{"a role that does not exist", ask{from: hh, target: gg, role: "emperor"}, protocol.CodeProtocolInvalidPayload},
		{"no role", ask{from: hh, target: gg, role: ""}, protocol.CodeProtocolInvalidPayload},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e, h, p, g := rsRoom(t)
			cs := []*jtClient{h, p, g}
			before := e.roles(cs...)
			marks := rlMark(cs...)
			from := tc.ask.from(h, p, g)
			target := tc.ask.raw
			if tc.ask.target != nil {
				target = tc.ask.target(h, p, g).pid
			}
			o := e.rlSubmit(e.hub, from, func(b room.MemberCmd) room.Command {
				return room.RoleSetCmd{MemberCmd: b, Target: target, Role: tc.ask.role}
			})
			if o.Err == nil || o.Err.Code != tc.code {
				t.Fatalf("answer = %+v, want %s", o.Err, tc.code)
			}
			if o.Res.Type != "" {
				t.Fatalf("the hub queued a response for a refusal: %+v", o.Res)
			}
			rlQuiet(t, cs, marks)
			if after := e.roles(cs...); fmt.Sprint(after) != fmt.Sprint(before) {
				t.Fatalf("roles changed: %v -> %v", before, after)
			}
			if e.hostName() != "Alice" {
				t.Fatalf("host = %q", e.hostName())
			}
		})
	}
}

func TestRoleSetTargetOutsideTheRoomOrNotAMember(t *testing.T) {
	e := newRS(t, room.Config{LobbyDefault: true})
	h := e.add("Alice", rsAnon)
	w := e.client("Wendy")
	if o := e.join(e.hub, w); o.Res.Type != "lobby.waiting" {
		t.Fatalf("waiter: %+v", o)
	}
	xe := e.client("Xenia") // a member of another room
	e.mustJoin(e.jtEnv.hub("room-b"), xe)
	for name, target := range map[string]room.PeerID{"a waiter of the lobby": w.pid, "a member of another room": xe.pid} {
		o := e.rlSubmit(e.hub, h, func(b room.MemberCmd) room.Command {
			return room.RoleSetCmd{MemberCmd: b, Target: target, Role: protocol.RolePresenter}
		})
		if o.Err == nil || o.Err.Code != protocol.CodePeerNotFound {
			t.Fatalf("%s: %+v", name, o.Err)
		}
	}
	// the sender must be a member
	ghost := e.client("Ghost")
	o := e.rlSubmit(e.hub, ghost, func(b room.MemberCmd) room.Command {
		return room.RoleSetCmd{MemberCmd: b, Target: h.pid, Role: protocol.RolePresenter}
	})
	if o.Err == nil || o.Err.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("ghost: %+v", o.Err)
	}
}

func TestRoleSetGrantsAndTakesBackThePresenterRole(t *testing.T) {
	e, h, p, g := rsRoom(t)
	// guest -> presenter
	marks := rlMark(h, p, g)
	o := e.set(h, g, protocol.RolePresenter)
	if o.Err != nil || o.Res.Type != "ack" {
		t.Fatalf("answer = %+v", o)
	}
	rsEqual(t, "host", e.describe(h, marks[0]), "updated:Gus:role=presenter", "ack") // the push, then the ack
	rsEqual(t, "pat", e.describe(p, marks[1]), "updated:Gus:role=presenter")
	rsEqual(t, "gus", e.describe(g, marks[2]), "updated:Gus:role=presenter")
	if got := e.roles(h, p, g); got["Gus"] != protocol.RolePresenter || got["Pat"] != protocol.RolePresenter || got["Alice"] != protocol.RoleHost {
		t.Fatalf("roles = %v", got)
	}
	// the request was stored for the retries before the ack reached the wire
	if n := len(h.remembered); n != 2 || h.framesAtRemember[n-1] != marks[0]+1 { // the join, then this request
		t.Fatalf("Remember: %d calls, frames at the calls %v (mark %d)", n, h.framesAtRemember, marks[0])
	}
	// the new presenter can act as one: it is presenter-level in the member table
	if e.hostName() != "Alice" {
		t.Fatalf("host = %q", e.hostName())
	}
	// presenter -> guest
	marks = rlMark(h, p, g)
	if o := e.set(h, p, protocol.RoleGuest); o.Err != nil {
		t.Fatalf("answer = %+v", o)
	}
	rsEqual(t, "gus", e.describe(g, marks[2]), "updated:Pat:role=guest")
	if got := e.roles(h, p, g); got["Pat"] != protocol.RoleGuest {
		t.Fatalf("roles = %v", got)
	}
	// a role the member has already: a success, nothing pushed
	marks = rlMark(h, p, g)
	for _, c := range []struct {
		target *jtClient
		role   protocol.Role
	}{{g, protocol.RolePresenter}, {p, protocol.RoleGuest}, {h, protocol.RoleHost}} {
		if o := e.set(h, c.target, c.role); o.Err != nil || o.Res.Type != "ack" {
			t.Fatalf("no-op %s: %+v", c.role, o)
		}
	}
	rsEqual(t, "host after the no-ops", e.describe(h, marks[0]), "ack", "ack", "ack")
	rlQuiet(t, []*jtClient{p, g}, []int{marks[1], marks[2]})
}

func TestRoleSetHandsTheHostingOver(t *testing.T) {
	e, h, p, g := rsRoom(t)
	marks := rlMark(h, p, g)
	o := e.set(h, p, protocol.RoleHost)
	if o.Err != nil || o.Res.Type != "ack" {
		t.Fatalf("answer = %+v", o)
	}
	want := []string{"updated:Alice:role=presenter", "updated:Pat:role=host", "room:host=Pat by=Alice/Alice"}
	rsEqual(t, "sender", e.describe(h, marks[0]), append(append([]string{}, want...), "ack")...)
	rsEqual(t, "new host", e.describe(p, marks[1]), want...)
	rsEqual(t, "guest", e.describe(g, marks[2]), want...)
	if got := e.roles(h, p, g); got["Alice"] != protocol.RolePresenter || got["Pat"] != protocol.RoleHost || got["Gus"] != protocol.RoleGuest {
		t.Fatalf("roles = %v", got)
	}
	if e.hostName() != "Pat" {
		t.Fatalf("host = %q", e.hostName())
	}
	// the old host is a presenter now: its authority is the member table, not what it was
	if o := e.set(h, g, protocol.RolePresenter); o.Err == nil || o.Err.Code != protocol.CodeAuthForbidden {
		t.Fatalf("old host after the hand-over: %+v", o)
	}
	if o := e.set(p, g, protocol.RolePresenter); o.Err != nil {
		t.Fatalf("new host: %+v", o)
	}
	// and it can hand it back, to a guest who is promoted on the way
	if o := e.set(p, g, protocol.RoleHost); o.Err != nil || e.hostName() != "Gus" {
		t.Fatalf("hand over to Gus: %+v host=%q", o, e.hostName())
	}
	// a late joiner sees the host
	if j := e.mustJoin(e.hub, e.client("Late")); j.Room.HostID != string(g.pid) {
		t.Fatalf("hostId = %s", j.Room.HostID)
	}
	// the host who received the hosting leaves: the election is the normal one (Pat is the only authenticated member)
	if err := e.leave(e.hub, g, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if got := e.hostName(); got != "Pat" {
		t.Fatalf("host after the new host left = %q", got)
	}
}

func TestRoleSetSurvivesARebuild(t *testing.T) {
	e, h, p, g := rsRoom(t)
	if o := e.set(h, p, protocol.RoleHost); o.Err != nil {
		t.Fatalf("answer = %+v", o)
	}
	if o := e.set(p, g, protocol.RolePresenter); o.Err != nil {
		t.Fatalf("answer = %+v", o)
	}
	old := e.hub
	marks := rlMark(h, p, g)
	for range 5 {
		panicOnce(t, old)
	}
	waitDone(t, old)
	e.hub = mustGet(t, e.h, "room-a")
	roomtest.Sync(t, e.hub)
	for i, c := range []*jtClient{h, p, g} {
		j := jtDecode[protocol.RoomJoined](t, rlSince(t, c, marks[i])[0].Payload)
		want := map[string]protocol.Role{"Alice": protocol.RolePresenter, "Pat": protocol.RoleHost, "Gus": protocol.RolePresenter}[e.names[string(c.pid)]]
		if j.Room.HostID != string(p.pid) || j.Self.Role != want {
			t.Fatalf("%s after the rebuild: host %s role %s, want %s", e.names[string(c.pid)], j.Room.HostID, j.Self.Role, want)
		}
	}
	if e.hostName() != "Pat" {
		t.Fatalf("host = %q", e.hostName())
	}
}

// A guest who becomes a presenter is shown the lobby, as every presenter is.
func TestRoleSetPromotedGuestGetsTheLobby(t *testing.T) {
	e := newRS(t, room.Config{LobbyDefault: true})
	h := e.add("Alice", rsAnon)
	v := e.add("Vera", rsVerified())
	w := e.client("Wendy")
	if o := e.join(e.hub, w); o.Res.Type != "lobby.waiting" {
		t.Fatalf("waiter: %+v", o)
	}
	roomtest.Sync(t, e.hub)
	marks := rlMark(v)
	if o := e.set(h, v, protocol.RolePresenter); o.Err != nil {
		t.Fatalf("answer = %+v", o)
	}
	got := e.describe(v, marks[0])
	if len(got) != 2 || got[0] != "updated:Vera:role=presenter" || got[1] != "lobby.list" {
		t.Fatalf("frames = %v", got)
	}
	// a demotion shows nothing
	marks = rlMark(v)
	if o := e.set(h, v, protocol.RoleGuest); o.Err != nil {
		t.Fatalf("answer = %+v", o)
	}
	rsEqual(t, "after the demotion", e.describe(v, marks[0]), "updated:Vera:role=guest")
}

// A slow member is closed and the others still get the change.
func TestRoleSetSlowMemberDoesNotStopTheRoom(t *testing.T) {
	e, h, p, g := rsRoom(t)
	p.conn.SetSendOK(false)
	marks := rlMark(g)
	if o := e.set(h, g, protocol.RolePresenter); o.Err != nil {
		t.Fatalf("answer = %+v", o)
	}
	rsEqual(t, "gus", e.describe(g, marks[0]), "updated:Gus:role=presenter")
	if !hasClose(p.conn, protocol.CloseSlowConsumer) {
		t.Fatalf("closes = %+v", p.conn.Closes())
	}
}

// ---- the invariants over random sequences ----

// Whatever the sequence of joins, departures and role changes, the room has at most one host, hostID names
// it, a departing host is replaced by a member while there is one, and the seed agrees.
func TestRolesInvariantsOverRandomSequences(t *testing.T) {
	for seed := uint64(1); seed <= 6; seed++ {
		t.Run(fmt.Sprintf("seed%d", seed), func(t *testing.T) {
			rng := rand.New(rand.NewPCG(seed, seed*7919))
			cfg := room.Config{}
			if seed%3 == 0 {
				cfg.NoHostReelection = true
			}
			e := newRS(t, cfg)
			var in []*jtClient
			for step := range 120 {
				switch op := rng.IntN(10); {
				case op < 3 && len(in) < 6: // join
					var id auth.ConnectIdentity
					switch rng.IntN(4) {
					case 0:
						id = rsVerified()
					case 1:
						id = rsPresenter()
					}
					in = append(in, e.add(fmt.Sprintf("m%d", step), id))
				case op < 5 && len(in) > 0: // leave
					i := rng.IntN(len(in))
					if err := e.leave(e.hub, in[i], protocol.LeaveLeft); err != nil {
						t.Fatalf("step %d: leave: %v", step, err)
					}
					in = append(in[:i], in[i+1:]...)
				case len(in) > 0: // role.set by a random member for a random member
					from, to := in[rng.IntN(len(in))], in[rng.IntN(len(in))]
					role := []protocol.Role{protocol.RoleGuest, protocol.RolePresenter, protocol.RoleHost}[rng.IntN(3)]
					wasHost := e.role(from) == protocol.RoleHost
					o := e.set(from, to, role)
					if !wasHost && (o.Err == nil || o.Err.Code != protocol.CodeAuthForbidden) {
						t.Fatalf("step %d: a non-host changed a role: %+v", step, o)
					}
				}
				if got := e.hostName(); len(in) > 0 && got == "" && !cfg.NoHostReelection {
					t.Fatalf("step %d: %d members and no host with the re-election on", step, len(in))
				}
			}
		})
	}
}

// A join that is parked after step 5 (a password check) resumes at step 11 and must satisfy the first-joiner
// rule at both moments: the room was new for the access policy (else the host-protection check never ran for
// it) AND is still empty now (else it is no longer the first).
func TestFirstPresenterParkedJoinNeedsTheRoomNewAtBothMoments(t *testing.T) {
	anon := auth.Principal{Source: auth.SourceAnonymous}
	tests := []struct {
		name         string
		occupied     bool // somebody is in the room when the parked join resumes
		freshAtStep5 bool
		cfg          room.Config
		want         protocol.Role
		host         bool
	}{
		{"new at step 5 and still empty: the first joiner", false, true, room.Config{}, protocol.RoleHost, true},
		{"new at step 5, filled meanwhile: not the first", true, true, room.Config{}, protocol.RoleGuest, false},
		{"not new at step 5, emptied meanwhile: never the host (host_protected was not checked)", false, false, room.Config{}, protocol.RoleGuest, false},
		{"not new at step 5, still occupied", true, false, room.Config{}, protocol.RoleGuest, false},
		{"the rule off", false, true, room.Config{NoFirstJoinerPresenter: true}, protocol.RoleGuest, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := newRS(t, tc.cfg)
			if tc.occupied {
				e.add("Alice", rsAnon)
			} else {
				// the room had a member and emptied: the hub is empty and not "saved"
				a := e.add("Alice", rsAnon)
				if err := e.leave(e.hub, a, protocol.LeaveLeft); err != nil {
					t.Fatal(err)
				}
			}
			var role protocol.Role
			var host bool
			run(t, e.hub, func(x room.HubAccess) { role, host = x.ParkedRole(tc.freshAtStep5, anon) })
			if role != tc.want || host != tc.host {
				t.Fatalf("role = %s host = %v, want %s %v", role, host, tc.want, tc.host)
			}
		})
	}
}

// A host who leaves while the room is closing is not replaced: the members are about to be closed (4010) and
// the election would only add frames behind session.shutdown.
func TestReelectionIsSkippedWhileTheRoomIsClosing(t *testing.T) {
	e := newRS(t, room.Config{})
	h := e.add("H", rsAnon)
	a := e.add("A", rsAnon)
	if err := e.hub.Submit(bg(), room.ShutdownCmd{}); err != nil {
		t.Fatal(err)
	}
	roomtest.Sync(t, e.hub)
	marks := rlMark(a)
	if err := e.leave(e.hub, h, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	rsEqual(t, "A", e.describe(a, marks[0]), "left:H:left")
	if got := e.hostName(); got != "" {
		t.Fatalf("host = %q, want none while closing", got)
	}
}
