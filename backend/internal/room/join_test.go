package room_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

func TestJoinFirstJoinerGetsFullSnapshot(t *testing.T) {
	e := newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.AIPolicy = func() protocol.AIPolicy {
			return protocol.AIPolicy{Enabled: true, BroadcastAllowed: true, BroadcastProviders: []protocol.AIPolicyProvider{{ID: "ollama", Name: "Ollama", DefaultModel: "m"}}}
		}
	})
	hub := e.hub("room-a")
	a := e.client("Alice")
	notify := false
	a.join.Notify = &notify
	const joinID = "01892222-0000-7000-8000-000000000001"
	o := e.joinID(hub, a, joinID)
	if o.Err != nil || o.Res.Type != "room.joined" {
		t.Fatalf("outcome = %+v", o)
	}

	// The hub queued the response itself, on the joiner's connection, before it answered.
	fr := a.conn.Frames()
	if len(fr) != 1 || string(fr[0].Bytes) != string(o.Res.Frame) {
		t.Fatalf("frames on the joiner's connection = %d, want exactly the response", len(fr))
	}
	env := jtEnvelope(t, o.Res.Frame)
	if env.AckOf != joinID || env.RoomID != "room-a" || env.SenderID != "" {
		t.Fatalf("envelope = %+v", env)
	}
	if len(a.committed) != 1 || a.committed[0] || a.framesAtCommit[0] != 0 {
		t.Fatalf("Committed calls = %v frames at the time = %v, want one call before the response frame", a.committed, a.framesAtCommit)
	}

	// The response is handed to Remember before it is queued, and is the same frame.
	if len(a.remembered) != 1 || a.framesAtRemember[0] != 0 || string(a.remembered[0]) != string(o.Res.Frame) {
		t.Fatalf("Remember calls = %d at frames %v, want one call, before the response frame, with the response", len(a.remembered), a.framesAtRemember)
	}

	j := jtDecodeJoined(t, o.Res.Frame)
	if j.RoomID != "room-a" || j.MainRoomID != "room-a" || j.Resumed {
		t.Fatalf("ids = %+v", j)
	}
	if j.Self.PeerID != string(a.pid) || j.Self.DisplayName != "Alice" || j.Self.Role != protocol.RoleHost || !j.Self.Media.Audio || j.Self.Authenticated || j.Self.NameVerified {
		t.Fatalf("self = %+v", j.Self)
	}
	if j.Self.Client == nil || j.Self.Client.Browser != "Chrome 131" {
		t.Fatalf("self.client = %+v", j.Self.Client)
	}
	if len(j.Peers) != 0 || j.Room.HostID != string(a.pid) || j.Room.MaxParticipants != 8 || j.Room.LobbyEnabled || j.Room.Locked || j.Room.JoinLocked {
		t.Fatalf("peers=%v room=%+v", j.Peers, j.Room)
	}
	if j.Room.CreatedAt != roomtest.Epoch.UnixMilli() || j.Self.JoinedAt != roomtest.Epoch.UnixMilli() {
		t.Fatalf("times = %d %d", j.Room.CreatedAt, j.Self.JoinedAt)
	}
	if len(j.ICE.Servers) != 1 || !strings.HasSuffix(j.ICE.Servers[0].Username, ":"+string(a.pid)) || j.ICE.Servers[0].Credential != jtCredential(j.ICE.Servers[0].Username) ||
		j.ICE.TransportPolicy != protocol.ICEPolicyAll || j.ICE.ExpiresAt != roomtest.Epoch.Add(time.Hour).UnixMilli() {
		t.Fatalf("ice = %+v", j.ICE)
	}
	if !j.AIPolicy.Enabled || len(j.AIPolicy.BroadcastProviders) != 1 || j.AIPolicy.BroadcastProviders[0].Models == nil {
		t.Fatalf("aiPolicy = %+v", j.AIPolicy)
	}

	// The apiToken is bound to this peer, session, room and role.
	claims, err := e.tokens.VerifyAPIToken(j.APIToken.APIToken)
	if err != nil {
		t.Fatalf("apiToken: %v", err)
	}
	if claims.PeerID != string(a.pid) || claims.SessionID != string(a.sid) || claims.Room != "room-a" || claims.Role != protocol.RoleHost || j.APIToken.ExpiresAt != claims.ExpiresAt.UnixMilli() {
		t.Fatalf("apiToken claims = %+v", claims)
	}

	// Membership: snapshot, manager views, events.
	if !e.h.Manager.IsMember("room-a", a.sid) || e.h.Manager.MemberCount("room-a") != 1 {
		t.Fatal("the session is not a member in the published snapshot")
	}
	mi, ok := e.h.Manager.Member("room-a", a.pid)
	if !ok || mi.Name != "Alice" || mi.ClientUUID != a.uuid || mi.Role != protocol.RoleHost || mi.Client.OS != "macOS 15.1" ||
		mi.Notify == nil || *mi.Notify || !mi.IP.IsLoopback() || !mi.JoinedAt.Equal(roomtest.Epoch) {
		t.Fatalf("member = %+v ok=%v", mi, ok)
	}
	*mi.Notify = true // a copy: the snapshot is not touched
	if mi2, _ := e.h.Manager.Member("room-a", a.pid); *mi2.Notify {
		t.Fatal("MemberInfo.Notify aliases the snapshot")
	}
	evs := e.h.Events.Wait(t, 2)
	pj, ok := evs[1].(room.PeerJoined)
	if !ok || pj.Peer != a.pid || pj.Session != a.sid || pj.Room() != "room-a" {
		t.Fatalf("events = %v", e.h.Events.Names())
	}
}

