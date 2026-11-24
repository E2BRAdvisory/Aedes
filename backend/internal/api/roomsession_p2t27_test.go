package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/turn"
)

// P2-T27: the RoomSession verifier (the room-scoped apiToken with live membership) and its
// hook on GET /api/v1/turn/credentials. Names carry the rs27 prefix.

const (
	rs27Root    = "rs27-root-secret-0123456789abcdef0123456789"
	rs27Room    = "alpha"
	rs27Other   = "bravo"
	rs27Peer    = "0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f"
	rs27Session = "0193a1f2-0000-7b2a-9f00-aaaaaaaaaaaa"
)

// rs27Members is a live membership table the test edits while the server "runs".
type rs27Members struct {
	mu sync.Mutex
	in map[[2]string]bool
}

func (m *rs27Members) set(room, sid string, member bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.in == nil {
		m.in = map[[2]string]bool{}
	}
	m.in[[2]string{room, sid}] = member
}

func (m *rs27Members) IsMember(room, sid string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.in[[2]string{room, sid}]
}

type rs27Env struct {
	t       *testing.T
	now     time.Time
	tokens  *auth.ServiceTokens
	members *rs27Members
	rs      *RoomSession
	h       http.Handler
}

func rs27New(t *testing.T) *rs27Env {
	t.Helper()
	e := &rs27Env{t: t, now: time.Unix(1_700_000_000, 0), members: &rs27Members{}}
	kr, err := auth.NewKeyring(rs27Root)
	if err != nil {
		t.Fatal(err)
	}
	e.tokens, err = auth.NewServiceTokens(kr, auth.WithServiceTokenClock(func() time.Time { return e.now }))
	if err != nil {
		t.Fatal(err)
	}
	e.rs = NewRoomSession(e.tokens, e.members)
	cfg := config.TURNConfig{
		StunURLs: []string{"stun:turn.example.com:3478"},
		TURNURLs: []string{"turn:turn.example.com:3478?transport=udp"},
		Secret:   config.Secret("rs27-turn-secret-0123456789abcdef0123456789"), CredentialTTL: config.Duration(time.Hour),
	}
	ep := &TurnEndpoint{
		ICE:         turn.NewIssuer(func() config.TURNConfig { return cfg }),
		RoomSession: e.rs.PeerFor(auth.ScopeTurn),
		// A valid cookie and a permissive anonymous path: neither may ever rescue a refused Bearer.
		HostSession:   func(*http.Request) bool { return true },
		IcetestPublic: func() bool { return true },
		AnonAllow:     func(*http.Request) bool { return true },
		Now:           func() time.Time { return e.now },
	}
	rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{Enabled: true}, nil)})
	ep.Register(rt)
	e.h = rt.Handler()
	return e
}

// token mints an apiToken for the fixture session; claims may override its fields.
func (e *rs27Env) token(mod func(*auth.APIClaims)) string {
	e.t.Helper()
	c := auth.APIClaims{PeerID: rs27Peer, SessionID: rs27Session, Room: rs27Room, Role: protocol.RoleGuest}
	if mod != nil {
		mod(&c)
	}
	tok, _, err := e.tokens.IssueAPIToken(c)
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

func (e *rs27Env) turn(bearer string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, TurnPath, nil)
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	w := httptest.NewRecorder()
	e.h.ServeHTTP(w, r)
	return w
}

func rs27Code(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var b struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &b); err != nil {
		t.Fatalf("body %q: %v", w.Body, err)
	}
	return b.Code
}

