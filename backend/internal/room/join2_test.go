package room_test

import (
	"encoding/base64"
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

func TestJoinRoles(t *testing.T) {
	presenterID := auth.ConnectIdentity{Principal: auth.Principal{Subject: "jwt:p", Source: auth.SourcePeerJWT, Rooms: []string{"*"}, Presenter: true}}
	tests := []struct {
		name     string
		cfg      room.Config
		existing bool // a first member (a guest when the first-joiner rule is off, else the host) is in the room
		ident    auth.ConnectIdentity
		asks     string
		want     protocol.Role
	}{
		{"first joiner of a fresh room is the host", room.Config{}, false, auth.ConnectIdentity{}, "Alice", protocol.RoleHost},
		{"first-joiner rule off: a guest", room.Config{NoFirstJoinerPresenter: true}, false, auth.ConnectIdentity{}, "Alice", protocol.RoleGuest},
		{"second joiner is a guest", room.Config{}, true, auth.ConnectIdentity{}, "Bob", protocol.RoleGuest},
		{"a name that looks like a role grants nothing", room.Config{}, true, auth.ConnectIdentity{}, "host", protocol.RoleGuest},
		{"verified presenter claim, room has a host", room.Config{}, true, presenterID, "Bob", protocol.RolePresenter},
		{"verified presenter, no host yet: becomes the host", room.Config{NoFirstJoinerPresenter: true}, true, presenterID, "Bob", protocol.RoleHost},
		{"presenter service token for this room", room.Config{}, true, auth.ConnectIdentity{PresenterRoom: "room-a"}, "Bob", protocol.RolePresenter},
		{"presenter service token for another room", room.Config{}, true, auth.ConnectIdentity{PresenterRoom: "room-b"}, "Bob", protocol.RoleGuest},
		{"host user", room.Config{}, true, jtHostUser(), "Bob", protocol.RolePresenter},
		{"authenticated without presenter claim", room.Config{}, true, jtVerifiedIdentity("oidc:i|1", "Vera", false), "Bob", protocol.RoleGuest},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := newJT(t, tc.cfg)
			hub := e.hub("room-a")
			if tc.existing {
				e.mustJoin(hub, e.client("First"))
			}
			c := e.client(tc.asks)
			c.ident = tc.ident
			j := e.mustJoin(hub, c)
			if j.Self.Role != tc.want {
				t.Fatalf("role = %s, want %s", j.Self.Role, tc.want)
			}
			wantHost := tc.want == protocol.RoleHost
			if (j.Room.HostID == string(c.pid)) != wantHost {
				t.Fatalf("hostId = %q (self %s), role %s", j.Room.HostID, c.pid, j.Self.Role)
			}
			claims, err := e.tokens.VerifyAPIToken(j.APIToken.APIToken)
			if err != nil || claims.Role != tc.want {
				t.Fatalf("apiToken role = %s (%v), want %s", claims.Role, err, tc.want)
			}
		})
	}
}

// R4: however many sessions race into a fresh room, exactly one is the first joiner.
func TestJoinFirstJoinerIsUniqueUnderConcurrency(t *testing.T) {
	e := newJT(t, room.Config{})
	e.limits.MaxParticipants = 64 // the room is not full: the participant limit is enforced since P2-T11
	hub := e.hub("room-a")
	const n = 40
	var wg sync.WaitGroup
	roles := make([]protocol.Role, n)
	for i := range n {
		c := e.client(fmt.Sprintf("p%d", i))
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
	hosts, presenters := 0, 0
	for _, r := range roles {
		switch r {
		case protocol.RoleHost:
			hosts++
		case protocol.RolePresenter:
			presenters++
		}
	}
	if hosts != 1 || presenters != 0 {
		t.Fatalf("hosts=%d presenters=%d, want exactly one host and no other presenter", hosts, presenters)
	}
}

func TestJoinSameSessionConcurrentlyJoinsOnce(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	c := e.client("Alice")
	var wg sync.WaitGroup
	var mu sync.Mutex
	joined, already := 0, 0
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			o := e.join(hub, c)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case o.Err == nil && o.Res.Type == "room.joined":
				joined++
			case o.Err != nil && o.Err.Code == protocol.CodeRoomAlreadyJoined:
				already++
			default:
				t.Errorf("outcome = %+v", o)
			}
		}()
	}
	wg.Wait()
	if joined != 1 || already != 19 || e.h.Manager.MemberCount("room-a") != 1 {
		t.Fatalf("joined=%d already=%d members=%d", joined, already, e.h.Manager.MemberCount("room-a"))
	}
	e.mustJoin(hub, e.client("Other")) // events are ordered: this one is the barrier
	if n := jtCountEvents(e.h.Events.Wait(t, 3), "peer.joined"); n != 2 {
		t.Fatalf("peer.joined events = %d, want 2", n)
	}
}

