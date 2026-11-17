package auth

import (
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

const (
	t14Hash     = "$2a$12$t14t14t14t14t14t14t14uO8mQ0vJ0w5YfG3l9q7l1b0X2c3d4e5f6g"
	t14Room     = "ops-1"
	t14Breakout = "ops-1~b2-0123456789ab"
)

// t14Config returns an access configuration with one rule per interesting shape.
func t14Config() config.AccessConfig {
	return config.AccessConfig{
		Default: config.AccessDefault{Mode: []string{"open"}},
		Rules: []config.AccessRule{
			{Match: "board-*", Mode: []string{"oidc", "jwt"}},
			{Match: "ops-*", Mode: []string{"password"}, PasswordHash: config.Secret(t14Hash)},
			{Match: "*-open", Mode: []string{"open"}},
			{Match: "ops-1", Mode: []string{"jwt"}}, // shadowed by "ops-*"
		},
	}
}

func t14Build(t *testing.T, cfg config.AccessConfig) *AccessPolicy {
	t.Helper()
	a, err := NewAccessPolicy(cfg)
	if err != nil {
		t.Fatalf("NewAccessPolicy: %v", err)
	}
	return a
}

// t14Principals is every source with the variants that change the outcome.
func t14Principals() []struct {
	name string
	p    Principal
} {
	return []struct {
		name string
		p    Principal
	}{
		{"zero", Principal{}},
		{"anonymous", Principal{Source: SourceAnonymous}},
		{"unknown source", Principal{Source: "bogus", Subject: "x", Rooms: []string{"*"}, Presenter: true}},
		{"host_user in scope", Principal{Source: SourceHostUser, Subject: "host:a", Rooms: []string{"*"}}},
		{"host_user out of scope", Principal{Source: SourceHostUser, Subject: "host:a", Rooms: []string{"other-*"}}},
		{"host_user empty list", Principal{Source: SourceHostUser, Subject: "host:a"}},
		{"peer_jwt in scope", Principal{Source: SourcePeerJWT, Subject: "jwt:a", Rooms: []string{"ops-*", "board-*"}}},
		{"peer_jwt presenter in scope", Principal{Source: SourcePeerJWT, Subject: "jwt:a", Presenter: true, Rooms: []string{"*"}}},
		{"peer_jwt presenter out of scope", Principal{Source: SourcePeerJWT, Subject: "jwt:a", Presenter: true, Rooms: []string{"other"}}},
		{"peer_jwt out of scope", Principal{Source: SourcePeerJWT, Subject: "jwt:a", Rooms: []string{"other"}}},
		{"oidc no list", Principal{Source: SourceOIDC, Subject: "oidc:i|s"}},
		{"oidc presenter no list", Principal{Source: SourceOIDC, Subject: "oidc:i|s", Presenter: true}},
		{"service_token", Principal{Source: SourceServiceToken}},
		{"service_token createRoom for this room", Principal{Source: SourceServiceToken, CreateRooms: []string{t14Room}}},
		{"service_token createRoom for another room", Principal{Source: SourceServiceToken, CreateRooms: []string{"other"}}},
		{"peer_jwt not presenter with createRoom", Principal{Source: SourcePeerJWT, Subject: "jwt:a", Rooms: []string{"*"}, CreateRooms: []string{t14Room}}},
		{"peer_jwt not presenter, createRoom elsewhere", Principal{Source: SourcePeerJWT, Subject: "jwt:a", Rooms: []string{"*"}, CreateRooms: []string{"other"}}},
		{"peer_jwt out of scope with createRoom", Principal{Source: SourcePeerJWT, Subject: "jwt:a", Rooms: []string{"other"}, CreateRooms: []string{t14Room}}},
		{"anonymous with createRoom", Principal{CreateRooms: []string{t14Room}}},
		{"oidc with createRoom", Principal{Source: SourceOIDC, Subject: "oidc:i|s", CreateRooms: []string{t14Room}}},
		{"oidc createRoom wrong case", Principal{Source: SourceOIDC, Subject: "oidc:i|s", CreateRooms: []string{"OPS-1"}}},
	}
}

// t14Oracle restates the rules of 01 section 4.2 as independent booleans, not as
// the sequence of checks Evaluate runs.
func t14Oracle(p Principal, modes ModeSet, hashSet, isNew, hostProtected, userAuth, allowCreate bool) (allow, needPassword bool, reason protocol.DenyReason) {
	src := p.Source
	scoped := src == SourceHostUser || src == SourcePeerJWT
	inScope := !scoped || p.AllowsRoom(t14Room)
	authenticated := src == SourceHostUser || src == SourceOIDC || src == SourcePeerJWT
	creator := src == SourceHostUser || (src == SourceOIDC && (allowCreate || p.Presenter)) || (src == SourcePeerJWT && p.Presenter)
	for _, r := range p.CreateRooms {
		if r == t14Room {
			creator = true
		}
	}

	switch {
	case !inScope:
		return false, false, protocol.DenyNotAllowed
	case hostProtected && isNew && !creator:
		return false, false, protocol.DenyUnauthorized
	case userAuth && !authenticated:
		return false, false, protocol.DenyUnauthorized
	}
	if modes.Has(ModeOpen) || (modes.Has(ModeJWT) && src == SourcePeerJWT) || (modes.Has(ModeOIDC) && src == SourceOIDC) {
		return true, false, ""
	}
	if modes.Has(ModePassword) {
		if !hashSet {
			return false, false, protocol.DenyNotAllowed
		}
		return false, true, ""
	}
	return false, false, protocol.DenyUnauthorized
}

// TestPolicy is the exhaustive table: source x every non-empty mode set x isNew x
// host_protected x user_auth, against the oracle above, plus the invariants of a Decision.
func TestPolicy(t *testing.T) {
	n := 0
	for _, pr := range t14Principals() {
		for bits := ModeSet(1); bits < 16; bits++ {
			for _, hashSet := range []bool{true, false} {
				for _, isNew := range []bool{false, true} {
					for _, hp := range []bool{false, true} {
						for _, ua := range []bool{false, true} {
							for _, ac := range []bool{false, true} {
								pol := RoomPolicy{Room: t14Room, Modes: bits, RuleIndex: -1, HostProtected: hp, UserAuth: ua, AllowCreateForAuthUsers: ac}
								if hashSet {
									pol.PasswordHash = config.Secret(t14Hash)
								}
								got := Evaluate(pr.p, pol, isNew)
								wantAllow, wantNeed, wantReason := t14Oracle(pr.p, bits, hashSet, isNew, hp, ua, ac)
								name := fmt.Sprintf("%s/modes=%v/hash=%t/new=%t/hp=%t/ua=%t/ac=%t", pr.name, bits.Modes(), hashSet, isNew, hp, ua, ac)
								if got.Allow != wantAllow || got.NeedPassword != wantNeed || got.Reason != wantReason {
									t.Fatalf("%s: got %s, want allow=%t need_password=%t reason=%q", name, got, wantAllow, wantNeed, wantReason)
								}
								t14CheckShape(t, name, got)
								if got.NeedPassword && !got.PasswordHash.Equal(t14Hash) {
									t.Fatalf("%s: NeedPassword without the rule hash", name)
								}
								if !got.NeedPassword && got.PasswordHash.IsSet() {
									t.Fatalf("%s: hash leaked into a decision that needs no password", name)
								}
								n++
							}
						}
					}
				}
			}
		}
	}
	t.Logf("%d combinations", n)
}

// t14CheckShape verifies the three shapes of a Decision.
func t14CheckShape(t *testing.T, name string, d Decision) {
	t.Helper()
	switch {
	case d.Allow:
		if d.Reason != "" || d.NeedPassword || d.Detail != "" || d.LoginURL != "" || d.PasswordHash.IsSet() {
			t.Fatalf("%s: Allow with residue: %s", name, d)
		}
	case d.NeedPassword:
		if d.Reason != "" || d.Detail != "" || d.LoginURL != "" {
			t.Fatalf("%s: NeedPassword with a reason: %s", name, d)
		}
	default:
		if !d.Reason.Valid() {
			t.Fatalf("%s: denial with invalid reason %q", name, d.Reason)
		}
		if (d.Detail == DenyDetailLoginRequired) != (d.LoginURL != "") {
			t.Fatalf("%s: detail and loginUrl must come together: %s", name, d)
		}
		if d.Detail != "" && d.Reason != protocol.DenyUnauthorized {
			t.Fatalf("%s: login_required only goes with unauthorized: %s", name, d)
		}
		den, ok := d.Denial()
		if !ok || den.Reason != d.Reason || den.Detail != d.Detail || den.LoginURL != d.LoginURL {
			t.Fatalf("%s: Denial() = %+v, %t", name, den, ok)
		}
		v := protocol.NewValidator()
		if err := den.Validate(v); err != nil {
			t.Fatalf("%s: Denial() does not validate: %v", name, err)
		}
		if err := den.CheckInvariants(v); err != nil {
			t.Fatalf("%s: Denial() breaks the detail invariant: %v", name, err)
		}
	}
	if _, ok := d.Denial(); ok != d.Denied() {
		t.Fatalf("%s: Denial/Denied disagree", name)
	}
}

// TestPolicyModes pins the named rows of the source x mode table (the one P2-T10 and P2-T11 rely on).
func TestPolicyModes(t *testing.T) {
	anon := Principal{}
	host := Principal{Source: SourceHostUser, Subject: "host:a", Rooms: []string{"*"}}
	jwt := Principal{Source: SourcePeerJWT, Subject: "jwt:a", Rooms: []string{"ops-*"}}
	oidc := Principal{Source: SourceOIDC, Subject: "oidc:i|s"}
	svc := Principal{Source: SourceServiceToken}
	tests := []struct {
		name string
		p    Principal
		mode []AccessMode
		want string // allow | password | unauthorized | not_allowed
	}{
		{"anonymous open", anon, []AccessMode{ModeOpen}, "allow"},
		{"host_user open", host, []AccessMode{ModeOpen}, "allow"},
		{"anonymous password", anon, []AccessMode{ModePassword}, "password"},
		{"oidc password", oidc, []AccessMode{ModePassword}, "password"},
		{"anonymous jwt", anon, []AccessMode{ModeJWT}, "unauthorized"},
		{"jwt jwt", jwt, []AccessMode{ModeJWT}, "allow"},
		{"host_user jwt", host, []AccessMode{ModeJWT}, "unauthorized"},
		{"oidc jwt", oidc, []AccessMode{ModeJWT}, "unauthorized"},
		{"service token jwt", svc, []AccessMode{ModeJWT}, "unauthorized"},
		{"anonymous oidc", anon, []AccessMode{ModeOIDC}, "unauthorized"},
		{"oidc oidc, empty Rooms", oidc, []AccessMode{ModeOIDC}, "allow"},
		{"jwt oidc", jwt, []AccessMode{ModeOIDC}, "unauthorized"},
		{"host_user oidc", host, []AccessMode{ModeOIDC}, "unauthorized"},
		{"service token oidc", svc, []AccessMode{ModeOIDC}, "unauthorized"},
		{"any-of oidc,jwt with oidc", oidc, []AccessMode{ModeOIDC, ModeJWT}, "allow"},
		{"any-of oidc,jwt with jwt", jwt, []AccessMode{ModeOIDC, ModeJWT}, "allow"},
		{"any-of oidc,jwt anonymous", anon, []AccessMode{ModeOIDC, ModeJWT}, "unauthorized"},
		{"any-of oidc,password anonymous", anon, []AccessMode{ModeOIDC, ModePassword}, "password"},
		{"any-of oidc,password with oidc skips the password", oidc, []AccessMode{ModeOIDC, ModePassword}, "allow"},
		{"any-of open,password skips the password", anon, []AccessMode{ModeOpen, ModePassword}, "allow"},
		{"jwt out of scope in an open room", Principal{Source: SourcePeerJWT, Subject: "jwt:a", Rooms: []string{"x"}}, []AccessMode{ModeOpen}, "not_allowed"},
		{"jwt with no rooms", Principal{Source: SourcePeerJWT, Subject: "jwt:a"}, []AccessMode{ModeJWT}, "not_allowed"},
		{"host_user out of scope with the password", Principal{Source: SourceHostUser, Subject: "host:a", Rooms: []string{"x"}}, []AccessMode{ModePassword}, "not_allowed"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			pol := RoomPolicy{Room: t14Room, Modes: NewModeSet(tc.mode...), RuleIndex: -1, PasswordHash: config.Secret(t14Hash)}
			d := Evaluate(tc.p, pol, false)
			var got string
			switch {
			case d.Allow:
				got = "allow"
			case d.NeedPassword:
				got = "password"
			default:
				got = string(d.Reason)
			}
			if got != tc.want {
				t.Fatalf("got %s (%s), want %s", got, d, tc.want)
			}
			if tc.want == "unauthorized" && (d.Detail != "login_required" || d.LoginURL != "/login") {
				t.Fatalf("unauthorized without login_required + loginUrl: %s", d)
			}
			if tc.want == "not_allowed" && (d.Detail != "" || d.LoginURL != "") {
				t.Fatalf("not_allowed must carry no login hint: %s", d)
			}
		})
	}
}