func TestRoomSessionAuthTurnCredentials(t *testing.T) {
	e := rs27New(t)
	e.members.set(rs27Room, rs27Session, true)
	tok := e.token(nil)

	w := e.turn(tok)
	if w.Code != http.StatusOK {
		t.Fatalf("a member's apiToken: %d %s", w.Code, w.Body)
	}
	var cfg protocol.ICEConfig
	if err := json.Unmarshal(w.Body.Bytes(), &cfg); err != nil {
		t.Fatal(err)
	}
	if len(cfg.Servers) != 2 || cfg.Servers[1].Username != turn.Username(e.now.Add(time.Hour), rs27Peer) {
		t.Fatalf("the TURN username must carry the peer id of the token: %+v", cfg.Servers)
	}
	if strings.Contains(w.Body.String(), rs27Session) {
		t.Fatal("the session id leaked into the answer")
	}

	// The peer leaves (or is kicked): the very same, still unexpired token stops working.
	e.members.set(rs27Room, rs27Session, false)
	w = e.turn(tok)
	if w.Code != http.StatusForbidden || rs27Code(t, w) != "room.not_joined" {
		t.Fatalf("a token of a peer that left: %d %s, want 403 room.not_joined", w.Code, w.Body)
	}
	if strings.Contains(w.Body.String(), tok) {
		t.Fatal("the token is echoed in the answer")
	}
}

func TestRoomSessionAuthRefusals(t *testing.T) {
	e := rs27New(t)
	e.members.set(rs27Room, rs27Session, true)
	good := e.token(nil)

	otherRoot, err := auth.NewKeyring("rs27-another-root-secret-0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := auth.NewServiceTokens(otherRoot, auth.WithServiceTokenClock(func() time.Time { return e.now }))
	if err != nil {
		t.Fatal(err)
	}
	foreignTok, _, err := foreign.IssueAPIToken(auth.APIClaims{PeerID: rs27Peer, SessionID: rs27Session, Room: rs27Room, Role: protocol.RoleGuest})
	if err != nil {
		t.Fatal(err)
	}
	// A token of another purpose (a createRoom token) is not an apiToken.
	createRoom, _, err := e.tokens.IssueCreateRoom(rs27Room)
	if err != nil {
		t.Fatal(err)
	}
	flip := func(s string) string { // change the first character of the signature (all six bits count)
		i := strings.LastIndexByte(s, '.') + 1
		b := []byte(s)
		if b[i] == 'A' {
			b[i] = 'B'
		} else {
			b[i] = 'A'
		}
		return string(b)
	}

	for _, tc := range []struct {
		name   string
		token  string
		mutate func()
		status int
		code   string
	}{
		{"tampered signature", flip(good), nil, 401, "auth.unauthorized"},
		{"garbage", "not.a.jwt", nil, 401, "auth.unauthorized"},
		{"signed with another root", foreignTok, nil, 401, "auth.unauthorized"},
		{"token of another purpose", createRoom, nil, 401, "auth.unauthorized"},
		{"token of a room the session is not in", e.token(func(c *auth.APIClaims) { c.Room = rs27Other }), nil, 403, "room.not_joined"},
		{"session of another peer in the room", e.token(func(c *auth.APIClaims) { c.SessionID = "0193a1f2-0000-7b2a-9f00-bbbbbbbbbbbb" }), nil, 403, "room.not_joined"},
		{"scope without turn", e.token(func(c *auth.APIClaims) { c.Scope = []string{auth.ScopeAI} }), nil, 403, "auth.forbidden"},
		// Last: it moves the clock of the verifier past the lifetime of every token above.
		{"expired", good, func() { e.now = e.now.Add(auth.APITokenTTL + auth.JWTLeeway + time.Second) }, 401, "auth.token_expired"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.mutate != nil {
				tc.mutate()
			}
			w := e.turn(tc.token)
			if w.Code != tc.status || rs27Code(t, w) != tc.code {
				t.Fatalf("%d %s, want %d %s", w.Code, w.Body, tc.status, tc.code)
			}
			if tc.status == 401 && w.Header().Get("WWW-Authenticate") == "" {
				t.Error("a 401 must carry WWW-Authenticate")
			}
			if strings.Contains(w.Body.String(), tc.token) && tc.token != "" {
				t.Error("the token is echoed in the answer")
			}
		})
	}
}