func TestJoinBreakoutTicket(t *testing.T) {
	const bo = "room-a~b1-0123456789ab"
	tests := []struct {
		name    string
		claims  func(c *jtClient) auth.BreakoutClaims
		hub     room.RoomID
		ident   auth.ConnectIdentity
		advance time.Duration
		garbage bool
		noToken bool
		ok      bool
		role    protocol.Role
	}{
		{"valid ticket", func(c *jtClient) auth.BreakoutClaims {
			return auth.BreakoutClaims{Room: bo, Main: "room-a", SessionID: "s", UUID: c.uuid}
		}, bo, auth.ConnectIdentity{}, 0, false, false, true, protocol.RoleGuest},
		{"presenter ticket", func(c *jtClient) auth.BreakoutClaims {
			return auth.BreakoutClaims{Room: bo, Main: "room-a", SessionID: "s", UUID: c.uuid, Presenter: true}
		}, bo, auth.ConnectIdentity{}, 0, false, false, true, protocol.RoleHost},
		{"bound to another client uuid", func(*jtClient) auth.BreakoutClaims {
			return auth.BreakoutClaims{Room: bo, Main: "room-a", SessionID: "s", UUID: "someone-else"}
		}, bo, auth.ConnectIdentity{}, 0, false, false, false, ""},
		{"ticket of another breakout room", func(c *jtClient) auth.BreakoutClaims {
			return auth.BreakoutClaims{Room: "room-a~b2-0123456789ab", Main: "room-a", SessionID: "s", UUID: c.uuid}
		}, bo, auth.ConnectIdentity{}, 0, false, false, false, ""},
		{"identity the ticket is tied to differs", func(c *jtClient) auth.BreakoutClaims {
			return auth.BreakoutClaims{Room: bo, Main: "room-a", SessionID: "s", UUID: c.uuid, Identity: "oidc:i|1"}
		}, bo, jtVerifiedIdentity("oidc:i|2", "Other", false), 0, false, false, false, ""},
		{"identity the ticket is tied to matches", func(c *jtClient) auth.BreakoutClaims {
			return auth.BreakoutClaims{Room: bo, Main: "room-a", SessionID: "s", UUID: c.uuid, Identity: "oidc:i|1"}
		}, bo, jtVerifiedIdentity("oidc:i|1", "Same", false), 0, false, false, true, protocol.RoleGuest},
		{"expired ticket of a breakout room", func(c *jtClient) auth.BreakoutClaims {
			return auth.BreakoutClaims{Room: bo, Main: "room-a", SessionID: "s", UUID: c.uuid}
		}, bo, auth.ConnectIdentity{}, auth.BreakoutTicketTTL + time.Minute, false, false, false, ""},
		{"return ticket to the main room inside the grace", func(c *jtClient) auth.BreakoutClaims {
			return auth.BreakoutClaims{Room: "room-a", Main: "room-a", SessionID: "s", UUID: c.uuid}
		}, "room-a", auth.ConnectIdentity{}, auth.BreakoutTicketTTL + 5*time.Minute, false, false, true, protocol.RoleHost},
		{"return ticket after the grace", func(c *jtClient) auth.BreakoutClaims {
			return auth.BreakoutClaims{Room: "room-a", Main: "room-a", SessionID: "s", UUID: c.uuid}
		}, "room-a", auth.ConnectIdentity{}, auth.BreakoutTicketTTL + 11*time.Minute, false, false, false, ""},
		{"not a ticket at all", nil, bo, auth.ConnectIdentity{}, 0, true, false, false, ""},
		{"no token service: nothing can be verified", func(c *jtClient) auth.BreakoutClaims {
			return auth.BreakoutClaims{Room: bo, Main: "room-a", SessionID: "s", UUID: c.uuid}
		}, bo, auth.ConnectIdentity{}, 0, false, true, false, ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := newJT(t, room.Config{IdleTTL: 48 * time.Hour}, func(_ *jtEnv, d *room.Deps) {
				if tc.noToken {
					d.Tokens = nil
				}
			})
			hub := e.hub(tc.hub)
			c := e.client("Carol")
			c.ident = tc.ident
			switch {
			case tc.garbage:
				c.join.BreakoutTicket = "aaaa.bbbb.cccc"
			case tc.claims != nil:
				tok, cl, err := e.tokens.IssueBreakoutTicket(tc.claims(c))
				if err != nil {
					t.Fatal(err)
				}
				room.BreakoutAllowTicket(hub, cl)
				c.join.BreakoutTicket = tok
			}
			e.h.Clock.Advance(tc.advance)
			o := e.join(hub, c)
			if !tc.ok {
				if o.Err != nil || o.Res.Type != "room.denied" || o.Res.Denied == nil ||
					o.Res.Denied.Reason != protocol.DenyUnauthorized || o.Res.Denied.Detail != "breakout_ticket" {
					t.Fatalf("outcome = %+v denied=%+v, want unauthorized/breakout_ticket", o, o.Res.Denied)
				}
				if e.h.Manager.IsMember(tc.hub, c.sid) {
					t.Fatal("a refused ticket made a member")
				}
				return
			}
			if o.Err != nil || o.Res.Type != "room.joined" {
				t.Fatalf("outcome = %+v denied=%+v", o, o.Res.Denied)
			}
			j := jtDecodeJoined(t, o.Res.Frame)
			if j.Self.Role != tc.role {
				t.Fatalf("role = %s, want %s", j.Self.Role, tc.role)
			}
			if tc.hub == bo && (j.RoomID != bo || j.MainRoomID != "room-a") {
				t.Fatalf("ids = %s %s", j.RoomID, j.MainRoomID)
			}
		})
	}
}

