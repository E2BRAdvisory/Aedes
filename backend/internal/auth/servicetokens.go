package auth

// servicetokens.go holds the purpose tokens of 01 section 4.3 that are not peer
// JWTs: the 2-minute service tokens (createRoom, identity, presenter, R12), the
// breakout ticket (12 h), the room-scoped REST apiToken (15 min) and the
// Mattermost room token (15 min). They all share the HS256 primitives of jwt.go
// (signHS256 / verifyHS256), so the rules of that file apply unchanged: the key
// comes from a constant Purpose of each Issue/Verify method, never from the
// token; typ, aud, iss and exp are mandatory; the clock is injectable.
//
// Each token has its own purpose key AND its own typ AND its own audience (the
// purpose name), three independent barriers against cross-use.
//
// Revocation by jti is the caller's state (the room hub), not kept here: this
// file is pure CPU, has no goroutine, no timer and no memory that grows, and is
// safe to call from the hub goroutine.

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

const (
	// ServiceTokenTTL is the lifetime of the createRoom, identity and presenter tokens.
	ServiceTokenTTL = 2 * time.Minute
	// BreakoutTicketTTL is the lifetime of a breakout ticket.
	BreakoutTicketTTL = 12 * time.Hour
	// APITokenTTL is the lifetime of the room-scoped REST apiToken.
	APITokenTTL = 15 * time.Minute
	// MattermostTokenTTL is the lifetime of the Mattermost secure-join token.
	MattermostTokenTTL = 15 * time.Minute
	// BreakoutReturnWindowMax caps the grace that VerifyBreakoutTicket accepts
	// after exp (the hub uses 10 minutes for the return window).
	BreakoutReturnWindowMax = time.Hour

	// API token scopes.
	ScopeAI   = "ai"
	ScopeGIF  = "gif"
	ScopeTurn = "turn"
)

// Errors of the service-token issuers (verification errors are the ErrJWT*
// sentinels of jwt.go). They never carry a claim value.
var ErrServiceTokenSpec = errors.New("auth: service token: invalid specification")

// ServiceTokens issues and verifies the purpose tokens of this file.
type ServiceTokens struct {
	keyring *Keyring
	now     func() time.Time
}

// ServiceTokenOption customises NewServiceTokens.
type ServiceTokenOption func(*ServiceTokens)

// WithServiceTokenClock replaces time.Now (tests).
func WithServiceTokenClock(now func() time.Time) ServiceTokenOption {
	return func(s *ServiceTokens) {
		if now != nil {
			s.now = now
		}
	}
}

// NewServiceTokens builds the issuer/verifier on kr.
func NewServiceTokens(kr *Keyring, opts ...ServiceTokenOption) (*ServiceTokens, error) {
	if kr == nil {
		return nil, fmt.Errorf("%w: nil keyring", ErrJWTConfig)
	}
	s := &ServiceTokens{keyring: kr, now: time.Now}
	for _, o := range opts {
		o(s)
	}
	return s, nil
}

// --- shared helpers ---------------------------------------------------------