// A Bearer header is the whole credential: neither the cookie nor the anonymous path (both
// open in this fixture) is tried when it is refused, and an absent verifier refuses closed.
func TestRoomSessionAuthNeverFallsBack(t *testing.T) {
	e := rs27New(t)
	if w := e.turn("whatever"); w.Code != http.StatusUnauthorized {
		t.Fatalf("a refused Bearer with an open cookie and anonymous path: %d %s", w.Code, w.Body)
	}
	if w := e.turn(""); w.Code != http.StatusOK {
		t.Fatalf("control: the cookie path of this fixture is open: %d", w.Code)
	}
	tok := e.token(nil)
	for name, rs := range map[string]*RoomSession{
		"nil verifier":   NewRoomSession(nil, e.members),
		"nil membership": NewRoomSession(e.tokens, nil),
		"nil receiver":   nil,
	} {
		e.members.set(rs27Room, rs27Session, true)
		_, err := rs.Verify(bearerRequest(tok), auth.ScopeTurn)
		if err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func bearerRequest(tok string) *http.Request {
	r := httptest.NewRequest(http.MethodGet, "/x", nil)
	r.Header.Set("Authorization", "Bearer "+tok)
	return r
}

func TestRoomSessionAuthMiddleware(t *testing.T) {
	e := rs27New(t)
	e.members.set(rs27Room, rs27Session, true)
	var got auth.APIClaims
	var calls int
	h := e.rs.Middleware(auth.ScopeAI)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		got, _ = RoomSessionFrom(r.Context())
		w.WriteHeader(http.StatusNoContent)
	}))
	do := func(tok string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, bearerRequest(tok))
		return w
	}
	if w := do(e.token(nil)); w.Code != http.StatusNoContent || calls != 1 || got.PeerID != rs27Peer || got.Room != rs27Room || got.SessionID != rs27Session {
		t.Fatalf("%d calls=%d claims=%+v", w.Code, calls, got)
	}
	e.members.set(rs27Room, rs27Session, false)
	if w := do(e.token(nil)); w.Code != http.StatusForbidden || calls != 1 {
		t.Fatalf("after leaving: %d calls=%d", w.Code, calls)
	}
	anon := httptest.NewRecorder()
	h.ServeHTTP(anon, httptest.NewRequest(http.MethodGet, "/x", nil))
	if anon.Code != http.StatusUnauthorized || calls != 1 {
		t.Fatalf("no credential: %d calls=%d", anon.Code, calls)
	}
	if _, ok := RoomSessionFrom(httptest.NewRequest(http.MethodGet, "/x", nil).Context()); ok {
		t.Fatal("claims in a context nobody filled")
	}
}

// The hook of TurnEndpoint: a coded refusal keeps its code, anything else is 401.
func TestRoomSessionAuthHookRefusalMapping(t *testing.T) {
	for _, tc := range []struct {
		name   string
		err    error
		status int
		code   string
	}{
		{"not joined", protocol.NewError(protocol.CodeRoomNotJoined, "", "x"), 403, "room.not_joined"},
		{"expired", protocol.NewError(protocol.CodeAuthTokenExpired, "", "x"), 401, "auth.token_expired"},
		{"forbidden", protocol.NewError(protocol.CodeAuthForbidden, "", "x"), 403, "auth.forbidden"},
		{"internal is not forwarded", protocol.NewError(protocol.CodeInternal, "", "secret detail"), 401, "auth.unauthorized"},
		{"unrelated code is not forwarded", protocol.NewError(protocol.CodeRoomFull, "", "x"), 401, "auth.unauthorized"},
		{"plain error", context.Canceled, 401, "auth.unauthorized"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := t15New(t, nil)
			e.ep.RoomSession = func(*http.Request) (string, bool, error) { return "", false, tc.err }
			w := e.get("", "tok")
			if w.Code != tc.status || t15Code(t, w) != tc.code || strings.Contains(w.Body.String(), "secret detail") {
				t.Fatalf("%d %s", w.Code, w.Body)
			}
		})
	}
}