// A valid ticket stands in for what the room asks of a guest: the static password, the lobby, and
// the "new room" test of a host-protected policy (a breakout room is made by its parent, never new).
func TestJoinBreakoutTicketBypassesPasswordLobbyAndHostProtection(t *testing.T) {
	const bo = "room-a~b1-0123456789ab"
	e := newJT(t, room.Config{LobbyDefault: true}, func(e *jtEnv, _ *room.Deps) {
		e.policy = func(id room.RoomID) auth.RoomPolicy {
			return auth.RoomPolicy{Room: string(id), Modes: auth.NewModeSet(auth.ModePassword), RuleIndex: 0, PasswordHash: "x", HostProtected: true}
		}
	})
	hub := e.hub(bo)
	e.mustJoin(hub, func() *jtClient {
		c := e.client("First")
		tok, cl, err := e.tokens.IssueBreakoutTicket(auth.BreakoutClaims{Room: bo, Main: "room-a", SessionID: "s", UUID: c.uuid})
		if err != nil {
			t.Fatal(err)
		}
		room.BreakoutAllowTicket(hub, cl)
		c.join.BreakoutTicket = tok
		return c
	}())
	// the second one has a ticket too: not held in the lobby although the room has one and it is a guest
	c := e.client("Second")
	tok, cl, err := e.tokens.IssueBreakoutTicket(auth.BreakoutClaims{Room: bo, Main: "room-a", SessionID: "s", UUID: c.uuid})
	if err != nil {
		t.Fatal(err)
	}
	room.BreakoutAllowTicket(hub, cl)
	c.join.BreakoutTicket = tok
	if j := e.mustJoin(hub, c); j.Self.Role != protocol.RoleGuest {
		t.Fatalf("role = %s", j.Self.Role)
	}
	// without the ticket a sub-room is closed to everybody, whatever the policy of the main room says (R1 of the review)
	d := e.client("Third")
	o := e.join(hub, d)
	if o.Res.Type != "room.denied" || o.Res.Denied.Reason != protocol.DenyUnauthorized || o.Res.Denied.Detail != "breakout_ticket" {
		t.Fatalf("outcome = %+v", o)
	}
}