// TestPolicyCreationGating covers host_protected (creation only) and user_auth (every join).
func TestPolicyCreationGating(t *testing.T) {
	policy := func(hp, ua, ac bool) RoomPolicy {
		return RoomPolicy{Room: t14Room, Modes: NewModeSet(ModeOpen), RuleIndex: -1, HostProtected: hp, UserAuth: ua, AllowCreateForAuthUsers: ac}
	}
	host := Principal{Source: SourceHostUser, Subject: "host:a", Rooms: []string{"*"}}
	jwt := Principal{Source: SourcePeerJWT, Subject: "jwt:a", Rooms: []string{"*"}}
	oidc := Principal{Source: SourceOIDC, Subject: "oidc:i|s"}
	withCreate := func(p Principal, rooms ...string) Principal { p.CreateRooms = rooms; return p }
	withPresenter := func(p Principal) Principal { p.Presenter = true; return p }
	tests := []struct {
		name         string
		p            Principal
		create       bool // allow_create_for_auth_users = false
		createWithAC bool // allow_create_for_auth_users = true
		identity     bool // satisfies user_auth
	}{
		{"anonymous", Principal{}, false, false, false},
		{"host_user", host, true, true, true},
		{"oidc", oidc, false, true, true},
		{"oidc presenter", withPresenter(oidc), true, true, true},
		{"peer_jwt presenter", withPresenter(jwt), true, true, true},
		{"peer_jwt not presenter", jwt, false, false, true},
		{"service_token alone grants nothing", Principal{Source: SourceServiceToken}, false, false, false},
		{"service_token identity-only (name locked)", Principal{Source: SourceServiceToken, Name: "Alice", LockName: true}, false, false, false},
		{"unknown source", Principal{Source: "bogus", Subject: "x", Presenter: true}, false, false, false},
		// createRoom service token: bound to one room, whatever the source.
		{"createRoom for this room, anonymous", withCreate(Principal{}, t14Room), true, true, false},
		{"createRoom for this room, service_token source", withCreate(Principal{Source: SourceServiceToken}, t14Room), true, true, false},
		{"createRoom for this room, peer_jwt not presenter", withCreate(jwt, t14Room), true, true, true},
		{"createRoom for this room, oidc without the flag", withCreate(oidc, t14Room), true, true, true},
		{"createRoom bound to another room", withCreate(Principal{Source: SourceServiceToken, Rooms: []string{"other"}}, "other"), false, false, false},
		{"createRoom for several rooms", withCreate(Principal{}, "a", "b", t14Room), true, true, false},
		{"createRoom is exact, not a glob", withCreate(Principal{}, "ops-*"), false, false, false},
		{"createRoom is case-sensitive", withCreate(Principal{}, "OPS-1"), false, false, false},
		{"createRoom of a breakout id is not the main room", withCreate(Principal{}, t14Breakout), false, false, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			for _, ac := range []bool{false, true} {
				want := tc.create
				if ac {
					want = tc.createWithAC
				}
				pol := policy(true, false, ac)
				if got := CanCreateRoom(tc.p, pol); got != want {
					t.Fatalf("CanCreateRoom(allow_create_for_auth_users=%t) = %t, want %t", ac, got, want)
				}
				// host_protected: creation is gated, joining an existing room is not.
				if d := Evaluate(tc.p, pol, true); d.Allow != want {
					t.Fatalf("new room (ac=%t): %s, want allow=%t", ac, d, want)
				} else if !d.Allow && (d.Reason != protocol.DenyUnauthorized || d.Detail != "login_required" || d.LoginURL != LoginURL) {
					t.Fatalf("new room denial: %s", d)
				}
				if d := Evaluate(tc.p, pol, false); !d.Allow {
					t.Fatalf("existing room with only host_protected (ac=%t): %s, guests may still join", ac, d)
				}
				// No restriction: anybody creates.
				if d := Evaluate(tc.p, policy(false, false, ac), true); !d.Allow {
					t.Fatalf("unrestricted new room: %s", d)
				}
			}
			// user_auth: every join, new or not, needs an identity; CreateRooms is no identity.
			if got := HasIdentity(tc.p); got != tc.identity {
				t.Fatalf("HasIdentity = %t, want %t", got, tc.identity)
			}
			for _, isNew := range []bool{false, true} {
				d := Evaluate(tc.p, policy(false, true, true), isNew)
				if d.Allow != tc.identity {
					t.Fatalf("user_auth new=%t: %s, want allow=%t", isNew, d, tc.identity)
				}
				if !d.Allow && (d.Reason != protocol.DenyUnauthorized || d.Detail != "login_required" || d.LoginURL != LoginURL) {
					t.Fatalf("user_auth denial: %s", d)
				}
			}
		})
	}

	t.Run("createRoom token of another room: the identity of a team-* host cannot create ceo-board", func(t *testing.T) {
		hostTeam := Principal{Source: SourceServiceToken, Subject: "", CreateRooms: []string{"team-1"}}
		pol := RoomPolicy{Room: "ceo-board", Modes: NewModeSet(ModeOpen), RuleIndex: -1, HostProtected: true}
		if d := Evaluate(hostTeam, pol, true); d.Allow || d.Reason != protocol.DenyUnauthorized {
			t.Fatalf("a token for team-1 created ceo-board: %s", d)
		}
		pol.Room = "team-1"
		if d := Evaluate(hostTeam, pol, true); !d.Allow {
			t.Fatalf("a token for team-1 must create team-1: %s", d)
		}
	})
	t.Run("a breakout inherits the createRoom of its main room", func(t *testing.T) {
		a := t14Build(t, config.AccessConfig{HostProtected: true, Default: config.AccessDefault{Mode: []string{"open"}}})
		p := withCreate(Principal{}, "lobby")
		for _, id := range []string{"lobby", "lobby~b3-0123456789ab"} {
			if d := Evaluate(p, a.Resolve(id), true); !d.Allow {
				t.Fatalf("%s: %s", id, d)
			}
		}
		for _, id := range []string{"lobby2", "lobby2~b3-0123456789ab"} {
			if d := Evaluate(p, a.Resolve(id), true); d.Allow {
				t.Fatalf("%s: createRoom for lobby admitted %s", id, id)
			}
		}
	})
	t.Run("CreateRooms does not lift the allow-list", func(t *testing.T) {
		p := Principal{Source: SourceHostUser, Subject: "host:a", Rooms: []string{"team-*"}, CreateRooms: []string{t14Room}}
		if d := Evaluate(p, policy(true, false, true), true); d.Allow || d.Reason != protocol.DenyNotAllowed {
			t.Fatalf("host outside allowed_rooms with a createRoom token: %s", d)
		}
	})
	t.Run("CreateRooms does not satisfy an access mode", func(t *testing.T) {
		for _, m := range []AccessMode{ModeJWT, ModeOIDC} {
			pol := RoomPolicy{Room: t14Room, Modes: NewModeSet(m), RuleIndex: -1, HostProtected: true}
			if d := Evaluate(withCreate(Principal{}, t14Room), pol, true); d.Allow || d.Reason != protocol.DenyUnauthorized {
				t.Fatalf("mode %s admitted a createRoom-only principal: %s", m, d)
			}
		}
	})
	t.Run("allow-list applies to the creator too", func(t *testing.T) {
		p := Principal{Source: SourceHostUser, Subject: "host:a", Rooms: []string{"team-*"}}
		if d := Evaluate(p, policy(true, false, true), true); d.Allow || d.Reason != protocol.DenyNotAllowed {
			t.Fatalf("host_user outside allowed_rooms creating a room: %s", d)
		}
	})
	t.Run("password room: creation gate first, then the password", func(t *testing.T) {
		pol := RoomPolicy{Room: t14Room, Modes: NewModeSet(ModePassword), RuleIndex: 0, HostProtected: true, PasswordHash: config.Secret(t14Hash)}
		if d := Evaluate(Principal{}, pol, true); d.NeedPassword || d.Reason != protocol.DenyUnauthorized {
			t.Fatalf("anonymous creating: %s", d)
		}
		if d := Evaluate(host, pol, true); !d.NeedPassword {
			t.Fatalf("host creating a password room: %s", d)
		}
		if d := Evaluate(Principal{}, pol, false); !d.NeedPassword {
			t.Fatalf("guest joining the existing password room: %s", d)
		}
	})
	t.Run("zero policy", func(t *testing.T) {
		if CanCreateRoom(host, RoomPolicy{}) {
			t.Fatal("CanCreateRoom on the zero policy")
		}
	})
}