func TestSnapshotNeverHasNullCollections(t *testing.T) {
	e := newJT(t, room.Config{}, func(_ *jtEnv, d *room.Deps) {
		d.AIPolicy = func() protocol.AIPolicy {
			// a provider without models: it must reach the wire as []
			return protocol.AIPolicy{BroadcastProviders: []protocol.AIPolicyProvider{{ID: "p", Name: "P", DefaultModel: "m"}}}
		}
	})
	hub := e.hub("room-a")
	a := e.client("Alice")
	o := e.join(hub, a)
	var raw map[string]any
	if err := json.Unmarshal(jtEnvelope(t, o.Res.Frame).Payload, &raw); err != nil {
		t.Fatal(err)
	}
	nonNull := func(path string, v any) {
		t.Helper()
		if v == nil {
			t.Errorf("%s is null", path)
		}
	}
	nonNull("peers", raw["peers"])
	nonNull("polls", raw["polls"])
	nonNull("ice.servers", raw["ice"].(map[string]any)["servers"])
	ann := raw["annotations"].(map[string]any)
	for _, k := range []string{"disabled", "shapes", "texts"} {
		nonNull("annotations."+k, ann[k])
	}
	ai := raw["aiPolicy"].(map[string]any)
	provs, _ := ai["broadcastProviders"].([]any)
	if len(provs) != 1 {
		t.Fatalf("broadcastProviders = %v", ai["broadcastProviders"])
	}
	nonNull("broadcastProviders[0].models", provs[0].(map[string]any)["models"])
	if _, has := raw["lobby"]; has {
		t.Error("lobby is sent although nobody waits")
	}

	// Without any provider and without a policy source the list is still an array.
	e2 := newJT(t, room.Config{})
	o2 := e2.join(e2.hub("room-b"), e2.client("Bob"))
	if !strings.Contains(string(jtEnvelope(t, o2.Res.Frame).Payload), `"broadcastProviders":[]`) {
		t.Fatalf("payload = %s", jtEnvelope(t, o2.Res.Frame).Payload)
	}
}

func TestJoinSecondPeerSeesFirstAndFirstIsNotified(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a, b := e.client("Alice"), e.client("Bob")
	e.mustJoin(hub, a)
	e.h.Clock.Advance(time.Second)
	jb := e.mustJoin(hub, b)

	if len(jb.Peers) != 1 || jb.Peers[0].PeerID != string(a.pid) || jb.Peers[0].Role != protocol.RoleHost || jb.Peers[0].DisplayName != "Alice" {
		t.Fatalf("peers of the joiner = %+v", jb.Peers)
	}
	if jb.Self.Role != protocol.RoleGuest || jb.Room.HostID != string(a.pid) {
		t.Fatalf("self=%+v host=%s", jb.Self, jb.Room.HostID)
	}
	// Alice (and only Alice) got room.peer.joined for Bob. The push was queued before the hub answered.
	pushes := jtOfType(t, a.conn, "room.peer.joined")
	if len(pushes) != 1 {
		t.Fatalf("alice frames = %v", jtTypes(t, a.conn))
	}
	pj := jtDecode[protocol.RoomPeerJoined](t, pushes[0].Payload)
	if pj.Peer.PeerID != string(b.pid) || pj.Peer.DisplayName != "Bob" || pj.Peer.Role != protocol.RoleGuest || pj.Peer.JoinedAt != roomtest.Epoch.Add(time.Second).UnixMilli() {
		t.Fatalf("pushed peer = %+v", pj.Peer)
	}
	if pushes[0].AckOf != "" {
		t.Fatalf("a push carries ackOf %q", pushes[0].AckOf)
	}
	if got := jtTypes(t, b.conn); len(got) != 1 || got[0] != "room.joined" {
		t.Fatalf("bob frames = %v, want only his room.joined", got)
	}
	if e.h.Manager.MemberCount("room-a") != 2 {
		t.Fatalf("count = %d", e.h.Manager.MemberCount("room-a"))
	}
}