func TestLeave(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a, b, c := e.client("Alice"), e.client("Bob"), e.client("Cy")
	e.mustJoin(hub, a)
	e.mustJoin(hub, b)
	e.mustJoin(hub, c)
	nB := len(b.conn.Frames())

	if err := e.leave(hub, b, protocol.LeaveLeft); err != nil {
		t.Fatalf("leave: %+v", err)
	}
	for _, o := range []*jtClient{a, c} {
		lefts := jtOfType(t, o.conn, "room.peer.left")
		if len(lefts) != 1 {
			t.Fatalf("%s frames = %v", o.join.DisplayName, jtTypes(t, o.conn))
		}
		pl := jtDecode[protocol.RoomPeerLeft](t, lefts[0].Payload)
		if pl.PeerID != string(b.pid) || pl.Reason != protocol.LeaveLeft {
			t.Fatalf("left = %+v", pl)
		}
		if err := pl.Validate(protocol.NewValidator()); err != nil {
			t.Fatal(err)
		}
	}
	if len(b.conn.Frames()) != nB {
		t.Fatalf("the leaver got frames: %v", jtTypes(t, b.conn))
	}
	if e.h.Manager.IsMember("room-a", b.sid) || e.h.Manager.MemberCount("room-a") != 2 {
		t.Fatal("the leaver is still in the snapshot")
	}
	evs := e.h.Events.Wait(t, 5) // created + 3 joined + 1 left
	var left []room.PeerLeft
	for _, ev := range evs {
		if l, ok := ev.(room.PeerLeft); ok {
			left = append(left, l)
		}
	}
	if len(left) != 1 || left[0].Peer != b.pid || left[0].Session != b.sid || left[0].Reason != protocol.LeaveLeft {
		t.Fatalf("PeerLeft events = %+v", left)
	}
	// a second leave: nothing to leave
	if err := e.leave(hub, b, protocol.LeaveLeft); err == nil || err.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("second leave = %+v", err)
	}
}

func TestLeaveReasons(t *testing.T) {
	tests := []struct {
		name string
		in   protocol.LeaveReason
		want protocol.LeaveReason
	}{
		{"left", protocol.LeaveLeft, protocol.LeaveLeft},
		{"moved is passed through (destination never revealed)", protocol.LeaveMoved, protocol.LeaveMoved},
		{"empty means left", "", protocol.LeaveLeft},
		{"an unknown reason is sent as left", "because", protocol.LeaveLeft},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := newJT(t, room.Config{})
			hub := e.hub("room-a")
			a, b := e.client("Alice"), e.client("Bob")
			e.mustJoin(hub, a)
			e.mustJoin(hub, b)
			if err := e.leave(hub, b, tc.in); err != nil {
				t.Fatal(err)
			}
			lefts := jtOfType(t, a.conn, "room.peer.left")
			if got := jtDecode[protocol.RoomPeerLeft](t, lefts[0].Payload).Reason; got != tc.want {
				t.Fatalf("reason = %s, want %s", got, tc.want)
			}
		})
	}
}

func TestLeaveUnknownSession(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	if err := e.leave(hub, e.client("Nobody"), protocol.LeaveLeft); err == nil || err.Code != protocol.CodeRoomNotJoined {
		t.Fatalf("err = %+v", err)
	}
}