// TestPolicyAllowListIsAHardGate fixes a decision: a host_user or peer_jwt whose
// allow-list does not cover the room is refused (not_allowed) even where an
// anonymous visitor would get in, and the room password does not help. (02
// section 5.3.1 step 5: "rooms[] / allowed_rooms mismatch -> not_allowed".)
func TestPolicyAllowListIsAHardGate(t *testing.T) {
	out := []Principal{
		{Source: SourceHostUser, Subject: "host:a", Rooms: []string{"team-*"}},
		{Source: SourcePeerJWT, Subject: "jwt:a", Rooms: []string{"team-*"}},
		{Source: SourceHostUser, Subject: "host:a"}, // empty list: fails closed
	}
	for _, mode := range []AccessMode{ModeOpen, ModePassword, ModeJWT, ModeOIDC} {
		pol := RoomPolicy{Room: t14Room, Modes: NewModeSet(mode), RuleIndex: -1, PasswordHash: config.Secret(t14Hash)}
		if mode == ModeOpen {
			if d := Evaluate(Principal{}, pol, false); !d.Allow {
				t.Fatalf("setup: an anonymous visitor must enter the open room: %s", d)
			}
		}
		for i, p := range out {
			d := Evaluate(p, pol, false)
			if d.Allow || d.NeedPassword || d.Reason != protocol.DenyNotAllowed || d.Detail != "" {
				t.Fatalf("mode %s, principal %d out of scope: %s, want not_allowed", mode, i, d)
			}
		}
	}
	// OIDC and service tokens have no allow-list and are never excluded by an empty Rooms.
	for _, p := range []Principal{{Source: SourceOIDC, Subject: "oidc:i|s"}, {Source: SourceServiceToken}} {
		pol := RoomPolicy{Room: t14Room, Modes: NewModeSet(ModeOpen), RuleIndex: -1}
		if d := Evaluate(p, pol, false); !d.Allow {
			t.Fatalf("%v excluded by an allow-list it does not have: %s", p.Source, d)
		}
	}
}

