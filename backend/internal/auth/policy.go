package auth

import (
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Room access policy (01 section 4.2, 02 section 5.3.1 step 5).
//
// The file has two halves that share nothing at run time:
//
//   - construction (NewAccessPolicy): reads config.AccessConfig once, at start
//     or on a config reload, and fails with an error on anything it cannot
//     enforce exactly. It allocates and may be slow; it never runs in a hub.
//   - evaluation (AccessPolicy.Resolve and Evaluate): pure functions with no I/O,
//     no lock, no goroutine and no allocation that depends on the untrusted room
//     id or on the Principal. They are safe to call from the goroutine of a
//     RoomHub; the compiled AccessPolicy is immutable and can be shared by every
//     hub.
//
// What Evaluate does NOT do: it never verifies a password (the hub parks the join
// and the bcrypt worker pool does, R13), never verifies a token (the Principal
// is already verified), and never looks at the runtime gates (lock, join lock,
// lobby, bans, participant limit, time limit): those are all-of on top of it.
//
// This file imports only the standard library, internal/config and
// internal/protocol.

// AccessMode is one access mode of a room (config values access.*.mode).
type AccessMode string

// Access modes.
const (
	// ModeOpen needs nothing.
	ModeOpen AccessMode = "open"
	// ModePassword needs the static room password of the matching rule.
	ModePassword AccessMode = "password"
	// ModeJWT needs a verified peer JWT (Source peer_jwt) whose rooms[] allows the room.
	ModeJWT AccessMode = "jwt"
	// ModeOIDC needs an OIDC principal (Source oidc).
	ModeOIDC AccessMode = "oidc"
)

// Valid reports whether m is one of the four known modes.
func (m AccessMode) Valid() bool { return m.bit() != 0 }

func (m AccessMode) bit() ModeSet {
	switch m {
	case ModeOpen:
		return modeBitOpen
	case ModePassword:
		return modeBitPassword
	case ModeJWT:
		return modeBitJWT
	case ModeOIDC:
		return modeBitOIDC
	}
	return 0
}

// ModeSet is a set of AccessMode, small enough to copy and to compare without allocating.
type ModeSet uint8

const (
	modeBitOpen ModeSet = 1 << iota
	modeBitPassword
	modeBitJWT
	modeBitOIDC
)

// NewModeSet builds a set from modes. An unknown mode is ignored here:
// NewAccessPolicy rejects it before it gets this far, and the zero set denies.
func NewModeSet(modes ...AccessMode) ModeSet {
	var s ModeSet
	for _, m := range modes {
		s |= m.bit()
	}
	return s
}

// Has reports whether m is in the set.
func (s ModeSet) Has(m AccessMode) bool { b := m.bit(); return b != 0 && s&b == b }

// Modes lists the members in the fixed order open, password, jwt, oidc.
func (s ModeSet) Modes() []AccessMode {
	var out []AccessMode
	for _, m := range [...]AccessMode{ModeOpen, ModePassword, ModeJWT, ModeOIDC} {
		if s.Has(m) {
			out = append(out, m)
		}
	}
	return out
}

// Detail tags of room.denied produced by this file (02 section 5.3.2).
const (
	// DenyDetailLoginRequired tells the client that a login can fix the denial.
	DenyDetailLoginRequired = "login_required"
	// LoginURL is the relative page the client sends the user to. The SPA shell
	// offers the host-user form or, with auth.oidc enabled, the OIDC login (04, /login).
	LoginURL = "/login"
)

// RoomPolicy is the access policy that applies to one room, produced by
// AccessPolicy.Resolve. It is a plain value: nothing in it points into the
// AccessPolicy or the configuration. The zero RoomPolicy is the policy of an
// invalid room id and denies everything (invalid_room).
//
// RoomPolicy carries the static room password hash, so it must not be compared
// with == nor printed whole; String and LogValue leave the hash out.
type RoomPolicy struct {
	// Room is the MAIN room id the policy was resolved for (a breakout id
	// resolves to its parent). Empty means the requested id was not a valid room id.
	Room string
	// Modes is the any-of set of access modes.
	Modes ModeSet
	// RuleIndex is the index of the matching access.rules entry, or -1 when the
	// default applies.
	RuleIndex int
	// PasswordHash is the bcrypt hash of the static room password; set only when
	// Modes has ModePassword.
	PasswordHash config.Secret
	// HostProtected: only an authenticated host may create the room.
	HostProtected bool
	// UserAuth: every join needs a verified identity.
	UserAuth bool
	// AllowCreateForAuthUsers (access.allow_create_for_auth_users): an OIDC
	// principal may create a room under HostProtected. When false only an OIDC
	// principal with the presenter claim may.
	AllowCreateForAuthUsers bool
}

// String describes the policy without the password hash.
func (p RoomPolicy) String() string {
	return fmt.Sprintf("RoomPolicy{room=%q modes=%v rule=%d host_protected=%t user_auth=%t allow_create_for_auth_users=%t}",
		p.Room, p.Modes.Modes(), p.RuleIndex, p.HostProtected, p.UserAuth, p.AllowCreateForAuthUsers)
}

// GoString is the %#v rendering; like String it leaves the password hash out.
func (p RoomPolicy) GoString() string { return p.String() }

// LogValue exposes the shape of the policy to slog, never the password hash.
func (p RoomPolicy) LogValue() slog.Value {
	modes := make([]string, 0, 4)
	for _, m := range p.Modes.Modes() {
		modes = append(modes, string(m))
	}
	return slog.GroupValue(
		slog.String("room", p.Room),
		slog.String("modes", strings.Join(modes, ",")),
		slog.Int("rule", p.RuleIndex),
		slog.Bool("host_protected", p.HostProtected),
		slog.Bool("user_auth", p.UserAuth),
		slog.Bool("allow_create_for_auth_users", p.AllowCreateForAuthUsers),
	)
}

type compiledRule struct {
	pattern string
	modes   ModeSet
	hash    config.Secret
}

// String and GoString keep the hash out of any rendering: fmt does not call
// String on unexported fields, so without them a printed AccessPolicy would
// show the raw hash of its rules.
func (r compiledRule) String() string {
	return fmt.Sprintf("rule{match=%q modes=%v}", r.pattern, r.modes.Modes())
}

// GoString is the %#v rendering.
func (r compiledRule) GoString() string { return r.String() }

// AccessPolicy is the compiled form of config.AccessConfig. It is immutable
// after NewAccessPolicy returns, so one value can serve every hub concurrently;
// a configuration reload builds a new one.
type AccessPolicy struct {
	hostProtected bool
	userAuth      bool
	allowCreate   bool
	defaultModes  ModeSet
	rules         []compiledRule
}

// String describes the policy (flags, default modes, and the pattern and modes
// of each rule) without any password hash.
func (a AccessPolicy) String() string {
	return fmt.Sprintf("AccessPolicy{host_protected=%t user_auth=%t allow_create_for_auth_users=%t default=%v rules=%v}",
		a.hostProtected, a.userAuth, a.allowCreate, a.defaultModes.Modes(), a.rules)
}

// GoString is the %#v rendering; like String it leaves the password hashes out.
func (a AccessPolicy) GoString() string { return a.String() }

// LogValue exposes the shape of the policy to slog, never a password hash.
func (a AccessPolicy) LogValue() slog.Value {
	return slog.GroupValue(
		slog.Bool("host_protected", a.hostProtected),
		slog.Bool("user_auth", a.userAuth),
		slog.Bool("allow_create_for_auth_users", a.allowCreate),
		slog.Int("rules", len(a.rules)),
	)
}

// ErrAccessConfig is wrapped by every NewAccessPolicy error.
var ErrAccessConfig = errors.New("auth: invalid access policy configuration")

// NewAccessPolicy compiles the access section of the configuration. It refuses,
// instead of guessing, whatever it could not enforce exactly:
//
//   - an unknown mode, or an empty mode list;
//   - a rule with an empty match, or one using '?', '[' or '\' (the room glob has
//     the single metacharacter '*': a rule meant as a restriction that silently
//     matched nothing would fall through to a more permissive default);
//   - a rule with the password mode and no password hash;
//   - the password mode in access.default: there is no hash for it, and a
//     room-wide default password is not part of the model (use a rule).
//
// The hash itself is not parsed here (config validation and the bcrypt worker
// do that); it is only carried.
func NewAccessPolicy(cfg config.AccessConfig) (*AccessPolicy, error) {
	def, err := compileModes(cfg.Default.Mode)
	if err != nil {
		return nil, fmt.Errorf("%w: access.default.mode: %w", ErrAccessConfig, err)
	}
	if def.Has(ModePassword) {
		return nil, fmt.Errorf("%w: access.default.mode: the password mode needs a rule with a password_hash", ErrAccessConfig)
	}
	pol := &AccessPolicy{
		hostProtected: cfg.HostProtected,
		userAuth:      cfg.UserAuth,
		allowCreate:   cfg.AllowCreateForAuthUsers,
		defaultModes:  def,
		rules:         make([]compiledRule, 0, len(cfg.Rules)),
	}
	for i, r := range cfg.Rules {
		where := fmt.Sprintf("access.rules[%d]", i)
		if r.Match == "" {
			return nil, fmt.Errorf("%w: %s.match: required", ErrAccessConfig, where)
		}
		if err := config.CheckRoomGlob(r.Match); err != nil {
			return nil, fmt.Errorf("%w: %s.match: %w", ErrAccessConfig, where, err)
		}
		modes, err := compileModes(r.Mode)
		if err != nil {
			return nil, fmt.Errorf("%w: %s.mode: %w", ErrAccessConfig, where, err)
		}
		var hash config.Secret
		if modes.Has(ModePassword) {
			if !r.PasswordHash.IsSet() {
				return nil, fmt.Errorf("%w: %s.password_hash: required for the password mode", ErrAccessConfig, where)
			}
			hash = r.PasswordHash
		}
		pol.rules = append(pol.rules, compiledRule{pattern: r.Match, modes: modes, hash: hash})
	}
	return pol, nil
}

func compileModes(in []string) (ModeSet, error) {
	if len(in) == 0 {
		return 0, errors.New("must not be empty")
	}
	var s ModeSet
	for _, raw := range in {
		m := AccessMode(raw)
		if !m.Valid() {
			return 0, fmt.Errorf("unknown mode %q", raw)
		}
		s |= m.bit()
	}
	return s, nil
}

// Resolve returns the policy of the room id: the first rule whose glob matches
// the MAIN room (MatchRoomGlob, case-sensitive) wins, else the default. A
// breakout room id inherits the policy of its main room because the glob is
// always evaluated on protocol.MainRoomOf(id). An id that is not a valid room id,
// or a nil receiver, yields the zero RoomPolicy, which Evaluate denies.
//
// It is pure and does not allocate: it runs in the hub.
func (a *AccessPolicy) Resolve(roomID string) RoomPolicy {
	if a == nil {
		return RoomPolicy{}
	}
	main, ok := protocol.MainRoomOf(roomID)
	if !ok {
		return RoomPolicy{}
	}
	out := RoomPolicy{
		Room:          main,
		Modes:         a.defaultModes,
		RuleIndex:     -1,
		HostProtected: a.hostProtected,
		UserAuth:      a.userAuth,

		AllowCreateForAuthUsers: a.allowCreate,
	}
	for i := range a.rules {
		if MatchRoomGlob(a.rules[i].pattern, main) {
			out.Modes = a.rules[i].modes
			out.PasswordHash = a.rules[i].hash
			out.RuleIndex = i
			break
		}
	}
	return out
}

// Decision is the outcome of Evaluate.
//
// Exactly one of three shapes holds:
//
//   - Allow: the access policy is satisfied; Reason is empty and NeedPassword is false.
//   - NeedPassword: not allowed yet; the hub parks the join, checks the attempt
//     limiter and has the bcrypt pool compare the room password against
//     PasswordHash (R13); Allow is false and Reason is empty until that verdict.
//   - denied: Allow is false, Reason is set, and Detail/LoginURL qualify it.
//
// PasswordHash is a config.Secret: String, GoString, LogValue and the JSON/YAML
// encoders of the type redact it, and so do String and LogValue of Decision. Do
// not compare Decisions with ==.
type Decision struct {
	Allow        bool
	Reason       protocol.DenyReason
	NeedPassword bool
	PasswordHash config.Secret
	// Detail qualifies Reason on the wire ("login_required"); empty otherwise.
	Detail string
	// LoginURL is the relative login page, set together with Detail login_required.
	LoginURL string
}

// Denied reports whether the decision is a final refusal (not Allow, not NeedPassword).
func (d Decision) Denied() bool { return !d.Allow && !d.NeedPassword }

// Denial returns the room.denied payload of a final refusal; ok is false for Allow
// and NeedPassword (the password flow produces its own room.denied).
func (d Decision) Denial() (denied protocol.RoomDenied, ok bool) {
	if !d.Denied() {
		return protocol.RoomDenied{}, false
	}
	return protocol.RoomDenied{Reason: d.Reason, Detail: d.Detail, LoginURL: d.LoginURL}, true
}

// String describes the decision without the password hash.
func (d Decision) String() string {
	return fmt.Sprintf("Decision{allow=%t reason=%q need_password=%t detail=%q}", d.Allow, d.Reason, d.NeedPassword, d.Detail)
}

// LogValue exposes the shape of the decision to slog, never the password hash.
func (d Decision) LogValue() slog.Value {
	return slog.GroupValue(
		slog.Bool("allow", d.Allow),
		slog.String("reason", string(d.Reason)),
		slog.Bool("need_password", d.NeedPassword),
		slog.String("detail", d.Detail),
	)
}

var (
	allowDecision = Decision{Allow: true}
	notAllowed    = Decision{Reason: protocol.DenyNotAllowed}
	invalidRoom   = Decision{Reason: protocol.DenyInvalidRoom}
	loginRequired = Decision{Reason: protocol.DenyUnauthorized, Detail: DenyDetailLoginRequired, LoginURL: LoginURL}
)

// CanCreateRoom reports whether p may create the room pol describes when
// access.host_protected is on (01 section 4.2). It is true for:
//
//   - a host user;
//   - an OIDC principal, when pol.AllowCreateForAuthUsers is set or p has the
//     presenter claim;
//   - a peer JWT with the presenter claim;
//   - any principal, whatever its Source, whose CreateRooms holds the MAIN room
//     of pol (exact, case-sensitive): the verified createRoom service token is
//     bound to one room, so it creates that room (and its breakouts, which
//     resolve to the main room) and no other.
//
// Anonymous, a non-presenter peer JWT without a createRoom token, and a
// Principal with Source service_token alone (that Source carries the identity
// of an "identity" service token) may not. A zero pol (no room) may not.
//
// This is only the capability; Evaluate also applies the allow-list of the
// source (host_user allowed_rooms, peer_jwt rooms[]) before it.
func CanCreateRoom(p Principal, pol RoomPolicy) bool {
	main, ok := protocol.MainRoomOf(pol.Room)
	if !ok {
		return false
	}
	for _, r := range p.CreateRooms {
		if r == main {
			return true
		}
	}
	switch p.Source {
	case SourceHostUser:
		return true
	case SourceOIDC:
		return pol.AllowCreateForAuthUsers || p.Presenter
	case SourcePeerJWT:
		return p.Presenter
	}
	return false
}

// HasIdentity reports whether p carries a verified identity of the kind
// access.user_auth asks for: a host user, an OIDC principal or a peer JWT. A
// service token grants a capability, not an identity, and an unknown Source is
// treated as anonymous (fail closed).
func HasIdentity(p Principal) bool {
	switch p.Source {
	case SourceHostUser, SourceOIDC, SourcePeerJWT:
		return true
	}
	return false
}

// hasAllowList reports whether the source carries a room allow-list
// (Principal.Rooms): the host user (allowed_rooms) and the peer JWT (rooms[]).
// OIDC and service tokens have none, and an empty Rooms must not exclude them.
func hasAllowList(s PrincipalSource) bool {
	return s == SourceHostUser || s == SourcePeerJWT
}

// satisfies reports whether p meets the non-password mode m.
func satisfies(p Principal, m AccessMode) bool {
	switch m {
	case ModeOpen:
		return true
	case ModeJWT:
		return p.Source == SourcePeerJWT
	case ModeOIDC:
		return p.Source == SourceOIDC
	}
	return false
}

// Evaluate decides whether p may enter the room described by pol. isNew says the
// room does not exist yet, i.e. this join would create it. It runs the checks in
// this order and stops at the first that fails:
//
//  1. pol is the zero policy (invalid room id)   -> deny invalid_room
//  2. allow-list: a host_user or peer_jwt whose Rooms does not match the main
//     room -> deny not_allowed, whatever the modes. The list is a scope on that
//     identity; OIDC and service tokens have no list and are never excluded by it.
//     This is a HARD gate by decision (the literal reading of 02 section 5.3.1
//     step 5, "rooms[]/allowed_rooms mismatch -> not_allowed"): a principal whose
//     allow-list does not cover the room is refused even in an open room, where
//     an anonymous visitor would get in, and even when it knows the room password.
//     CreateRooms is not part of the allow-list and does not lift it.
//  3. host_protected and isNew: CanCreateRoom(p, pol) must hold, else
//     deny unauthorized, detail login_required, loginUrl
//  4. user_auth: p must satisfy HasIdentity, else the same login_required denial
//  5. modes, any-of: open, jwt (peer_jwt) and oidc (oidc) allow when p matches;
//     otherwise, if the password mode is in the set, the result is NeedPassword
//     with the rule's hash (the join is parked, nothing is verified here; a
//     policy with the mode but no hash denies not_allowed); otherwise deny unauthorized, login_required, loginUrl
//
// not_allowed means "this identity is out of scope for this room";
// unauthorized/login_required means "the credential is missing or of a kind this
// room does not accept": logging in (differently) can fix it.
//
// Evaluate is pure: no I/O, no lock, no allocation. The runtime gates (lock, join
// lock, lobby, bans, limits) and the breakout ticket bypass are the caller's.
func Evaluate(p Principal, pol RoomPolicy, isNew bool) Decision {
	if pol.Room == "" {
		return invalidRoom
	}
	if hasAllowList(p.Source) && !p.AllowsRoom(pol.Room) {
		return notAllowed
	}
	if pol.HostProtected && isNew && !CanCreateRoom(p, pol) {
		return loginRequired
	}
	if pol.UserAuth && !HasIdentity(p) {
		return loginRequired
	}
	for _, m := range [...]AccessMode{ModeOpen, ModeJWT, ModeOIDC} {
		if pol.Modes.Has(m) && satisfies(p, m) {
			return allowDecision
		}
	}
	if pol.Modes.Has(ModePassword) {
		if !pol.PasswordHash.IsSet() {
			// A hand-built policy with no hash to check against: nobody can enter by password.
			return notAllowed
		}
		return Decision{NeedPassword: true, PasswordHash: pol.PasswordHash}
	}
	return loginRequired
}