func TestSnapshotPeersAreOrderedByJoinedAt(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	for _, n := range []string{"Zed", "Amy", "Mia"} {
		e.mustJoin(hub, e.client(n))
		e.h.Clock.Advance(time.Second)
	}
	// two peers that joined in the same millisecond are ordered by id
	e.mustJoin(hub, e.client("Dan"))
	e.mustJoin(hub, e.client("Eve"))
	last := e.mustJoin(hub, e.client("Fay"))
	var got []string
	for _, p := range last.Peers {
		got = append(got, p.DisplayName)
	}
	if strings.Join(got, ",") != "Zed,Amy,Mia,Dan,Eve" {
		t.Fatalf("peers = %v", got)
	}
}

func TestSnapshotHidesPrivateFields(t *testing.T) {
	for _, tc := range []struct {
		name       string
		cfg        room.Config
		wantClient bool
	}{
		{"client info exposed by default", room.Config{}, true},
		{"room.expose_client_info=false", room.Config{HideClientInfo: true}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newJT(t, tc.cfg)
			hub := e.hub("room-a")
			a, b := e.client("Alice"), e.client("Bob")
			a.join.Password = "hunter2-secret" // never relayed, never echoed
			e.mustJoin(hub, a)
			jb := e.mustJoin(hub, b)

			all := []protocol.Envelope{}
			all = append(all, jtFrames(t, a.conn)...)
			all = append(all, jtFrames(t, b.conn)...)
			for _, env := range all {
				s := string(env.Payload)
				for _, secret := range []string{a.uuid, b.uuid, "hunter2-secret", "clientUuid", "127.0.0.1", `"ip"`} {
					if strings.Contains(s, secret) {
						t.Fatalf("%s carries %q: %s", env.Type, secret, s)
					}
				}
				if env.Type == "room.joined" || env.Type == "room.peer.joined" {
					if has := strings.Contains(s, `"client":`); has != tc.wantClient {
						t.Fatalf("%s: client present = %v, want %v: %s", env.Type, has, tc.wantClient, s)
					}
				}
			}
			if (jb.Peers[0].Client != nil) != tc.wantClient || (jb.Self.Client != nil) != tc.wantClient {
				t.Fatalf("peers[0].client=%+v self.client=%+v", jb.Peers[0].Client, jb.Self.Client)
			}
		})
	}
}

func TestJoinAlreadyJoined(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a, b := e.client("Alice"), e.client("Bob")
	e.mustJoin(hub, a)
	e.mustJoin(hub, b)
	nA, nB := len(a.conn.Frames()), len(b.conn.Frames())

	o := e.join(hub, a) // the same session again
	if o.Err == nil || o.Err.Code != protocol.CodeRoomAlreadyJoined {
		t.Fatalf("outcome = %+v", o)
	}
	if len(a.conn.Frames()) != nA || len(b.conn.Frames()) != nB {
		t.Fatal("a refused join sent frames")
	}
	if e.h.Manager.MemberCount("room-a") != 2 {
		t.Fatal("a refused join changed the membership")
	}
	// events are ordered: a third member's PeerJoined is the barrier, nothing of the refused join precedes it
	e.mustJoin(hub, e.client("Cy"))
	if n := jtCountEvents(e.h.Events.Wait(t, 4), "peer.joined"); n != 3 {
		t.Fatalf("peer.joined events = %d, want 3", n)
	}
}