func TestPolicyZeroValueDenies(t *testing.T) {
	for _, pr := range t14Principals() {
		d := Evaluate(pr.p, RoomPolicy{}, false)
		if d.Allow || d.NeedPassword || d.Reason != protocol.DenyInvalidRoom {
			t.Fatalf("%s: zero RoomPolicy: %s", pr.name, d)
		}
	}
	// A room with an empty mode set fails closed.
	d := Evaluate(Principal{Source: SourceOIDC}, RoomPolicy{Room: t14Room}, false)
	if d.Allow || d.NeedPassword {
		t.Fatalf("empty mode set: %s", d)
	}
	// The password mode without a hash cannot be satisfied.
	d = Evaluate(Principal{}, RoomPolicy{Room: t14Room, Modes: NewModeSet(ModePassword)}, false)
	if d.Allow || d.NeedPassword || d.Reason != protocol.DenyNotAllowed {
		t.Fatalf("password mode without hash: %s", d)
	}
}

func TestPolicyResolve(t *testing.T) {
	a := t14Build(t, t14Config())
	tests := []struct {
		name     string
		id       string
		wantRoom string
		wantRule int
		modes    []AccessMode
		hash     bool
	}{
		{"first matching rule wins over a later exact one", "ops-1", "ops-1", 1, []AccessMode{ModePassword}, true},
		{"earlier glob beats a later broader one", "board-x", "board-x", 0, []AccessMode{ModeJWT, ModeOIDC}, false},
		{"rule order, not specificity", "ops-open", "ops-open", 1, []AccessMode{ModePassword}, true},
		{"later rule when the first does not match", "team-open", "team-open", 2, []AccessMode{ModeOpen}, false},
		{"no rule matches: default", "lobby", "lobby", -1, []AccessMode{ModeOpen}, false},
		{"case-sensitive match", "OPS-1", "OPS-1", -1, []AccessMode{ModeOpen}, false},
		{"breakout inherits the main room rule", t14Breakout, "ops-1", 1, []AccessMode{ModePassword}, true},
		{"breakout of a default room", "lobby~b1-0123456789ab", "lobby", -1, []AccessMode{ModeOpen}, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			pol := a.Resolve(tc.id)
			if pol.Room != tc.wantRoom || pol.RuleIndex != tc.wantRule || !equalModes(pol.Modes.Modes(), tc.modes) || pol.PasswordHash.IsSet() != tc.hash {
				t.Fatalf("Resolve(%q) = %s (hash %t), want room=%s rule=%d modes=%v hash=%t", tc.id, pol, pol.PasswordHash.IsSet(), tc.wantRoom, tc.wantRule, tc.modes, tc.hash)
			}
			if tc.hash && !pol.PasswordHash.Equal(t14Hash) {
				t.Fatalf("wrong hash carried")
			}
		})
	}

	for _, id := range []string{"", "a b", "../x", "-x", "ops-1~b0-0123456789ab", "ops-1~b2-XYZ", "ops-1~b2-0123456789ab~b1-0123456789ab", strings.Repeat("a", 65), protocol.ReservedRoomIDs[0], strings.ToUpper(protocol.ReservedRoomIDs[0])} {
		if pol := a.Resolve(id); pol.Room != "" {
			t.Fatalf("Resolve(%q) = %s, want the zero policy for an invalid id", id, pol)
		}
	}
	var nilPolicy *AccessPolicy
	if pol := nilPolicy.Resolve("ops-1"); pol.Room != "" {
		t.Fatalf("nil AccessPolicy resolved %s", pol)
	}
}