func serviceTokenID() (string, error) {
	b := make([]byte, jwtJTIBytes)
	if _, err := io.ReadFull(rand.Reader, b); err != nil {
		return "", fmt.Errorf("auth: service token: random id: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// registered builds the registered claims of a token of purpose, valid for ttl.
func (s *ServiceTokens) registered(purpose Purpose, sub string, ttl time.Duration, jti string) (jwt.RegisteredClaims, time.Time) {
	iat := s.now().UTC().Truncate(time.Second)
	exp := iat.Add(ttl)
	return jwt.RegisteredClaims{
		Issuer: JWTSelfIssuer, Subject: sub, Audience: jwt.ClaimStrings{purpose.TokenType()},
		ExpiresAt: jwt.NewNumericDate(exp), IssuedAt: jwt.NewNumericDate(iat), ID: jti,
	}, exp
}

func (s *ServiceTokens) verify(purpose Purpose, token string, claims purposeClaims) error {
	return verifyHS256(s.keyring, purpose, token, claims, hsVerifyParams{
		Audience: purpose.TokenType(), Issuer: JWTSelfIssuer, Now: s.now,
	})
}

// issue is the common tail of every Issue method.
//
//aedes:secret-result
func (s *ServiceTokens) issue(purpose Purpose, ttl time.Duration, sub string, claims purposeClaims, set func(jwt.RegisteredClaims)) (string, time.Time, error) {
	jti, err := serviceTokenID()
	if err != nil {
		return "", time.Time{}, err
	}
	reg, exp := s.registered(purpose, sub, ttl, jti)
	set(reg)
	tok, err := signHS256(s.keyring, purpose, claims)
	if err != nil {
		return "", time.Time{}, err
	}
	return tok, exp, nil
}

func validRoomID(room string) bool { return protocol.IsRoomID(room) }

func specErr(what string) error { return fmt.Errorf("%w: %s", ErrServiceTokenSpec, what) }

// --- createRoom / Mattermost (room-bound) -----------------------------------

type roomClaims struct {
	TokenClaims
	Room string `json:"room"`
}

func (s *ServiceTokens) issueRoom(purpose Purpose, ttl time.Duration, room string) (string, time.Time, error) {
	if !protocol.IsMainRoomID(room) {
		return "", time.Time{}, specErr("room")
	}
	c := &roomClaims{Room: room}
	return s.issue(purpose, ttl, "", c, func(r jwt.RegisteredClaims) { c.RegisteredClaims = r })
}

func (s *ServiceTokens) verifyRoom(purpose Purpose, token string) (string, error) {
	var c roomClaims
	if err := s.verify(purpose, token, &c); err != nil {
		return "", err
	}
	if !protocol.IsMainRoomID(c.Room) {
		return "", ErrJWTClaims
	}
	return c.Room, nil
}

// IssueCreateRoom mints the createRoom token for room (2 min, purpose svc-create-room).
//
//aedes:secret-result
func (s *ServiceTokens) IssueCreateRoom(room string) (string, time.Time, error) {
	return s.issueRoom(PurposeSvcCreateRoom, ServiceTokenTTL, room)
}

// VerifyCreateRoom returns the room a createRoom token was issued for. The
// connect-token mint (P1-T20) compares it with the room it grants and fills
// Principal.CreateRooms; nothing else may.
func (s *ServiceTokens) VerifyCreateRoom(token string) (string, error) {
	return s.verifyRoom(PurposeSvcCreateRoom, token)
}

// IssueMattermostRoomToken mints the secure-join token of room (15 min, purpose mattermost).
//
//aedes:secret-result
func (s *ServiceTokens) IssueMattermostRoomToken(room string) (string, time.Time, error) {
	return s.issueRoom(PurposeMattermost, MattermostTokenTTL, room)
}

// VerifyMattermostRoomToken returns the room of a Mattermost join token.
func (s *ServiceTokens) VerifyMattermostRoomToken(token string) (string, error) {
	return s.verifyRoom(PurposeMattermost, token)
}

// --- identity / presenter ---------------------------------------------------

type identityClaims struct {
	TokenClaims
	Name  string `json:"name,omitempty"`
	Email string `json:"email,omitempty"`
	Lock  bool   `json:"lock,omitempty"`
	Src   string `json:"src,omitempty"`
}

type presenterClaims struct {
	TokenClaims
	Room string `json:"room"`
	Name string `json:"name,omitempty"`
}

func checkIdentity(p Principal) (name string, err error) {
	if !validSubject(p.Subject) || (p.Source != "" && !p.Source.Valid()) {
		return "", specErr("principal")
	}
	name = p.Name
	if name == "" {
		return "", nil
	}
	name, nerr := protocol.NormalizeText(name, protocol.TextOpts{Min: 1, Max: protocol.DisplayNameMaxLen})
	if nerr != nil {
		return "", specErr("name")
	}
	return name, nil
}

// IssueIdentity mints the identity token of p (2 min, purpose svc-identity): the
// Subject, verified Name and Email, LockName and Source. Rooms, Presenter and
// CreateRooms are NOT carried: an identity token never widens access.
//
//aedes:secret-result
func (s *ServiceTokens) IssueIdentity(p Principal) (string, time.Time, error) {
	name, err := checkIdentity(p)
	if err != nil {
		return "", time.Time{}, err
	}
	c := &identityClaims{Name: name, Email: p.Email, Lock: p.LockName, Src: string(p.Source)}
	return s.issue(PurposeSvcIdentity, ServiceTokenTTL, p.Subject, c, func(r jwt.RegisteredClaims) { c.RegisteredClaims = r })
}

// VerifyIdentity returns the Principal of an identity token: Subject, Name,
// Email, LockName and Source only (no Rooms, not Presenter, no CreateRooms).
func (s *ServiceTokens) VerifyIdentity(token string) (Principal, error) {
	var c identityClaims
	if err := s.verify(PurposeSvcIdentity, token, &c); err != nil {
		return Principal{}, err
	}
	src := PrincipalSource(c.Src)
	if !validSubject(c.Subject) || (src != "" && !src.Valid()) {
		return Principal{}, ErrJWTClaims
	}
	return Principal{Subject: c.Subject, Name: c.Name, Email: c.Email, Source: src, LockName: c.Lock}, nil
}

// IssuePresenter mints the presenter grant of p for room (2 min, purpose
// svc-presenter). Only Subject and Name of p are used.
// The room may be a main room or a breakout room: a presenter moved to a
// breakout keeps the grant there, and the token is only ever valid for the
// exact room it names.
//
//aedes:secret-result
func (s *ServiceTokens) IssuePresenter(room string, p Principal) (string, time.Time, error) {
	if !validRoomID(room) {
		return "", time.Time{}, specErr("room")
	}
	name, err := checkIdentity(p)
	if err != nil {
		return "", time.Time{}, err
	}
	c := &presenterClaims{Room: room, Name: name}
	return s.issue(PurposeSvcPresenter, ServiceTokenTTL, p.Subject, c, func(r jwt.RegisteredClaims) { c.RegisteredClaims = r })
}

// VerifyPresenter returns the room and the Principal (Subject, Name,
// Presenter=true) of a presenter token. The caller must still compare the room
// with the one being joined.
func (s *ServiceTokens) VerifyPresenter(token string) (string, Principal, error) {
	var c presenterClaims
	if err := s.verify(PurposeSvcPresenter, token, &c); err != nil {
		return "", Principal{}, err
	}
	if !validRoomID(c.Room) || !validSubject(c.Subject) {
		return "", Principal{}, ErrJWTClaims
	}
	return c.Room, Principal{Subject: c.Subject, Name: c.Name, Presenter: true}, nil
}

// --- breakout tickets -------------------------------------------------------

// BreakoutClaims are the claims of a breakout ticket (02 section 5.16): the
// breakout Room, its Main room, the parent session SessionID, the client's UUID
// (clientUuid, the binding), the optional Identity (Principal.Subject the ticket
// is tied to), Presenter and the revocation id JTI. On issue JTI is generated
// when empty; IssueBreakoutTicket returns the claims with JTI and ExpiresAt.
type BreakoutClaims struct {
	Room      string
	Main      string
	SessionID string
	UUID      string
	Identity  string
	Presenter bool
	JTI       string
	// ExpiresAt is set by Issue and Verify; ignored as input.
	ExpiresAt time.Time
	// Expired is set by Verify only, when the ticket was accepted inside the
	// return window after exp.
	Expired bool
}

// BoundTo reports whether uuid is the clientUuid of the ticket (constant time).
func (c BreakoutClaims) BoundTo(uuid string) bool {
	return uuid != "" && subtle.ConstantTimeCompare([]byte(c.UUID), []byte(uuid)) == 1
}

// LogValue exposes room identifiers and the jti, never the uuid or identity.
func (c BreakoutClaims) LogValue() slog.Value {
	return slog.GroupValue(slog.String("room", c.Room), slog.String("main", c.Main), slog.String("sid", c.SessionID), slog.String("jti", c.JTI))
}

// String and GoString keep the uuid out of fmt output.
func (c BreakoutClaims) String() string {
	return fmt.Sprintf("breakout{room=%s main=%s sid=%s jti=%s}", c.Room, c.Main, c.SessionID, c.JTI)
}

// GoString implements fmt.GoStringer.
func (c BreakoutClaims) GoString() string { return "auth." + c.String() }

type breakoutWire struct {
	TokenClaims
	Room      string `json:"room"`
	Main      string `json:"main"`
	SID       string `json:"sid"`
	UUID      string `json:"uuid"`
	Idn       string `json:"idn,omitempty"`
	Presenter bool   `json:"presenter"`
}

func checkBreakout(c BreakoutClaims) bool {
	return validRoomID(c.Room) && protocol.IsMainRoomID(c.Main) && validSubject(c.SessionID) &&
		validSubject(c.UUID) && (c.Identity == "" || validSubject(c.Identity))
}

// IssueBreakoutTicket mints a ticket (12 h, iss "aedes", aud "breakout"). It
// returns the token and the claims as issued (with JTI and ExpiresAt) so the
// parent can record the jti.
//
//aedes:secret-result
func (s *ServiceTokens) IssueBreakoutTicket(c BreakoutClaims) (string, BreakoutClaims, error) {
	if !checkBreakout(c) {
		return "", BreakoutClaims{}, specErr("breakout claims")
	}
	if c.JTI == "" {
		jti, err := serviceTokenID()
		if err != nil {
			return "", BreakoutClaims{}, err
		}
		c.JTI = jti
	} else if !validSubject(c.JTI) {
		return "", BreakoutClaims{}, specErr("jti")
	}
	w := &breakoutWire{Room: c.Room, Main: c.Main, SID: c.SessionID, UUID: c.UUID, Idn: c.Identity, Presenter: c.Presenter}
	reg, exp := s.registered(PurposeBreakout, "", BreakoutTicketTTL, c.JTI)
	w.RegisteredClaims = reg
	tok, err := signHS256(s.keyring, PurposeBreakout, w)
	if err != nil {
		return "", BreakoutClaims{}, err
	}
	c.ExpiresAt, c.Expired = exp, false
	return tok, c, nil
}

// VerifyBreakoutTicket checks signature, typ, aud, iss and exp. It is pure CPU
// and safe on the hub goroutine. returnWindow is the grace after exp inside
// which a validly signed ticket is still returned, with Expired set (the 10 min
// return window of the main-room ticket is the hub's policy: exp itself is never
// extended); 0 means no grace, and it is capped at BreakoutReturnWindowMax.
// Revocation by JTI and the room/sid/uuid/identity bindings are the caller's
// (BoundTo does the uuid one).
func (s *ServiceTokens) VerifyBreakoutTicket(token string, returnWindow time.Duration) (BreakoutClaims, error) {
	returnWindow = min(max(returnWindow, 0), BreakoutReturnWindowMax)
	var w breakoutWire
	err := s.verify(PurposeBreakout, token, &w)
	expired := false
	if errors.Is(err, ErrJWTExpired) && returnWindow > 0 {
		w = breakoutWire{}
		err = verifyHS256(s.keyring, PurposeBreakout, token, &w, hsVerifyParams{
			Audience: PurposeBreakout.TokenType(), Issuer: JWTSelfIssuer,
			Now: func() time.Time { return s.now().Add(-returnWindow) },
		})
		expired = true
	}
	if err != nil {
		return BreakoutClaims{}, err
	}
	c := BreakoutClaims{
		Room: w.Room, Main: w.Main, SessionID: w.SID, UUID: w.UUID, Identity: w.Idn,
		Presenter: w.Presenter, JTI: w.ID, ExpiresAt: w.ExpiresAt.Time, Expired: expired,
	}
	if !checkBreakout(c) || !validSubject(c.JTI) {
		return BreakoutClaims{}, ErrJWTClaims
	}
	return c, nil
}

// --- apiToken ---------------------------------------------------------------

// APIClaims are the claims of the room-scoped REST apiToken (02 section 5.3.2).
// Revocation is a live membership check of SessionID in Room by the caller.
type APIClaims struct {
	PeerID    string // sub
	SessionID string // sid
	Room      string
	Role      protocol.Role
	Scope     []string
	JTI       string
	ExpiresAt time.Time
}

// HasScope reports whether the token grants scope.
func (c APIClaims) HasScope(scope string) bool {
	for _, s := range c.Scope {
		if s == scope {
			return true
		}
	}
	return false
}

type apiWire struct {
	TokenClaims
	SID   string   `json:"sid"`
	Room  string   `json:"room"`
	Role  string   `json:"role"`
	Scope []string `json:"scope"`
}

func validAPIScope(scope []string) bool {
	if len(scope) == 0 || len(scope) > 3 {
		return false
	}
	seen := map[string]bool{}
	for _, s := range scope {
		if (s != ScopeAI && s != ScopeGIF && s != ScopeTurn) || seen[s] {
			return false
		}
		seen[s] = true
	}
	return true
}

func validAPIRole(r protocol.Role) bool {
	return r == protocol.RoleHost || r == protocol.RolePresenter || r == protocol.RoleGuest
}

func checkAPI(c APIClaims) bool {
	return validSubject(c.PeerID) && validSubject(c.SessionID) && validRoomID(c.Room) && validAPIRole(c.Role) && validAPIScope(c.Scope)
}

// IssueAPIToken mints the apiToken (15 min, purpose api). An empty Scope means
// all of ai, gif, turn; JTI is generated when empty. It returns the claims as
// issued (JTI, ExpiresAt).
//
//aedes:secret-result
func (s *ServiceTokens) IssueAPIToken(c APIClaims) (string, APIClaims, error) {
	if len(c.Scope) == 0 {
		c.Scope = []string{ScopeAI, ScopeGIF, ScopeTurn}
	} else {
		c.Scope = append([]string(nil), c.Scope...)
	}
	if !checkAPI(c) {
		return "", APIClaims{}, specErr("api claims")
	}
	if c.JTI == "" {
		jti, err := serviceTokenID()
		if err != nil {
			return "", APIClaims{}, err
		}
		c.JTI = jti
	} else if !validSubject(c.JTI) {
		return "", APIClaims{}, specErr("jti")
	}
	w := &apiWire{SID: c.SessionID, Room: c.Room, Role: string(c.Role), Scope: c.Scope}
	reg, exp := s.registered(PurposeAPI, c.PeerID, APITokenTTL, c.JTI)
	w.RegisteredClaims = reg
	tok, err := signHS256(s.keyring, PurposeAPI, w)
	if err != nil {
		return "", APIClaims{}, err
	}
	c.ExpiresAt = exp
	return tok, c, nil
}

// VerifyAPIToken checks an apiToken. The caller must still check live
// membership of SessionID in Room (RoomManager.IsMember) on every use.
func (s *ServiceTokens) VerifyAPIToken(token string) (APIClaims, error) {
	var w apiWire
	if err := s.verify(PurposeAPI, token, &w); err != nil {
		return APIClaims{}, err
	}
	c := APIClaims{
		PeerID: w.Subject, SessionID: w.SID, Room: w.Room, Role: protocol.Role(w.Role),
		Scope: w.Scope, JTI: w.ID, ExpiresAt: w.ExpiresAt.Time,
	}
	if !checkAPI(c) || !validSubject(c.JTI) {
		return APIClaims{}, ErrJWTClaims
	}
	return c, nil
}
