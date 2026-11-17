package auth

import (
	"log/slog"
	"slices"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// This file is imported by the room domain for the Principal type: it must stay
// free of I/O and of dependencies beyond log/slog and internal/protocol.

// PrincipalSource says how a Principal was established (01 section 4.1).
type PrincipalSource string

// Identity sources.
const (
	SourceAnonymous    PrincipalSource = "anonymous"
	SourceHostUser     PrincipalSource = "host_user"
	SourcePeerJWT      PrincipalSource = "peer_jwt"
	SourceOIDC         PrincipalSource = "oidc"
	SourceServiceToken PrincipalSource = "service_token"
)

// Valid reports whether s is one of the known sources.
func (s PrincipalSource) Valid() bool {
	switch s {
	case SourceAnonymous, SourceHostUser, SourcePeerJWT, SourceOIDC, SourceServiceToken:
		return true
	}
	return false
}

// Principal is the verified identity bound to a connect ticket and, at upgrade,
// to the WebSocket (01 section 4.1). The hub receives only this value, never a
// token. The zero Principal is anonymous with no room allow-list.
type Principal struct {
	// Subject is a stable id: "oidc:<iss>|<sub>", "host:<username>", "jwt:<sub>",
	// empty for anonymous.
	Subject string
	// Name is the display name; it is binding when LockName is set.
	Name string
	// Email is set only when it was verified by the identity provider.
	Email string
	// Presenter marks a pre-authorised presenter for Rooms.
	Presenter bool
	// Rooms is the allow-list of room globs (see MatchRoomGlob). Empty allows
	// no room: the "*" default of host users is applied where they are parsed,
	// not here, so a Principal built without it fails closed.
	Rooms []string
	// Source tells how the identity was established.
	Source PrincipalSource
	// LockName pins Name (OIDC lockUsername parity).
	LockName bool
	// CreateRooms lists the room ids (exact, case-sensitive, never globs) for
	// which a verified createRoom service token was presented. The token is
	// bound to the room it was issued for, but the connect token carries no
	// roomId, so the binding is enforced at the access policy (CanCreateRoom).
	// ONLY the connect-token mint (P1-T20) sets it, after verifying the token's
	// signature, expiry, purpose and room; nothing else may fill it. It is
	// independent of Source: it grants creation of those rooms to any source and
	// nothing else (no identity, no allow-list entry, no access mode).
	CreateRooms []string
}

// IsAnonymous reports whether p carries no verified identity: an empty Subject
// and a Source that is empty or SourceAnonymous. (A service token has an empty
// Subject too but is not anonymous: it grants a capability.)
func (p Principal) IsAnonymous() bool {
	return p.Subject == "" && (p.Source == "" || p.Source == SourceAnonymous)
}

// Clone returns a copy that shares no memory with p. The hub keeps its own copy
// so that nothing outside it can mutate the Rooms backing array.
func (p Principal) Clone() Principal {
	p.Rooms = slices.Clone(p.Rooms)
	p.CreateRooms = slices.Clone(p.CreateRooms)
	return p
}

// AllowsRoom reports whether p may enter the room id. It is true when id is a
// well-formed room id (a non-reserved main id or a breakout id) and at least
// one entry of Rooms matches its main room under MatchRoomGlob, which is
// case-sensitive. The empty and the malformed id are refused whatever Rooms
// holds, so "*" never admits a hostile string.
//
// A breakout sub-room inherits the policy of its main room: the glob is always
// evaluated on protocol.MainRoomOf(id), never on the breakout suffix, so the
// answer for a breakout id equals the answer for its main room whatever the
// shape of the pattern.
func (p Principal) AllowsRoom(id string) bool {
	main, ok := protocol.MainRoomOf(id)
	if !ok {
		return false
	}
	for _, pattern := range p.Rooms {
		if MatchRoomGlob(pattern, main) {
			return true
		}
	}
	return false
}

// MatchRoomGlob reports whether the room id matches the glob pattern.
//
// The only metacharacter is '*', which matches any run of characters, empty
// included, and can appear anywhere ("*", "ops-*", "*-demo", "a*b*c"). Every
// other byte is literal: '?', '[', '\', '.', '+', '(' have no special meaning,
// so a pattern is never interpreted as a regular expression. Matching is
// byte-wise and CASE-SENSITIVE, like room ids themselves: protocol only folds
// case for the reserved-id list, and "Ops-1" and "ops-1" are distinct rooms.
// Consequently the pattern "ops-*" does not match "OPS-1"; whoever needs both
// writes both patterns.
//
// It runs in O(len(pattern)*len(id)) at worst with no allocation and no
// recursion. An empty pattern matches only the empty id. The id is not
// validated here; see Principal.AllowsRoom.
func MatchRoomGlob(pattern, id string) bool {
	p, s := 0, 0
	star, mark := -1, 0 // last '*' seen in pattern, and the id position it currently absorbs up to
	for s < len(id) {
		switch {
		case p < len(pattern) && pattern[p] == '*':
			star, mark = p, s
			p++
		case p < len(pattern) && pattern[p] == id[s]:
			p++
			s++
		case star >= 0:
			mark++
			s = mark
			p = star + 1
		default:
			return false
		}
	}
	for p < len(pattern) && pattern[p] == '*' {
		p++
	}
	return p == len(pattern)
}

// LogValue exposes only the subject and the source to slog: the display name and
// the email are personal data and stay out of the logs, and so are the room
// lists (Rooms, CreateRooms).
func (p Principal) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("subject", p.Subject),
		slog.String("source", string(p.Source)),
	)
}