func equalModes(a, b []AccessMode) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// TestPolicyBreakoutInheritsMainRoom: a breakout room gets the decision of its main room, for every principal.
func TestPolicyBreakoutInheritsMainRoom(t *testing.T) {
	a := t14Build(t, t14Config())
	for _, root := range []string{"ops-1", "board-7", "lobby"} {
		for _, bid := range []string{root + "~b1-0123456789ab", root + "~b12-abcdef012345"} {
			mainPol, brkPol := a.Resolve(root), a.Resolve(bid)
			if brkPol.Room != root || brkPol.RuleIndex != mainPol.RuleIndex || brkPol.Modes != mainPol.Modes {
				t.Fatalf("%s resolves to %s, main is %s", bid, brkPol, mainPol)
			}
			for _, pr := range t14Principals() {
				for _, isNew := range []bool{false, true} {
					m, b := Evaluate(pr.p, mainPol, isNew), Evaluate(pr.p, brkPol, isNew)
					if m.Allow != b.Allow || m.NeedPassword != b.NeedPassword || m.Reason != b.Reason || m.Detail != b.Detail {
						t.Fatalf("%s / %s (%s): main %s, breakout %s", root, bid, pr.name, m, b)
					}
				}
			}
		}
	}
	// A glob that would match only the breakout suffix must not: patterns apply to the main room.
	cfg := t14Config()
	cfg.Rules = append([]config.AccessRule{{Match: "*~b2-*", Mode: []string{"jwt"}}}, cfg.Rules...)
	if pol := t14Build(t, cfg).Resolve(t14Breakout); pol.RuleIndex != 2 {
		t.Fatalf("a glob on the breakout suffix applied: %s", pol)
	}
}

func TestPolicyNewAccessPolicyErrors(t *testing.T) {
	hash := config.Secret(t14Hash)
	tests := []struct {
		name string
		mut  func(c *config.AccessConfig)
		want string
	}{
		{"empty default", func(c *config.AccessConfig) { c.Default.Mode = nil }, "access.default.mode: must not be empty"},
		{"unknown default mode", func(c *config.AccessConfig) { c.Default.Mode = []string{"magic"} }, `unknown mode "magic"`},
		{"mode is case-sensitive", func(c *config.AccessConfig) { c.Default.Mode = []string{"Open"} }, `unknown mode "Open"`},
		{"password in default", func(c *config.AccessConfig) { c.Default.Mode = []string{"open", "password"} }, "needs a rule with a password_hash"},
		{"empty match", func(c *config.AccessConfig) {
			c.Rules = []config.AccessRule{{Match: "", Mode: []string{"open"}}}
		}, "access.rules[0].match: required"},
		{"question mark glob", func(c *config.AccessConfig) {
			c.Rules = []config.AccessRule{{Match: "room-?", Mode: []string{"jwt"}}}
		}, "only '*' is a wildcard"},
		{"bracket glob", func(c *config.AccessConfig) {
			c.Rules = []config.AccessRule{{Match: "room-[ab]", Mode: []string{"jwt"}}}
		}, "only '*' is a wildcard"},
		{"backslash glob", func(c *config.AccessConfig) {
			c.Rules = []config.AccessRule{{Match: `room\*`, Mode: []string{"jwt"}}}
		}, "only '*' is a wildcard"},
		{"rule without modes", func(c *config.AccessConfig) {
			c.Rules = []config.AccessRule{{Match: "a-*"}}
		}, "access.rules[0].mode: must not be empty"},
		{"rule with unknown mode", func(c *config.AccessConfig) {
			c.Rules = []config.AccessRule{{Match: "a-*", Mode: []string{"open"}}, {Match: "b-*", Mode: []string{"x"}}}
		}, `access.rules[1].mode: unknown mode "x"`},
		{"password rule without hash", func(c *config.AccessConfig) {
			c.Rules = []config.AccessRule{{Match: "a-*", Mode: []string{"password"}}}
		}, "access.rules[0].password_hash: required"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cfg := config.AccessConfig{Default: config.AccessDefault{Mode: []string{"open"}}}
			tc.mut(&cfg)
			a, err := NewAccessPolicy(cfg)
			if err == nil || a != nil {
				t.Fatalf("NewAccessPolicy accepted the configuration: %v", a)
			}
			if !errors.Is(err, ErrAccessConfig) || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error = %v, want %q wrapping ErrAccessConfig", err, tc.want)
			}
			if strings.Contains(err.Error(), t14Hash) {
				t.Fatalf("error leaks the hash: %v", err)
			}
		})
	}

	// A hash on a rule without the password mode is not carried (it would be dead and misleading).
	cfg := config.AccessConfig{
		Default: config.AccessDefault{Mode: []string{"open"}},
		Rules:   []config.AccessRule{{Match: "a-*", Mode: []string{"open"}, PasswordHash: hash}},
	}
	if pol := t14Build(t, cfg).Resolve("a-1"); pol.PasswordHash.IsSet() {
		t.Fatal("hash carried by a rule without the password mode")
	}
	// The compiled policy does not alias the configuration slices.
	cfg = t14Config()
	a := t14Build(t, cfg)
	cfg.Rules[0].Mode[0] = "open"
	cfg.Rules[1].Match = "zzz"
	cfg.Default.Mode[0] = "jwt"
	if pol := a.Resolve("board-1"); !pol.Modes.Has(ModeOIDC) || pol.Modes.Has(ModeOpen) {
		t.Fatalf("policy changed with the configuration: %s", pol)
	}
}

// TestPolicyDecisionNeverPrintsTheHash: the hash is a secret in every rendering.
func TestPolicyDecisionNeverPrintsTheHash(t *testing.T) {
	a := t14Build(t, t14Config())
	pol := a.Resolve(t14Room)
	d := Evaluate(Principal{}, pol, false)
	if !d.NeedPassword || !d.PasswordHash.Equal(t14Hash) {
		t.Fatalf("setup: %s", d)
	}
	var logs bytes.Buffer
	lg := slog.New(slog.NewJSONHandler(&logs, nil))
	lg.Info("decision", "decision", d, "policy", pol)
	lg.Info("raw", "d", d.PasswordHash)
	renders := []string{
		fmt.Sprint(d), fmt.Sprintf("%v", d), fmt.Sprintf("%+v", d), fmt.Sprintf("%#v", d), d.String(),
		fmt.Sprint(pol), fmt.Sprintf("%+v", pol), fmt.Sprintf("%#v", pol), fmt.Sprintf("%v", &pol),
		fmt.Sprintf("%+v", d.PasswordHash), fmt.Sprintf("%#v", d.PasswordHash), logs.String(),
	}
	for i, s := range renders {
		if strings.Contains(s, t14Hash) || strings.Contains(s, "t14t14") {
			t.Fatalf("rendering %d leaks the hash: %s", i, s)
		}
	}
	for _, field := range []string{"decision", "policy"} {
		if !strings.Contains(logs.String(), `"`+field+`"`) {
			t.Fatalf("log line lost the %s group: %s", field, logs.String())
		}
	}
}