func TestNameTaken(t *testing.T) {
	// "taken" is the name of the member in the room; the joiner asks for "ask".
	tests := []struct {
		name       string
		taken, ask string
		allowDup   bool
		wantTaken  bool
	}{
		{"same", "Alice", "Alice", false, true},
		{"case-insensitive", "Alice", "aLiCe", false, true},
		{"NFC versus NFD", "Zo\xc3\xab", "ZOE\xcc\x88", false, true},
		{"unicode case folding", "Stra\xc3\x9fe", "STRA\xe1\xba\x9eE", false, true},
		{"different", "Alice", "Alicia", false, false},
		{"surrounding space is not part of the name", "Alice", "  alice ", false, true},
		{"duplicates allowed by room.unique_names=false", "Alice", "alice", true, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := newJT(t, room.Config{AllowDuplicateNames: tc.allowDup})
			hub := e.hub("room-a")
			e.mustJoin(hub, e.client(tc.taken))
			b := e.client(tc.ask)
			o := e.join(hub, b)
			if tc.wantTaken {
				if o.Err == nil || o.Err.Code != protocol.CodeRoomNameTaken || o.Err.Field != "/payload/displayName" {
					t.Fatalf("outcome = %+v, want room.name_taken", o)
				}
				if e.h.Manager.IsMember("room-a", b.sid) || len(b.conn.Frames()) != 0 || len(b.committed) != 0 {
					t.Fatal("a refused join left a trace")
				}
				return
			}
			if o.Err != nil || o.Res.Type != "room.joined" {
				t.Fatalf("outcome = %+v, want room.joined", o)
			}
		})
	}
}

func TestNameTakenIsFreedWhenTheHolderLeaves(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	a := e.client("Alice")
	e.mustJoin(hub, a)
	if o := e.join(hub, e.client("alice")); o.Err == nil || o.Err.Code != protocol.CodeRoomNameTaken {
		t.Fatalf("outcome = %+v", o)
	}
	if err := e.leave(hub, a, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	e.mustJoin(hub, e.client("alice"))
}

func TestNameTakenVersusLobby(t *testing.T) {
	e := newJT(t, room.Config{LobbyDefault: true})
	hub := e.hub("room-a")
	e.mustJoin(hub, e.client("Host")) // first joiner: presenter, not held
	bob := e.client("Bob")
	o := e.join(hub, bob)
	if o.Err != nil || o.Res.Type != "lobby.waiting" {
		t.Fatalf("outcome = %+v, want lobby.waiting", o)
	}
	// Neither a second guest nor anybody else may take the name of a waiter.
	if o := e.join(hub, e.client("BOB")); o.Err == nil || o.Err.Code != protocol.CodeRoomNameTaken {
		t.Fatalf("outcome = %+v, want room.name_taken against the lobby", o)
	}
	if o := e.join(hub, e.client("host")); o.Err == nil || o.Err.Code != protocol.CodeRoomNameTaken {
		t.Fatalf("outcome = %+v, want room.name_taken against the member", o)
	}
}

func TestJoinVerifiedNameWins(t *testing.T) {
	long := strings.Repeat("v", 90)
	tests := []struct {
		name         string
		ident        auth.ConnectIdentity
		asks         string
		want         string
		verified     bool
		authenticate bool
	}{
		{"locked name replaces the requested one", jtVerifiedIdentity("oidc:i|1", "Vera Verified", true), "Mallory", "Vera Verified", true, true},
		{"unlocked name does not", jtVerifiedIdentity("oidc:i|2", "Vera Verified", false), "Mallory", "Mallory", false, true},
		{"host user name is always the name", auth.ConnectIdentity{Principal: auth.Principal{Subject: "host:ann", Name: "Ann Host", Source: auth.SourceHostUser, Rooms: []string{"*"}}}, "Mallory", "Ann Host", true, true},
		{"controls are stripped and length is cut", jtVerifiedIdentity("oidc:i|3", "Ve\xe2\x80\xaera\n"+long, true), "x", "Vera" + strings.Repeat("v", 60), true, true},
		{"an unusable locked name falls back to the requested one", jtVerifiedIdentity("oidc:i|4", "\xe2\x80\x8b\xe2\x80\x8b", true), "Mallory", "Mallory", false, true},
		{"anonymous requests are used as they are", auth.ConnectIdentity{}, "Mallory", "Mallory", false, false},
		{"a service token carries no identity", auth.ConnectIdentity{Principal: auth.Principal{Name: "Svc", Source: auth.SourceServiceToken, LockName: true}}, "Mallory", "Mallory", false, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := newJT(t, room.Config{})
			hub := e.hub("room-a")
			c := e.client(tc.asks)
			c.ident = tc.ident
			j := e.mustJoin(hub, c)
			if j.Self.DisplayName != tc.want || j.Self.NameVerified != tc.verified || j.Self.Authenticated != tc.authenticate {
				t.Fatalf("self = %+v", j.Self)
			}
			mi, _ := e.h.Manager.Member("room-a", c.pid)
			if mi.Name != tc.want {
				t.Fatalf("member name = %q", mi.Name)
			}
		})
	}
}