func TestLeaveOfTheHostLeavesTheRoomWithoutHostUntilAPresenterJoins(t *testing.T) {
	e := newJT(t, room.Config{NoHostReelection: true}) // with the re-election on (P2-T12) Bob would take over
	hub := e.hub("room-a")
	a, b := e.client("Alice"), e.client("Bob")
	e.mustJoin(hub, a)
	e.mustJoin(hub, b)
	if err := e.leave(hub, a, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	// (re-election is off: the room simply has no host)
	d := e.client("Dora")
	d.ident = jtPresenterIdentity("oidc:i|9")
	jd := e.mustJoin(hub, d)
	if jd.Self.Role != protocol.RoleHost || jd.Room.HostID != string(d.pid) {
		t.Fatalf("self=%+v host=%q", jd.Self, jd.Room.HostID)
	}
	// Bob learns it: the peer is announced as the host and room.updated carries hostId
	var seen bool
	for _, env := range jtOfType(t, b.conn, "room.updated") {
		u := jtDecode[protocol.RoomUpdated](t, env.Payload)
		if u.HostID != nil && *u.HostID == string(d.pid) {
			seen = true
		}
	}
	if !seen {
		t.Fatalf("bob frames = %v, want room.updated{hostId}", jtTypes(t, b.conn))
	}
}

func TestJoinLobbyHoldsGuests(t *testing.T) {
	e := newJT(t, room.Config{LobbyDefault: true})
	hub := e.hub("room-a")
	host := e.client("Host")
	jh := e.mustJoin(hub, host)
	if !jh.Room.LobbyEnabled || jh.Self.Role != protocol.RoleHost {
		t.Fatalf("host snapshot = %+v", jh)
	}

	b, c := e.client("Bob"), e.client("Cy")
	e.h.Clock.Advance(time.Second)
	ob := e.join(hub, b)
	if ob.Err != nil || ob.Res.Type != "lobby.waiting" || ob.Res.Peer != b.pid {
		t.Fatalf("bob = %+v", ob)
	}
	env := jtEnvelope(t, ob.Res.Frame)
	w := jtDecode[protocol.LobbyWaiting](t, env.Payload)
	if env.AckOf == "" || w.Position != 1 || w.Since != roomtest.Epoch.Add(time.Second).UnixMilli() {
		t.Fatalf("bob waiting = %+v ackOf=%q", w, env.AckOf)
	}
	if err := w.Validate(protocol.NewValidator()); err != nil {
		t.Fatal(err)
	}
	if len(b.committed) != 1 || !b.committed[0] || b.framesAtCommit[0] != 0 {
		t.Fatalf("Committed = %v at %v", b.committed, b.framesAtCommit)
	}
	if len(b.remembered) != 1 || b.framesAtRemember[0] != 0 || string(b.remembered[0]) != string(ob.Res.Frame) {
		t.Fatalf("lobby.waiting: Remember calls = %d at %v", len(b.remembered), b.framesAtRemember)
	}
	if e.h.Manager.IsMember("room-a", b.sid) {
		t.Fatal("a waiter is a member")
	}
	oc := e.join(hub, c)
	if w2 := jtDecode[protocol.LobbyWaiting](t, jtEnvelope(t, oc.Res.Frame).Payload); w2.Position != 2 {
		t.Fatalf("cy position = %d", w2.Position)
	}

	// The host (presenter) was told of every change of the lobby; entries carry no uuid or identity.
	lists := jtOfType(t, host.conn, "lobby.list")
	if len(lists) != 2 {
		t.Fatalf("host frames = %v", jtTypes(t, host.conn))
	}
	ll := jtDecode[protocol.LobbyList](t, lists[1].Payload)
	if len(ll.Entries) != 2 || ll.Entries[0].PeerID != string(b.pid) || ll.Entries[0].DisplayName != "Bob" || ll.Entries[1].PeerID != string(c.pid) || ll.Entries[0].Authenticated {
		t.Fatalf("lobby.list = %+v", ll)
	}
	if strings.Contains(string(lists[1].Payload), b.uuid) || strings.Contains(string(lists[1].Payload), "clientUuid") {
		t.Fatalf("lobby.list leaks the uuid: %s", lists[1].Payload)
	}
	// Nobody else got it, and a waiting join is idempotent.
	if len(jtOfType(t, b.conn, "lobby.list")) != 0 {
		t.Fatal("a waiter got lobby.list")
	}
	if o := e.join(hub, b); o.Err == nil || o.Err.Code != protocol.CodeRoomAlreadyJoined {
		t.Fatalf("second join of a waiter = %+v", o)
	}

	// An authenticated guest is not held; a presenter joining later sees the lobby, a guest does not.
	v := e.client("Vera")
	v.ident = jtVerifiedIdentity("oidc:i|1", "Vera", false)
	jv := e.mustJoin(hub, v)
	if len(jv.Lobby) != 0 || jv.Self.Role != protocol.RoleGuest {
		t.Fatalf("authenticated guest = %+v", jv)
	}
	p := e.client("Pat")
	p.ident = jtPresenterIdentity("oidc:i|2")
	jp := e.mustJoin(hub, p)
	if len(jp.Lobby) != 2 || jp.Lobby[0].PeerID != string(b.pid) || jp.Self.Role != protocol.RolePresenter {
		t.Fatalf("presenter snapshot lobby = %+v", jp.Lobby)
	}
	// a waiter leaving refreshes the list
	if err := e.leave(hub, b, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	lists = jtOfType(t, host.conn, "lobby.list")
	last := jtDecode[protocol.LobbyList](t, lists[len(lists)-1].Payload)
	if len(last.Entries) != 1 || last.Entries[0].PeerID != string(c.pid) {
		t.Fatalf("lobby.list after the leave = %+v", last)
	}
	if len(jtOfType(t, host.conn, "room.peer.left")) != 0 {
		t.Fatal("a waiter leaving is no peer.left: it never was a member")
	}
}

func TestJoinSlowJoinerIsClosedAndTheRoomKeepsServing(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	e.mustJoin(hub, e.client("Alice"))
	slow := e.client("Slow")
	slow.conn.SetSendOK(false) // its outbound queue is full
	o := e.join(hub, slow)
	if o.Err != nil || o.Res.Type != "room.joined" {
		t.Fatalf("outcome = %+v", o)
	}
	if !hasClose(slow.conn, protocol.CloseSlowConsumer) || e.h.Metrics.SendsDropped.Load() == 0 {
		t.Fatalf("closes = %+v dropped = %d", slow.conn.Closes(), e.h.Metrics.SendsDropped.Load())
	}
	e.mustJoin(hub, e.client("Bob")) // the room is not slowed down
}

func TestJoinRebuiltHubReannouncesTheRoom(t *testing.T) {
	e := newJT(t, room.Config{LobbyDefault: true})
	old := e.hub("room-a")
	a, w := e.client("Alice"), e.client("Wendy")
	b := e.client("Bob")
	b.ident = jtVerifiedIdentity("oidc:i|1", "Bob", false) // authenticated: not held
	e.mustJoin(old, a)
	e.mustJoin(old, b)
	if o := e.join(old, w); o.Res.Type != "lobby.waiting" {
		t.Fatalf("wendy = %+v", o)
	}
	nA, nB, nW := len(a.conn.Frames()), len(b.conn.Frames()), len(w.conn.Frames())
	for range 5 {
		panicOnce(t, old)
	}
	waitDone(t, old)
	cur := mustGet(t, e.h, "room-a")
	roomtest.Sync(t, cur)
	if e.h.Metrics.Rebuilds.Load() != 1 {
		t.Fatalf("rebuilds = %d", e.h.Metrics.Rebuilds.Load())
	}
	got := func(c *jtClient, before int) protocol.Envelope {
		t.Helper()
		fr := jtFrames(t, c.conn)
		if len(fr) != before+1 || fr[before].Type != "room.joined" || fr[before].AckOf != "" {
			t.Fatalf("%s frames after the rebuild = %v", c.join.DisplayName, jtTypes(t, c.conn))
		}
		return fr[before]
	}
	ja := jtDecode[protocol.RoomJoined](t, got(a, nA).Payload)
	jb := jtDecode[protocol.RoomJoined](t, got(b, nB).Payload)
	if ja.Self.PeerID != string(a.pid) || len(ja.Peers) != 1 || ja.Peers[0].PeerID != string(b.pid) || ja.Room.HostID != string(a.pid) || ja.Self.Role != protocol.RoleHost {
		t.Fatalf("alice after the rebuild = %+v", ja)
	}
	if len(ja.Lobby) != 1 || ja.Lobby[0].PeerID != string(w.pid) || !ja.Room.LobbyEnabled {
		t.Fatalf("lobby after the rebuild = %+v enabled=%v", ja.Lobby, ja.Room.LobbyEnabled)
	}
	if jb.Self.Role != protocol.RoleGuest || jb.Room.CreatedAt != ja.Room.CreatedAt || ja.Room.CreatedAt != roomtest.Epoch.UnixMilli() {
		t.Fatalf("bob after the rebuild = %+v", jb)
	}
	fr := jtFrames(t, w.conn)
	if len(fr) != nW+1 || fr[nW].Type != "lobby.waiting" || fr[nW].AckOf != "" {
		t.Fatalf("wendy frames = %v", jtTypes(t, w.conn))
	}
	// the restored hub keeps working with its policy and its state
	if o := e.join(cur, e.client("alice")); o.Err == nil || o.Err.Code != protocol.CodeRoomNameTaken {
		t.Fatalf("name uniqueness after the rebuild: %+v", o)
	}
}

func TestJoinShutdownClosesLobbyWaiters(t *testing.T) {
	e := newJT(t, room.Config{LobbyDefault: true})
	hub := e.hub("room-a")
	e.mustJoin(hub, e.client("Host"))
	w := e.client("Wendy")
	if o := e.join(hub, w); o.Res.Type != "lobby.waiting" {
		t.Fatal("wendy not waiting")
	}
	if err := hub.Submit(bg(), room.ShutdownCmd{}); err != nil {
		t.Fatal(err)
	}
	roomtest.Sync(t, hub)          // the shutdown was processed: the flush timer is armed
	e.h.Clock.Advance(time.Second) // the flush interval
	waitDone(t, hub)
	if !hasClose(w.conn, protocol.CloseServerShutdown) {
		t.Fatalf("the waiter's connection was not closed: %+v", w.conn.Closes())
	}
	if len(jtOfType(t, w.conn, "session.shutdown")) != 1 {
		t.Fatalf("wendy frames = %v", jtTypes(t, w.conn))
	}
}

func TestJoinCommandRendersWithoutSecrets(t *testing.T) {
	e := newJT(t, room.Config{})
	c := e.client("Alice")
	c.join.Password = "hunter2-secret"
	c.join.BreakoutTicket = "aaaa.bbbb.cccc"
	cmd, _ := c.cmd("id")
	for _, s := range []string{fmt.Sprint(cmd), fmt.Sprintf("%+v", cmd), fmt.Sprintf("%#v", cmd), fmt.Sprintf("%v", &cmd)} {
		for _, secret := range []string{"hunter2-secret", "aaaa.bbbb.cccc", c.uuid} {
			if strings.Contains(s, secret) {
				t.Fatalf("%q renders %q", s, secret)
			}
		}
	}
}

func TestJoinWithoutAConnectionIsAnInternalError(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	c := e.client("Alice")
	cmd, ch := c.cmd("id")
	cmd.Session.Conn = nil
	if err := hub.Submit(bg(), cmd); err != nil {
		t.Fatal(err)
	}
	rep, err := room.Await(bg(), hub, ch)
	if err != nil || rep.Err == nil || rep.Err.Code != protocol.CodeInternal {
		t.Fatalf("reply = %+v %v", rep, err)
	}
}

// R2: for every membership exactly one room.peer.joined and one room.peer.left reach the others,
// in that order, and exactly one PeerJoined and one PeerLeft event is emitted, whatever the sequence
// of joins, leaves, repeated joins and repeated leaves.
func TestJoinR2OnePeerJoinedAndOnePeerLeftPerMembership(t *testing.T) {
	for seed := uint64(1); seed <= 12; seed++ {
		t.Run(fmt.Sprintf("seed%d", seed), func(t *testing.T) {
			rng := rand.New(rand.NewPCG(seed, 99))
			e := newJT(t, room.Config{})
			hub := e.hub("room-a")
			obs := e.client("Observer")
			e.mustJoin(hub, obs)
			var cs []*jtClient
			for i := range 5 {
				cs = append(cs, e.client(fmt.Sprintf("Peer%d", i)))
			}
			in := map[*jtClient]bool{}
			joins, leaves := 0, 0
			for range 80 {
				c := cs[rng.IntN(len(cs))]
				if in[c] && rng.IntN(2) == 0 {
					if err := e.leave(hub, c, protocol.LeaveLeft); err != nil {
						t.Fatalf("leave: %+v", err)
					}
					in[c] = false
					leaves++
					continue
				}
				o := e.join(hub, c)
				switch {
				case in[c]:
					if o.Err == nil || o.Err.Code != protocol.CodeRoomAlreadyJoined {
						t.Fatalf("repeated join = %+v", o)
					}
				case o.Err != nil || o.Res.Type != "room.joined":
					t.Fatalf("join = %+v", o)
				default:
					in[c] = true
					joins++
				}
			}
			// the observer saw, per peer, an alternating joined/left sequence
			seq := map[string][]string{}
			for _, env := range jtFrames(t, obs.conn) {
				switch env.Type {
				case "room.peer.joined":
					id := jtDecode[protocol.RoomPeerJoined](t, env.Payload).Peer.PeerID
					seq[id] = append(seq[id], "j")
				case "room.peer.left":
					id := jtDecode[protocol.RoomPeerLeft](t, env.Payload).PeerID
					seq[id] = append(seq[id], "l")
				}
			}
			gotJ, gotL := 0, 0
			for id, s := range seq {
				for i, tok := range s {
					if (i%2 == 0) != (tok == "j") {
						t.Fatalf("peer %s: sequence %v does not alternate", id, s)
					}
					if tok == "j" {
						gotJ++
					} else {
						gotL++
					}
				}
			}
			if gotJ != joins || gotL != leaves {
				t.Fatalf("observer saw %d joins and %d leaves, want %d and %d", gotJ, gotL, joins, leaves)
			}
			evs := e.h.Events.Wait(t, 2+joins+leaves) // room.created, observer joined, the rest
			nj, nl := 0, 0
			for _, ev := range evs {
				switch ev.(type) {
				case room.PeerJoined:
					nj++
				case room.PeerLeft:
					nl++
				}
			}
			if nj != joins+1 || nl != leaves {
				t.Fatalf("events: %d joined, %d left, want %d and %d", nj, nl, joins+1, leaves)
			}
			want := 1
			for _, v := range in {
				if v {
					want++
				}
			}
			if got := e.h.Manager.MemberCount("room-a"); got != want {
				t.Fatalf("members = %d, want %d", got, want)
			}
		})
	}
}

// A room full of large avatars must still be joinable: the snapshot stays under the outbound cap
// by leaving the avatars of the others out, and a frame over the cap is never sent.
func TestSnapshotStaysUnderTheOutboundCap(t *testing.T) {
	e := newJT(t, room.Config{LobbyDefault: false})
	e.limits.MaxParticipants = 64
	hub := e.hub("room-a")
	png := append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 33*1024)...) // the magic number is part of what a valid avatar is
	big := "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)
	if !protocol.IsSafeImageSrc(big) || len(big) < 44*1024 {
		t.Fatalf("test avatar: valid=%v len=%d", protocol.IsSafeImageSrc(big), len(big))
	}
	for i := range 25 {
		c := e.client(fmt.Sprintf("p%d", i))
		c.join.Avatar = big
		e.mustJoin(hub, c)
	}
	last := e.client("last")
	last.join.Avatar = big
	o := e.join(hub, last)
	if o.Err != nil || o.Res.Type != "room.joined" {
		t.Fatalf("outcome = %+v", o)
	}
	if len(o.Res.Frame) > protocol.OutboundEnvelopeMaxBytes {
		t.Fatalf("frame is %d bytes", len(o.Res.Frame))
	}
	j := jtDecodeJoined(t, o.Res.Frame)
	if len(j.Peers) != 25 || j.Peers[0].Avatar != "" || j.Self.Avatar != big {
		t.Fatalf("peers=%d first avatar len=%d self avatar kept=%v", len(j.Peers), len(j.Peers[0].Avatar), j.Self.Avatar == big)
	}
}