// TestPolicyPurity: Resolve and Evaluate do not allocate (they run in the hub, on untrusted input).
func TestPolicyPurity(t *testing.T) {
	a := t14Build(t, t14Config())
	pol := a.Resolve(t14Room)
	jwt := Principal{Source: SourcePeerJWT, Subject: "jwt:a", Rooms: []string{"ops-*", "board-*"}}
	cfg := t14Config()
	cfg.Rules = append(cfg.Rules, config.AccessRule{Match: strings.Repeat("a*", 30) + "c", Mode: []string{"jwt"}})
	hard := t14Build(t, cfg)
	longID := strings.Repeat("a", 60)
	if got := testing.AllocsPerRun(200, func() {
		_ = a.Resolve(t14Room)
		_ = a.Resolve(t14Breakout)
		_ = a.Resolve("nope nope")
		_ = hard.Resolve(longID)
		_ = Evaluate(jwt, pol, true)
		_ = Evaluate(Principal{}, pol, false)
	}); got != 0 {
		t.Fatalf("Resolve/Evaluate allocate %v times per run", got)
	}
}

// FuzzPolicyEvaluate: whatever the input, Evaluate and Resolve never panic, an Allow has an empty Reason, and
// the three decision shapes stay exclusive. Seeds run as part of `go test`.
func FuzzPolicyEvaluate(f *testing.F) {
	f.Add("ops-1", uint8(1), uint8(0), uint8(0), "*", true, false, false, false)
	f.Add(t14Breakout, uint8(3), uint8(2), uint8(1), "ops-*", false, true, true, true)
	f.Add("", uint8(15), uint8(4), uint8(2), "", true, true, true, false)
	f.Add("a~b1-0123456789ab", uint8(8), uint8(1), uint8(0), "*a*", true, true, false, true)
	f.Add("../etc", uint8(0), uint8(9), uint8(9), "\x00", false, false, true, true)
	sources := []PrincipalSource{SourceAnonymous, SourceHostUser, SourcePeerJWT, SourceOIDC, SourceServiceToken, "", "x"}
	f.Fuzz(func(t *testing.T, id string, modeBits, srcIdx, ruleIdx uint8, glob string, presenter, isNew, hp, ua bool) {
		cfg := config.AccessConfig{
			HostProtected: hp,
			UserAuth:      ua,
			Default:       config.AccessDefault{Mode: []string{"open"}},
			Rules: []config.AccessRule{
				{Match: "ops-*", Mode: []string{"password"}, PasswordHash: config.Secret(t14Hash)},
				{Match: "board-*", Mode: []string{"jwt", "oidc"}},
			},
		}
		a, err := NewAccessPolicy(cfg)
		if err != nil {
			t.Fatal(err)
		}
		pol := a.Resolve(id)
		if modeBits != 0 && ruleIdx%2 == 0 { // also exercise hand-built policies
			pol = RoomPolicy{Room: id, Modes: ModeSet(modeBits & 15), RuleIndex: int(ruleIdx), HostProtected: hp, UserAuth: ua}
			if ruleIdx%4 == 0 {
				pol.PasswordHash = config.Secret(t14Hash)
			}
		}
		p := Principal{Source: sources[int(srcIdx)%len(sources)], Presenter: presenter, Rooms: []string{glob}, Subject: "s"}
		if ruleIdx%3 == 0 {
			p.CreateRooms = []string{id, glob}
		}
		pol.AllowCreateForAuthUsers = ruleIdx%5 == 0
		d := Evaluate(p, pol, isNew)
		switch {
		case d.Allow:
			if d.Reason != "" || d.NeedPassword || d.Detail != "" || d.LoginURL != "" || d.PasswordHash.IsSet() {
				t.Fatalf("Allow with residue: %s", d)
			}
		case d.NeedPassword:
			if d.Reason != "" || !d.PasswordHash.IsSet() {
				t.Fatalf("NeedPassword malformed: %s", d)
			}
		default:
			if !d.Reason.Valid() {
				t.Fatalf("denial without a valid reason: %s", d)
			}
		}
		if pol.Room == "" && (d.Allow || d.NeedPassword) {
			t.Fatalf("invalid room admitted: %s", d)
		}
		if mainID, ok := protocol.MainRoomOf(id); ok && pol.Room != mainID && pol.Room != id {
			t.Fatalf("policy for %q is about %q", id, pol.Room)
		}
	})
}

// t14Row is one outcome written by hand from the spec text, not derived from the code.
type t14Row struct {
	ref    string // paragraph the outcome comes from
	name   string
	p      Principal
	modes  []AccessMode
	hp, ua bool
	ac     bool // access.allow_create_for_auth_users
	isNew  bool
	want   string // allow | password | unauthorized | not_allowed
}