// DECISION TO CONFIRM (W11): a locked, verified name is exempt from the uniqueness check (the client
// cannot change it, so name_taken would be a dead end); unverified names stay unique against
// everybody, verified members and waiters included.
func TestJoinVerifiedNameIsExemptFromUniqueness(t *testing.T) {
	verified := func(e *jtEnv, subject string) *jtClient {
		c := e.client("Whatever")
		c.ident = jtVerifiedIdentity(subject, "Vera Verified", true)
		return c
	}
	t.Run("two verified users with the same name both enter", func(t *testing.T) {
		e := newJT(t, room.Config{})
		hub := e.hub("room-a")
		e.mustJoin(hub, verified(e, "oidc:i|1"))
		if j := e.mustJoin(hub, verified(e, "oidc:i|2")); j.Self.DisplayName != "Vera Verified" || !j.Self.NameVerified || len(j.Peers) != 1 {
			t.Fatalf("second = %+v", j)
		}
	})
	t.Run("a guest cannot take the name of a verified member", func(t *testing.T) {
		e := newJT(t, room.Config{})
		hub := e.hub("room-a")
		e.mustJoin(hub, verified(e, "oidc:i|1"))
		if o := e.join(hub, e.client("vera verified")); o.Err == nil || o.Err.Code != protocol.CodeRoomNameTaken {
			t.Fatalf("outcome = %+v", o)
		}
	})
	t.Run("a verified user enters although a guest has the name", func(t *testing.T) {
		e := newJT(t, room.Config{})
		hub := e.hub("room-a")
		e.mustJoin(hub, e.client("vera verified"))
		if j := e.mustJoin(hub, verified(e, "oidc:i|1")); !j.Self.NameVerified || j.Self.DisplayName != "Vera Verified" {
			t.Fatalf("self = %+v", j.Self)
		}
	})
}