func TestJoinIntoAClosingRoomIsRefused(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	e.mustJoin(hub, e.client("Alice"))
	if err := hub.Submit(bg(), room.ShutdownCmd{}); err != nil {
		t.Fatal(err)
	}
	roomtest.Sync(t, hub)
	late := e.client("Late")
	o := e.join(hub, late)
	if o.Err == nil || o.Err.Code != protocol.CodeServerShuttingDown {
		t.Fatalf("outcome = %+v", o)
	}
	if e.h.Manager.IsMember("room-a", late.sid) || len(late.conn.Frames()) != 0 {
		t.Fatal("a join into a closing room left a trace")
	}
}

// The host survives a rebuild even when his own join was the last change of the room: the rebuild
// seed is refreshed after the host is set.
func TestJoinRebuiltHubKeepsTheHost(t *testing.T) {
	e := newJT(t, room.Config{})
	old := e.hub("room-a")
	a := e.client("Alice")
	e.mustJoin(old, a)
	n := len(a.conn.Frames())
	for range 5 {
		panicOnce(t, old)
	}
	waitDone(t, old)
	cur := mustGet(t, e.h, "room-a")
	roomtest.Sync(t, cur)
	fr := jtFrames(t, a.conn)
	if len(fr) != n+1 || fr[n].Type != "room.joined" {
		t.Fatalf("frames = %v", jtTypes(t, a.conn))
	}
	if j := jtDecode[protocol.RoomJoined](t, fr[n].Payload); j.Room.HostID != string(a.pid) || j.Self.Role != protocol.RoleHost {
		t.Fatalf("after the rebuild: hostId=%q role=%s", j.Room.HostID, j.Self.Role)
	}
	// and he is still the host: a presenter who joins now is not made host
	p := e.client("Pat")
	p.ident = jtPresenterIdentity("oidc:i|9")
	if j := e.mustJoin(cur, p); j.Self.Role != protocol.RolePresenter || j.Room.HostID != string(a.pid) {
		t.Fatalf("presenter after the rebuild: %+v host=%q", j.Self, j.Room.HostID)
	}
}