// TestPolicySpecTable is a table of outcomes written from the spec paragraphs
// (not from the oracle of TestPolicy): the exhaustive test guards against typos,
// this one guards against a misreading shared by code and oracle.
func TestPolicySpecTable(t *testing.T) {
	anon := Principal{}
	host := Principal{Source: SourceHostUser, Subject: "host:a", Rooms: []string{"*"}}
	hostTeam := Principal{Source: SourceHostUser, Subject: "host:a", Rooms: []string{"team-*"}}
	jwt := Principal{Source: SourcePeerJWT, Subject: "jwt:a", Rooms: []string{"ops-*"}}
	jwtPresenter := Principal{Source: SourcePeerJWT, Subject: "jwt:a", Presenter: true, Rooms: []string{"*"}}
	jwtOther := Principal{Source: SourcePeerJWT, Subject: "jwt:a", Rooms: []string{"board-*"}}
	oidc := Principal{Source: SourceOIDC, Subject: "oidc:i|s"}
	oidcPresenter := Principal{Source: SourceOIDC, Subject: "oidc:i|s", Presenter: true}
	svcIdentity := Principal{Source: SourceServiceToken, Name: "Alice", LockName: true}
	create := func(rooms ...string) Principal { return Principal{CreateRooms: rooms} }
	const (
		m42 = "[01] 4.2 mode table"
		c42 = "[01] 4.2 composition"
		h42 = "[01] 4.2 host_protected / config comment"
		u42 = "[01] 4.2 user_auth / config comment"
		s53 = "[02] 5.3.1 step 5"
		a41 = "[01] 4.1 Principal.Rooms"
		s12 = "[02] 1.4 service tokens (room-bound createRoom)"
	)
	open, pw, j, o := []AccessMode{ModeOpen}, []AccessMode{ModePassword}, []AccessMode{ModeJWT}, []AccessMode{ModeOIDC}
	rows := []t14Row{
		{ref: m42, name: "open: none required", p: anon, modes: open, want: "allow"},
		{ref: m42, name: "password: static room password required", p: anon, modes: pw, want: "password"},
		{ref: m42, name: "jwt: valid peer JWT whose rooms[] matches", p: jwt, modes: j, want: "allow"},
		{ref: m42, name: "jwt: nobody presented a token", p: anon, modes: j, want: "unauthorized"},
		{ref: m42, name: "oidc: OIDC session", p: oidc, modes: o, want: "allow"},
		{ref: m42, name: "oidc: nobody logged in", p: anon, modes: o, want: "unauthorized"},
		{ref: m42, name: "oidc: a peer JWT is not an OIDC session", p: jwt, modes: o, want: "unauthorized"},
		{ref: m42, name: "jwt: an OIDC session is not a peer JWT", p: oidc, modes: j, want: "unauthorized"},
		{ref: m42, name: "any-of oidc,jwt: peer JWT", p: jwt, modes: []AccessMode{ModeOIDC, ModeJWT}, want: "allow"},
		{ref: m42, name: "any-of oidc,jwt: OIDC session", p: oidc, modes: []AccessMode{ModeOIDC, ModeJWT}, want: "allow"},
		{ref: m42, name: "any-of oidc,jwt: neither", p: anon, modes: []AccessMode{ModeOIDC, ModeJWT}, want: "unauthorized"},
		{ref: m42, name: "any-of oidc,password: a guest falls back to the password", p: anon, modes: []AccessMode{ModeOIDC, ModePassword}, want: "password"},
		{ref: m42, name: "any-of oidc,password: OIDC needs no password", p: oidc, modes: []AccessMode{ModeOIDC, ModePassword}, want: "allow"},
		{ref: m42, name: "open wins any-of: no password asked", p: anon, modes: []AccessMode{ModeOpen, ModePassword}, want: "allow"},
		{ref: a41, name: "OIDC has no allow-list: empty Rooms excludes nobody", p: oidc, modes: o, want: "allow"},
		{ref: s53, name: "peer JWT rooms[] mismatch in a jwt room", p: jwtOther, modes: j, want: "not_allowed"},
		{ref: s53, name: "HOST_USERS allowed_rooms mismatch in an open room", p: hostTeam, modes: open, want: "not_allowed"},
		{ref: s53, name: "allowed_rooms mismatch beats the password", p: hostTeam, modes: pw, want: "not_allowed"},
		{ref: h42, name: "host_protected: guest cannot create", p: anon, modes: open, hp: true, isNew: true, want: "unauthorized"},
		{ref: h42, name: "host_protected: guest may join an existing room", p: anon, modes: open, hp: true, want: "allow"},
		{ref: h42, name: "host_protected: host user creates", p: host, modes: open, hp: true, isNew: true, want: "allow"},
		{ref: h42, name: "host_protected: host outside allowed_rooms cannot create", p: hostTeam, modes: open, hp: true, isNew: true, want: "not_allowed"},
		{ref: h42, name: "host_protected: peer JWT with presenter creates", p: jwtPresenter, modes: open, hp: true, isNew: true, want: "allow"},
		{ref: h42, name: "host_protected: peer JWT without presenter does not", p: jwt, modes: open, hp: true, isNew: true, want: "unauthorized"},
		{ref: h42, name: "host_protected: OIDC creates when allow_create_for_auth_users", p: oidc, modes: open, hp: true, ac: true, isNew: true, want: "allow"},
		{ref: h42, name: "host_protected: OIDC does not when the flag is off", p: oidc, modes: open, hp: true, isNew: true, want: "unauthorized"},
		{ref: h42, name: "host_protected: OIDC presenter creates with the flag off", p: oidcPresenter, modes: open, hp: true, isNew: true, want: "allow"},
		{ref: h42, name: "host_protected: OIDC may join an existing room with the flag off", p: oidc, modes: open, hp: true, want: "allow"},
		{ref: s12, name: "createRoom token for this room creates it", p: create(t14Room), modes: open, hp: true, isNew: true, want: "allow"},
		{ref: s12, name: "createRoom token for another room does not", p: create("other"), modes: open, hp: true, isNew: true, want: "unauthorized"},
		{ref: s12, name: "createRoom token is not a glob", p: create("ops-*"), modes: open, hp: true, isNew: true, want: "unauthorized"},
		{ref: s12, name: "identity-only service token does not create", p: svcIdentity, modes: open, hp: true, isNew: true, want: "unauthorized"},
		{ref: s12, name: "createRoom token does not satisfy the oidc mode", p: create(t14Room), modes: o, hp: true, isNew: true, want: "unauthorized"},
		{ref: c42, name: "creation gate runs before the password", p: anon, modes: pw, hp: true, isNew: true, want: "unauthorized"},
		{ref: c42, name: "a host creating a password room is asked the password", p: host, modes: pw, hp: true, isNew: true, want: "password"},
		{ref: u42, name: "user_auth: guest refused on an open room", p: anon, modes: open, ua: true, want: "unauthorized"},
		{ref: u42, name: "user_auth: guest refused on a new room too", p: anon, modes: open, ua: true, isNew: true, want: "unauthorized"},
		{ref: u42, name: "user_auth: host user in", p: host, modes: open, ua: true, want: "allow"},
		{ref: u42, name: "user_auth: peer JWT in", p: jwt, modes: open, ua: true, want: "allow"},
		{ref: u42, name: "user_auth: OIDC in", p: oidc, modes: open, ua: true, want: "allow"},
		{ref: u42, name: "user_auth: a service token is not an identity", p: svcIdentity, modes: open, ua: true, want: "unauthorized"},
		{ref: u42, name: "user_auth: a createRoom token is not an identity", p: create(t14Room), modes: open, ua: true, want: "unauthorized"},
		{ref: u42, name: "user_auth + password: the identity first, then the password", p: anon, modes: pw, ua: true, want: "unauthorized"},
		{ref: u42, name: "user_auth + password: identified user is asked the password", p: oidc, modes: pw, ua: true, want: "password"},
	}
	if len(rows) < 20 {
		t.Fatalf("only %d rows", len(rows))
	}
	for _, r := range rows {
		t.Run(r.name, func(t *testing.T) {
			pol := RoomPolicy{Room: t14Room, Modes: NewModeSet(r.modes...), RuleIndex: -1, HostProtected: r.hp, UserAuth: r.ua,
				AllowCreateForAuthUsers: r.ac, PasswordHash: config.Secret(t14Hash)}
			d := Evaluate(r.p, pol, r.isNew)
			var got string
			switch {
			case d.Allow:
				got = "allow"
			case d.NeedPassword:
				got = "password"
			default:
				got = string(d.Reason)
			}
			if got != r.want {
				t.Fatalf("%s: got %s (%s), want %s", r.ref, got, d, r.want)
			}
		})
	}
}