// A room with people waiting in the lobby but no member is not new: the next joiner is not the
// first joiner (no presenter role) and is held like any guest.
func TestJoinRoomWithOnlyLobbyWaitersIsNotFresh(t *testing.T) {
	e := newJT(t, room.Config{LobbyDefault: true})
	hub := e.hub("room-a")
	host := e.client("Host")
	e.mustJoin(hub, host)
	if o := e.join(hub, e.client("Wendy")); o.Res.Type != "lobby.waiting" {
		t.Fatalf("wendy = %+v", o)
	}
	if err := e.leave(hub, host, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	if o := e.join(hub, e.client("Carl")); o.Err != nil || o.Res.Type != "lobby.waiting" {
		t.Fatalf("carl = %+v, want held in the lobby (the room is not fresh)", o)
	}
}

func jtHostProtected(id room.RoomID) auth.RoomPolicy {
	return auth.RoomPolicy{Room: string(id), Modes: auth.NewModeSet(auth.ModeOpen), RuleIndex: -1, HostProtected: true}
}

func jtHostUser() auth.ConnectIdentity {
	return auth.ConnectIdentity{Principal: auth.Principal{Subject: "host:ann", Name: "Ann", Source: auth.SourceHostUser, Rooms: []string{"*"}, LockName: true}}
}

func TestJoinPolicyDecisions(t *testing.T) {
	tests := []struct {
		name       string
		policy     func(room.RoomID) auth.RoomPolicy
		ident      auth.ConnectIdentity
		wantType   protocol.MessageType
		wantReason protocol.DenyReason
		wantDetail string
		wantLogin  string
	}{
		{"open room, anonymous", nil, auth.ConnectIdentity{}, "room.joined", "", "", ""},
		{"host-protected new room, anonymous", jtHostProtected, auth.ConnectIdentity{}, "room.denied", protocol.DenyUnauthorized, auth.DenyDetailLoginRequired, auth.LoginURL},
		{"host-protected new room, host user", jtHostProtected, jtHostUser(), "room.joined", "", "", ""},
		{"user_auth room, anonymous", func(id room.RoomID) auth.RoomPolicy {
			return auth.RoomPolicy{Room: string(id), Modes: auth.NewModeSet(auth.ModeOpen), RuleIndex: -1, UserAuth: true}
		}, auth.ConnectIdentity{}, "room.denied", protocol.DenyUnauthorized, auth.DenyDetailLoginRequired, auth.LoginURL},
		{"allow-list is a hard gate even in an open room", nil, auth.ConnectIdentity{Principal: auth.Principal{Subject: "jwt:x", Source: auth.SourcePeerJWT, Rooms: []string{"other-*"}}}, "room.denied", protocol.DenyNotAllowed, "", ""},
		{"static password mode is refused until the password flow exists", func(id room.RoomID) auth.RoomPolicy {
			return auth.RoomPolicy{Room: string(id), Modes: auth.NewModeSet(auth.ModePassword), RuleIndex: 0, PasswordHash: "x"}
		}, auth.ConnectIdentity{}, "room.denied", protocol.DenyLocked, "password_required", ""},
		{"zero policy denies", func(room.RoomID) auth.RoomPolicy { return auth.RoomPolicy{} }, auth.ConnectIdentity{}, "room.denied", protocol.DenyInvalidRoom, "", ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var mod []func(*jtEnv, *room.Deps)
			if tc.policy != nil {
				pol := tc.policy
				mod = append(mod, func(e *jtEnv, _ *room.Deps) { e.policy = pol })
			}
			e := newJT(t, room.Config{}, mod...)
			hub := e.hub("room-a")
			c := e.client("Alice")
			c.ident = tc.ident
			o := e.join(hub, c)
			if o.Err != nil || o.Res.Type != tc.wantType {
				t.Fatalf("outcome = %+v", o)
			}
			if tc.wantType == "room.joined" {
				return
			}
			d := jtDecode[protocol.RoomDenied](t, jtEnvelope(t, o.Res.Frame).Payload)
			if d.Reason != tc.wantReason || d.Detail != tc.wantDetail || d.LoginURL != tc.wantLogin {
				t.Fatalf("denied = %+v", d)
			}
			if o.Res.Denied == nil || *o.Res.Denied != d {
				t.Fatalf("result.Denied = %+v", o.Res.Denied)
			}
			// the typed response is on the connection, it carries ackOf, nothing else was sent, no membership exists
			fr := jtFrames(t, c.conn)
			if len(fr) != 1 || fr[0].Type != "room.denied" || fr[0].AckOf == "" {
				t.Fatalf("frames = %v", jtTypes(t, c.conn))
			}
			if e.h.Manager.IsMember("room-a", c.sid) || len(c.committed) != 0 {
				t.Fatal("a denied join left a trace")
			}
			// the denial is cached before it is queued, like every typed response
			if len(c.remembered) != 1 || c.framesAtRemember[0] != 0 || string(c.remembered[0]) != string(o.Res.Frame) {
				t.Fatalf("Remember calls = %d at frames %v", len(c.remembered), c.framesAtRemember)
			}
		})
	}
}

// A room is "new" when the join is applied to an empty hub, not when the manager created the hub:
// a guest can never become the first member of a host-protected room, however the joins race.
func TestJoinHostProtectedFollowsTheStateOfTheHubNotItsCreation(t *testing.T) {
	e := newJT(t, room.Config{}, func(e *jtEnv, _ *room.Deps) { e.policy = jtHostProtected })
	hub := e.hub("room-a") // created by "somebody else"; it is empty

	if o := e.join(hub, e.client("Guest1")); o.Err != nil || o.Res.Type != "room.denied" {
		t.Fatalf("guest into the empty hub: %+v", o)
	}
	host := e.client("Ann")
	host.ident = jtHostUser()
	e.mustJoin(hub, host)
	// not new any more: a guest may join the room the host opened
	g2 := e.client("Guest2")
	if o := e.join(hub, g2); o.Err != nil || o.Res.Type != "room.joined" {
		t.Fatalf("guest after the host: %+v", o)
	}
	// the host leaves, the guest stays: the room is not new while a member remains
	if err := e.leave(hub, host, protocol.LeaveLeft); err != nil {
		t.Fatal(err)
	}
	g3 := e.client("Guest3")
	if o := e.join(hub, g3); o.Err != nil || o.Res.Type != "room.joined" {
		t.Fatalf("guest into an occupied room: %+v", o)
	}
	// everybody leaves: the hub is empty again (the reaper has not run) and the room is new again
	for _, c := range []*jtClient{g2, g3} {
		if err := e.leave(hub, c, protocol.LeaveLeft); err != nil {
			t.Fatal(err)
		}
	}
	if o := e.join(hub, e.client("Guest4")); o.Err != nil || o.Res.Type != "room.denied" {
		t.Fatalf("guest into the emptied hub: %+v", o)
	}
}