func TestPolicyResolveCarriesCreationFlag(t *testing.T) {
	for _, ac := range []bool{false, true} {
		cfg := t14Config()
		cfg.AllowCreateForAuthUsers = ac
		cfg.HostProtected = true
		a := t14Build(t, cfg)
		for _, id := range []string{"lobby", t14Room, t14Breakout} {
			pol := a.Resolve(id)
			if pol.AllowCreateForAuthUsers != ac || !pol.HostProtected || pol.UserAuth {
				t.Fatalf("Resolve(%q) = %s, want allow_create_for_auth_users=%t", id, pol, ac)
			}
		}
		oidc := Principal{Source: SourceOIDC, Subject: "oidc:i|s"}
		d := Evaluate(oidc, a.Resolve("lobby"), true)
		if d.Allow != ac {
			t.Fatalf("OIDC creating with allow_create_for_auth_users=%t: %s", ac, d)
		}
	}
}

// TestPolicyEveryRenderingOmitsRuleHashes: a printed AccessPolicy must not show the bcrypt hash of its
// rules (fmt does not call String on unexported fields), in fmt and in both slog handlers.
func TestPolicyEveryRenderingOmitsRuleHashes(t *testing.T) {
	a := t14Build(t, t14Config())
	var js, tx bytes.Buffer
	slog.New(slog.NewJSONHandler(&js, nil)).Info("policy", "policy", a, "value", *a)
	slog.New(slog.NewTextHandler(&tx, nil)).Info("policy", "policy", a, "value", *a, "rule", a.Resolve(t14Room), "decision", Evaluate(Principal{}, a.Resolve(t14Room), false))
	renders := []string{
		fmt.Sprint(a), fmt.Sprintf("%v", a), fmt.Sprintf("%+v", a), fmt.Sprintf("%#v", a),
		fmt.Sprintf("%v", *a), fmt.Sprintf("%+v", *a), fmt.Sprintf("%#v", *a), a.String(),
		fmt.Sprintf("%v", a.rules), fmt.Sprintf("%+v", a.rules), fmt.Sprintf("%#v", a.rules), fmt.Sprintf("%#v", a.rules[1]),
		js.String(), tx.String(),
	}
	for i, s := range renders {
		if strings.Contains(s, t14Hash) || strings.Contains(s, "t14t14") {
			t.Fatalf("rendering %d leaks a hash: %s", i, s)
		}
		if i < 12 && !strings.Contains(s, "rule") && !strings.Contains(s, "ops-*") {
			t.Fatalf("rendering %d lost the rules: %s", i, s)
		}
	}
	if !strings.Contains(tx.String(), "policy.host_protected") {
		t.Fatalf("text handler: %s", tx.String())
	}
}

func t14Env(t *testing.T) []string {
	t.Helper()
	hex := func(n int) string {
		b := make([]byte, n)
		if _, err := rand.Read(b); err != nil {
			t.Fatal(err)
		}
		return hexEncode(b)
	}
	return []string{
		"AEDES_AUTH_SECRET=" + hex(32), "AEDES_TURN_SECRET=" + hex(32), "AEDES_WEBHOOK_SECRET=" + hex(32),
		"AEDES_TEST_AUTH_SECRET=" + hex(32), "AEDES_TEST_OIDC_SECRET=" + hex(16), "AEDES_TEST_TURN_SECRET=" + hex(32),
		"LITELLM_API_KEY=l-" + hex(6), "OPENROUTER_API_KEY=o-" + hex(6),
	}
}

func hexEncode(b []byte) string { return fmt.Sprintf("%x", b) }

// TestPolicyEveryLoadableConfigBuilds: whatever config.Load accepts, NewAccessPolicy builds without error
// (so a valid configuration never fails at startup), over every valid fixture of the config package and
// the example configuration of the image.
func TestPolicyEveryLoadableConfigBuilds(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("..", "config", "testdata", "*.yaml"))
	if err != nil || len(files) < 3 {
		t.Fatalf("config fixtures: %v %v", files, err)
	}
	example := filepath.Join("..", "..", "..", "docker", "config.example.yaml")
	if _, err := os.Stat(example); err == nil {
		files = append(files, example)
	} else {
		t.Logf("example config not present: %v", err)
	}
	for _, f := range files {
		t.Run(filepath.Base(f), func(t *testing.T) {
			cfg, _, err := config.Load(f, t14Env(t))
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			if _, err := NewAccessPolicy(cfg.Access); err != nil {
				t.Fatalf("NewAccessPolicy rejects a configuration Load accepted: %v", err)
			}
		})
	}
}

// TestPolicyLoadRejectsWhatBuildRejects: the converse, for the shapes NewAccessPolicy refuses.
func TestPolicyLoadRejectsWhatBuildRejects(t *testing.T) {
	const hash = "$2y$12$UbpOfFFi2tcx2xB2zIvYXuO7UEJmzauxAu5IBaGOzEl7sl4p0iO0."
	tests := []struct{ name, access string }{
		{"password in default", "default: {mode: [password]}"},
		{"password and open in default", "default: {mode: [open, password]}"},
		{"empty default", "default: {mode: []}"},
		{"unknown mode", "default: {mode: [magic]}"},
		{"question-mark glob", "rules: [{match: 'room-?', mode: [open]}]"},
		{"bracket glob", "rules: [{match: 'room-[ab]', mode: [open]}]"},
		{"backslash glob", "rules: [{match: 'room\\\\x', mode: [open]}]"},
		{"empty match", "rules: [{match: '', mode: [open]}]"},
		{"rule without modes", "rules: [{match: 'a-*'}]"},
		{"password rule without hash", "rules: [{match: 'a-*', mode: [password]}]"},
		{"rule with unknown mode", "rules: [{match: 'a-*', mode: [x]}]"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			file := filepath.Join(t.TempDir(), "c.yaml")
			if err := os.WriteFile(file, []byte("access:\n  "+strings.ReplaceAll(tc.access, "\n", "\n  ")+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, _, err := config.Load(file, t14Env(t)); err == nil {
				t.Fatal("config.Load accepted a configuration NewAccessPolicy refuses")
			}
		})
	}
	// And the accepted shapes build: stars anywhere, a password rule with a hash.
	file := filepath.Join(t.TempDir(), "c.yaml")
	body := "access:\n  rules:\n    - {match: 'a*b*c', mode: [open]}\n    - {match: '*', mode: [password], password_hash: '" + hash + "'}\n"
	if err := os.WriteFile(file, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, _, err := config.Load(file, t14Env(t))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := NewAccessPolicy(cfg.Access); err != nil {
		t.Fatal(err)
	}
}
