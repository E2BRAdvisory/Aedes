package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

const t20Root = "t20-root-secret-0123456789abcdef0123456789"

type t20Minted struct {
	id auth.ConnectIdentity
	ip netip.Addr
}

type t20Minter struct {
	mu       sync.Mutex
	got      []t20Minted
	err      error
	exp      time.Time
	next     string
	reserved int
	released int
}

type t20Hold struct {
	m    *t20Minter
	ip   netip.Addr
	done bool
}

func (m *t20Minter) Reserve(ip netip.Addr) (TicketReservation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err != nil {
		return nil, m.err
	}
	m.reserved++
	return &t20Hold{m: m, ip: ip}, nil
}

func (h *t20Hold) Commit(id auth.ConnectIdentity) (string, time.Time) {
	h.m.mu.Lock()
	defer h.m.mu.Unlock()
	h.done = true
	h.m.got = append(h.m.got, t20Minted{id.Clone(), h.ip})
	return h.m.next, h.m.exp
}

func (h *t20Hold) Release() {
	h.m.mu.Lock()
	defer h.m.mu.Unlock()
	if !h.done {
		h.done = true
		h.m.released++
	}
}

func (m *t20Minter) count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.got)
}

type t20Grants map[string]string

func (g t20Grants) Consume(v string) (string, bool) {
	room, ok := g[v]
	delete(g, v)
	return room, ok
}

type t20Env struct {
	ep     *ConnectTokenEndpoint
	mint   *t20Minter
	h      http.Handler
	jwt    *auth.PeerJWT
	svc    *auth.ServiceTokens
	logs   *bytes.Buffer
	grants t20Grants
	calls  int
}

const t20Ticket = "3ywM9RkKy1vZpPw7gmZ_tEXfFTh9ejECvcZs9zbTBg0"

func t20New(t *testing.T, mut ...func(*t20Env)) *t20Env {
	t.Helper()
	kr, err := auth.NewKeyring(config.Secret(t20Root))
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.AuthConfig{
		JWT:   config.JWTConfig{Audience: "aedes", TTL: config.Duration(time.Hour)},
		Token: config.TokenConfig{MaxTTL: config.Duration(7 * 24 * time.Hour)},
	}
	pj, err := auth.NewPeerJWT(cfg, kr, auth.WithJWTLogger(slog.New(slog.DiscardHandler)))
	if err != nil {
		t.Fatal(err)
	}
	st, err := auth.NewServiceTokens(kr)
	if err != nil {
		t.Fatal(err)
	}
	e := &t20Env{
		mint:   &t20Minter{exp: time.UnixMilli(1_794_823_260_000), next: t20Ticket},
		jwt:    pj,
		svc:    st,
		logs:   &bytes.Buffer{},
		grants: t20Grants{},
	}
	e.ep = &ConnectTokenEndpoint{
		Tickets:    e.mint,
		PeerJWT:    pj,
		Service:    st,
		JoinGrants: e.grants,
		ClientIP:   func(*http.Request) (netip.Addr, bool) { return netip.MustParseAddr("203.0.113.7"), true },
		Logger:     slog.New(slog.NewTextHandler(e.logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	}
	for _, m := range mut {
		m(e)
	}
	rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{Enabled: true}, nil)})
	e.ep.Register(rt, func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { e.calls++; next.ServeHTTP(w, r) })
	})
	e.h = rt.Handler()
	return e
}

func (e *t20Env) post(body string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
	var r *http.Request
	if body == "" {
		r = httptest.NewRequest(http.MethodPost, ConnectTokenPath, nil)
	} else {
		r = httptest.NewRequest(http.MethodPost, ConnectTokenPath, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
	}
	for _, m := range mod {
		m(r)
	}
	w := httptest.NewRecorder()
	e.h.ServeHTTP(w, r)
	return w
}

func t20Code(t *testing.T, w *httptest.ResponseRecorder) (protocol.ErrorCode, string) {
	t.Helper()
	var b struct {
		Code    protocol.ErrorCode `json:"code"`
		Details struct {
			Field string `json:"field"`
		} `json:"details"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &b); err != nil {
		t.Fatalf("body %q: %v", w.Body.String(), err)
	}
	return b.Code, b.Details.Field
}

func (e *t20Env) peerToken(t *testing.T, spec auth.PeerTokenSpec) string {
	t.Helper()
	if spec.AllowedRooms == nil {
		spec.AllowedRooms = []string{"*"}
	}
	tok, _, err := e.jwt.Issue(spec)
	if err != nil {
		t.Fatal(err)
	}
	return tok
}

func t20JSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func (e *t20Env) lastIdentity(t *testing.T) auth.ConnectIdentity {
	t.Helper()
	e.mint.mu.Lock()
	defer e.mint.mu.Unlock()
	if len(e.mint.got) == 0 {
		t.Fatal("no ticket minted")
	}
	return e.mint.got[len(e.mint.got)-1].id
}

func TestConnectTokenAnonymous(t *testing.T) {
	for name, body := range map[string]string{"empty body": "", "empty object": "{}", "null fields": `{"peerToken":null,"serviceTokens":null}`} {
		t.Run(name, func(t *testing.T) {
			e := t20New(t)
			w := e.post(body)
			if w.Code != 200 {
				t.Fatalf("status %d: %s", w.Code, w.Body)
			}
			id := e.lastIdentity(t)
			if !id.Principal.IsAnonymous() || id.Principal.Source != auth.SourceAnonymous || id.PresenterRoom != "" || id.JoinGrantRoom != "" || len(id.Principal.CreateRooms) != 0 {
				t.Fatalf("identity %+v", id)
			}
			if e.mint.got[0].ip != netip.MustParseAddr("203.0.113.7") {
				t.Fatalf("ip %v", e.mint.got[0].ip)
			}
		})
	}
}

// TestTicket checks the shape of the answer: the minter's ticket and expiry, "/ws", nothing else.
func TestTicket(t *testing.T) {
	e := t20New(t)
	w := e.post("{}")
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || !strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("status %d headers %v", w.Code, w.Header())
	}
	var raw map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	if len(raw) != 3 || raw["ticket"] != t20Ticket || raw["url"] != "/ws" || raw["expiresAt"] != float64(1_794_823_260_000) {
		t.Fatalf("body %v", raw)
	}
	if w.Header().Get("Set-Cookie") != "" {
		t.Fatal("cookie set without a grant")
	}
}

func TestConnectTokenPeerJWT(t *testing.T) {
	e := t20New(t)
	tok := e.peerToken(t, auth.PeerTokenSpec{Subject: "alice", Name: "Alice", Presenter: true, Rooms: []string{"ops-*"}})
	w := e.post(t20JSON(map[string]any{"peerToken": tok}))
	if w.Code != 200 {
		t.Fatalf("status %d: %s", w.Code, w.Body)
	}
	p := e.lastIdentity(t).Principal
	if p.Subject != "jwt:alice" || p.Source != auth.SourcePeerJWT || !p.Presenter || len(p.Rooms) != 1 || p.Rooms[0] != "ops-*" || len(p.CreateRooms) != 0 {
		t.Fatalf("principal %+v", p)
	}
}

func TestConnectTokenInvalidCredentialNeverFallsBack(t *testing.T) {
	e := t20New(t)
	old := t20OldIssuer(t)
	expired, _, err := old.Issue(auth.PeerTokenSpec{Subject: "alice", AllowedRooms: []string{"*"}})
	if err != nil {
		t.Fatal(err)
	}
	good := e.peerToken(t, auth.PeerTokenSpec{Subject: "alice"})
	ident, _, _ := e.svc.IssueIdentity(auth.Principal{Subject: "oidc:i|1", Name: "A", Source: auth.SourceOIDC})
	cr, _, _ := e.svc.IssueCreateRoom("room-a")
	cases := []struct {
		name  string
		body  string
		code  protocol.ErrorCode
		field string
	}{
		{"garbage peer token", `{"peerToken":"abc.def.ghi"}`, protocol.CodeAuthUnauthorized, "peerToken"},
		{"expired peer token", t20JSON(map[string]any{"peerToken": expired}), protocol.CodeAuthTokenExpired, "peerToken"},
		{"service token as peer token", t20JSON(map[string]any{"peerToken": ident}), protocol.CodeAuthUnauthorized, "peerToken"},
		{"peer token as createRoom", t20JSON(map[string]any{"serviceTokens": map[string]string{"createRoom": good}}), protocol.CodeAuthUnauthorized, "serviceTokens.createRoom"},
		{"identity token as createRoom", t20JSON(map[string]any{"serviceTokens": map[string]string{"createRoom": ident}}), protocol.CodeAuthUnauthorized, "serviceTokens.createRoom"},
		{"createRoom token as identity", t20JSON(map[string]any{"serviceTokens": map[string]string{"identity": cr}}), protocol.CodeAuthUnauthorized, "serviceTokens.identity"},
		{"createRoom token as presenter", t20JSON(map[string]any{"serviceTokens": map[string]string{"presenter": cr}}), protocol.CodeAuthUnauthorized, "serviceTokens.presenter"},
		{"valid peer token + bad presenter", t20JSON(map[string]any{"peerToken": good, "serviceTokens": map[string]string{"presenter": "x.y.z"}}), protocol.CodeAuthUnauthorized, "serviceTokens.presenter"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := e.mint.count()
			w := e.post(tc.body)
			if w.Code != 401 {
				t.Fatalf("status %d: %s", w.Code, w.Body)
			}
			if code, field := t20Code(t, w); code != tc.code || field != tc.field {
				t.Fatalf("code %s field %s, want %s %s", code, field, tc.code, tc.field)
			}
			if e.mint.count() != before {
				t.Fatal("a ticket was minted for an invalid credential")
			}
			if w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("no-store missing on error")
			}
		})
	}
}

func t20OldIssuer(t *testing.T) *auth.PeerJWT {
	t.Helper()
	kr, _ := auth.NewKeyring(config.Secret(t20Root))
	past := time.Now().Add(-3 * time.Hour)
	p, err := auth.NewPeerJWT(config.AuthConfig{
		JWT:   config.JWTConfig{Audience: "aedes", TTL: config.Duration(time.Hour)},
		Token: config.TokenConfig{MaxTTL: config.Duration(7 * 24 * time.Hour)},
	}, kr, auth.WithJWTClock(func() time.Time { return past }), auth.WithJWTLogger(slog.New(slog.DiscardHandler)))
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestConnectTokenNoAuthorizationHeaderNoURLToken(t *testing.T) {
	e := t20New(t)
	tok := e.peerToken(t, auth.PeerTokenSpec{Subject: "alice"})
	w := e.post("{}", func(r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+tok)
		r.URL.RawQuery = "token=" + tok + "&peerToken=" + tok
	})
	if w.Code != 200 {
		t.Fatalf("status %d", w.Code)
	}
	if id := e.lastIdentity(t); !id.Principal.IsAnonymous() {
		t.Fatalf("the peer JWT was read from the header or the URL: %+v", id.Principal)
	}
	// A bad Authorization header is not looked at either.
	if w := e.post("{}", func(r *http.Request) { r.Header.Set("Authorization", "Bearer garbage") }); w.Code != 200 {
		t.Fatalf("status %d", w.Code)
	}
}

func TestConnectTokenSession(t *testing.T) {
	host := auth.Principal{Subject: "host:alice", Name: "Alice", Source: auth.SourceHostUser, Rooms: []string{"*"}, CreateRooms: []string{"smuggled"}}
	var have = true
	e := t20New(t, func(e *t20Env) {
		e.ep.HostSession = func(http.ResponseWriter, *http.Request) (auth.Principal, bool) { return host, have }
	})
	if w := e.post(""); w.Code != 200 {
		t.Fatalf("status %d", w.Code)
	}
	p := e.lastIdentity(t).Principal
	if p.Subject != "host:alice" || p.Source != auth.SourceHostUser || len(p.CreateRooms) != 0 {
		t.Fatalf("principal %+v (CreateRooms must come only from a createRoom token)", p)
	}
	host.Rooms[0] = "mutated" // the stored identity is a copy
	if e.lastIdentity(t).Principal.Rooms[0] != "*" {
		t.Fatal("identity shares memory with the session principal")
	}

	// Session wins over a valid peer token, but an invalid one is still refused.
	good := e.peerToken(t, auth.PeerTokenSpec{Subject: "bob"})
	if w := e.post(t20JSON(map[string]any{"peerToken": good})); w.Code != 200 {
		t.Fatalf("status %d", w.Code)
	}
	if got := e.lastIdentity(t).Principal.Subject; got != "host:alice" {
		t.Fatalf("subject %s: the session must win", got)
	}
	if w := e.post(`{"peerToken":"bad.bad.bad"}`); w.Code != 401 {
		t.Fatalf("invalid peer token with a session: %d", w.Code)
	}

	// No session: the peer token applies.
	have = false
	e.post(t20JSON(map[string]any{"peerToken": good}))
	if got := e.lastIdentity(t).Principal.Subject; got != "jwt:bob" {
		t.Fatalf("subject %s", got)
	}

	// A session hook returning a principal of the wrong kind is refused.
	have = true
	host = auth.Principal{Subject: "jwt:x", Source: auth.SourcePeerJWT}
	if w := e.post(""); w.Code != 401 {
		t.Fatalf("status %d", w.Code)
	}
	host = auth.Principal{Source: auth.SourceHostUser}
	if w := e.post(""); w.Code != 401 {
		t.Fatalf("status %d", w.Code)
	}
}

func TestConnectTokenServiceTokens(t *testing.T) {
	e := t20New(t)
	oidc := auth.Principal{Subject: "oidc:https://idp|42", Name: "Olive", Email: "o@example.com", Source: auth.SourceOIDC, LockName: true}
	ident, _, _ := e.svc.IssueIdentity(oidc)
	pres, _, _ := e.svc.IssuePresenter("room-a", auth.Principal{Subject: oidc.Subject, Name: "Olive"})
	presOther, _, _ := e.svc.IssuePresenter("room-a", auth.Principal{Subject: "oidc:https://idp|99"})
	create, _, _ := e.svc.IssueCreateRoom("room-a")
	identOther, _, _ := e.svc.IssueIdentity(auth.Principal{Subject: "oidc:https://idp|99", Name: "Other", Source: auth.SourceOIDC})
	svcOnly, _, _ := e.svc.IssueIdentity(auth.Principal{Subject: "svc:x", Name: "X"})

	tokens := func(m map[string]string) string { return t20JSON(map[string]any{"serviceTokens": m}) }

	t.Run("identity adopted by an anonymous base", func(t *testing.T) {
		if w := e.post(tokens(map[string]string{"identity": ident})); w.Code != 200 {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		p := e.lastIdentity(t).Principal
		if p.Subject != oidc.Subject || p.Name != "Olive" || !p.LockName || p.Source != auth.SourceOIDC || p.Email != "o@example.com" || len(p.Rooms) != 0 {
			t.Fatalf("%+v", p)
		}
	})
	t.Run("identity without source becomes service_token", func(t *testing.T) {
		if w := e.post(tokens(map[string]string{"identity": svcOnly})); w.Code != 200 {
			t.Fatal(w.Body)
		}
		if p := e.lastIdentity(t).Principal; p.Source != auth.SourceServiceToken || p.Subject != "svc:x" {
			t.Fatalf("%+v", p)
		}
	})
	t.Run("presenter token is room-bound and not a global presenter flag", func(t *testing.T) {
		if w := e.post(tokens(map[string]string{"presenter": pres})); w.Code != 200 {
			t.Fatal(w.Body)
		}
		id := e.lastIdentity(t)
		if id.PresenterRoom != "room-a" || id.Principal.Presenter || !id.Principal.IsAnonymous() {
			t.Fatalf("%+v", id)
		}
	})
	t.Run("createRoom token fills CreateRooms", func(t *testing.T) {
		if w := e.post(tokens(map[string]string{"createRoom": create})); w.Code != 200 {
			t.Fatal(w.Body)
		}
		if got := e.lastIdentity(t).Principal.CreateRooms; len(got) != 1 || got[0] != "room-a" {
			t.Fatalf("%v", got)
		}
	})
	t.Run("all three together", func(t *testing.T) {
		if w := e.post(tokens(map[string]string{"identity": ident, "presenter": pres, "createRoom": create})); w.Code != 200 {
			t.Fatal(w.Body)
		}
		id := e.lastIdentity(t)
		if id.Principal.Subject != oidc.Subject || id.PresenterRoom != "room-a" || id.Principal.CreateRooms[0] != "room-a" {
			t.Fatalf("%+v", id)
		}
	})
	t.Run("presenter of another identity is refused", func(t *testing.T) {
		w := e.post(tokens(map[string]string{"identity": ident, "presenter": presOther}))
		if w.Code != 401 {
			t.Fatalf("%d", w.Code)
		}
	})
	t.Run("identity of another subject than the peer JWT is refused", func(t *testing.T) {
		jt := e.peerToken(t, auth.PeerTokenSpec{Subject: "alice"})
		w := e.post(t20JSON(map[string]any{"peerToken": jt, "serviceTokens": map[string]string{"identity": identOther}}))
		if w.Code != 401 {
			t.Fatalf("%d", w.Code)
		}
	})
	t.Run("identity merges into a session of the same subject", func(t *testing.T) {
		e2 := t20New(t, func(e *t20Env) {
			e.ep.HostSession = func(http.ResponseWriter, *http.Request) (auth.Principal, bool) {
				return auth.Principal{Subject: oidc.Subject, Name: "Session Name", Source: auth.SourceOIDC}, true
			}
		})
		if w := e2.post(tokens(map[string]string{"identity": ident})); w.Code != 200 {
			t.Fatal(w.Body)
		}
		if p := e2.lastIdentity(t).Principal; p.Name != "Olive" || !p.LockName || p.Source != auth.SourceOIDC {
			t.Fatalf("%+v", p)
		}
		if w := e2.post(tokens(map[string]string{"identity": identOther})); w.Code != 401 {
			t.Fatalf("other subject over a session: %d", w.Code)
		}
	})
}

func TestConnectTokenFailClosedHooks(t *testing.T) {
	e := t20New(t, func(e *t20Env) { e.ep.PeerJWT, e.ep.Service, e.ep.JoinGrants = nil, nil, nil })
	for _, body := range []string{
		`{"peerToken":"a.b.c"}`,
		`{"serviceTokens":{"identity":"a.b.c"}}`,
		`{"serviceTokens":{"presenter":"a.b.c"}}`,
		`{"serviceTokens":{"createRoom":"a.b.c"}}`,
	} {
		if w := e.post(body); w.Code != 401 {
			t.Fatalf("%s -> %d", body, w.Code)
		}
	}
	w := e.post("{}", func(r *http.Request) { r.AddCookie(&http.Cookie{Name: JoinGrantCookie, Value: "g"}) })
	if w.Code != 401 || !strings.Contains(w.Header().Get("Set-Cookie"), "Max-Age=0") {
		t.Fatalf("grant without consumer: %d %v", w.Code, w.Header())
	}
	if e.mint.count() != 0 {
		t.Fatal("minted")
	}
}

func TestConnectTokenBodyValidation(t *testing.T) {
	long := strings.Repeat("a", 4097)
	cases := []struct {
		name, body string
		ctype      string
		status     int
		code       protocol.ErrorCode
	}{
		{"unknown field", `{"roomId":"x"}`, "application/json", 400, protocol.CodeAPIBadRequest},
		{"unknown service field", `{"serviceTokens":{"x":"y"}}`, "application/json", 400, protocol.CodeAPIBadRequest},
		{"empty peer token", `{"peerToken":""}`, "application/json", 400, protocol.CodeAPIBadRequest},
		{"oversize peer token", t20JSON(map[string]any{"peerToken": long}), "application/json", 400, protocol.CodeAPIBadRequest},
		{"oversize service token", t20JSON(map[string]any{"serviceTokens": map[string]string{"identity": strings.Repeat("a", 2049)}}), "application/json", 400, protocol.CodeAPIBadRequest},
		{"wrong type", `{"peerToken":5}`, "application/json", 400, protocol.CodeAPIBadRequest},
		{"trailing data", `{} {}`, "application/json", 400, protocol.CodeAPIBadRequest},
		{"huge body", `{"peerToken":"` + strings.Repeat("a", 20<<10) + `"}`, "application/json", 413, protocol.CodeAPIPayloadTooLarge},
		{"form content type", `peerToken=x`, "application/x-www-form-urlencoded", 415, protocol.CodeAPIUnsupportedMediaType},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := t20New(t)
			w := e.post(tc.body, func(r *http.Request) { r.Header.Set("Content-Type", tc.ctype) })
			if w.Code != tc.status {
				t.Fatalf("status %d: %s", w.Code, w.Body)
			}
			if code, _ := t20Code(t, w); code != tc.code {
				t.Fatalf("code %s", code)
			}
			if e.mint.count() != 0 {
				t.Fatal("minted")
			}
		})
	}
}

func TestConnectTokenMethod(t *testing.T) {
	e := t20New(t)
	r := httptest.NewRequest(http.MethodGet, ConnectTokenPath, nil)
	w := httptest.NewRecorder()
	e.h.ServeHTTP(w, r)
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET -> %d", w.Code)
	}
}

func TestConnectTokenJoinGrant(t *testing.T) {
	grant := func(v string) func(*http.Request) {
		return func(r *http.Request) { r.AddCookie(&http.Cookie{Name: JoinGrantCookie, Value: v}) }
	}
	t.Run("consumed once and cleared", func(t *testing.T) {
		e := t20New(t)
		e.grants["g1"] = "room-m"
		w := e.post("{}", grant("g1"))
		if w.Code != 200 {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		if e.lastIdentity(t).JoinGrantRoom != "room-m" {
			t.Fatalf("%+v", e.lastIdentity(t))
		}
		sc := w.Header().Get("Set-Cookie")
		for _, want := range []string{JoinGrantCookie + "=;", "Path=/api/v1/session", "Max-Age=0", "HttpOnly", "Secure", "SameSite=Lax"} {
			if !strings.Contains(sc, want) {
				t.Fatalf("Set-Cookie %q lacks %q", sc, want)
			}
		}
		if w := e.post("{}", grant("g1")); w.Code != 401 {
			t.Fatalf("replayed grant: %d", w.Code)
		}
	})
	t.Run("invalid grant is refused and cleared", func(t *testing.T) {
		e := t20New(t)
		w := e.post("{}", grant("nope"))
		if w.Code != 401 || !strings.Contains(w.Header().Get("Set-Cookie"), "Max-Age=0") {
			t.Fatalf("%d %v", w.Code, w.Header())
		}
		if code, field := t20Code(t, w); code != protocol.CodeAuthUnauthorized || field != "aedes_join_grant" {
			t.Fatalf("%s %s", code, field)
		}
		w = e.post("{}", grant(""))
		if w.Code != 401 {
			t.Fatalf("empty grant value: %d", w.Code)
		}
	})
	t.Run("a grant for a malformed room is refused", func(t *testing.T) {
		e := t20New(t)
		e.grants["g"] = "NOT A ROOM!!"
		if w := e.post("{}", grant("g")); w.Code != 401 {
			t.Fatalf("%d", w.Code)
		}
	})
	t.Run("not burned when the mint cannot reserve", func(t *testing.T) {
		for name, merr := range map[string]error{
			"busy": &protocol.CodedError{Code: protocol.CodeServerBusy, Message: "full", RetryAfterMs: 1000},
			"rand": errors.New("rand failed"),
		} {
			e := t20New(t)
			e.mint.err = merr
			e.grants["g"] = "room-m"
			w := e.post("{}", grant("g"))
			if w.Code != 503 && w.Code != 500 {
				t.Fatalf("%s: status %d", name, w.Code)
			}
			if name == "busy" {
				if code, _ := t20Code(t, w); code != protocol.CodeServerBusy {
					t.Fatalf("code %s", code)
				}
			}
			if _, ok := e.grants["g"]; !ok {
				t.Fatalf("%s: the grant was burned by a failed mint", name)
			}
			if w.Header().Get("Set-Cookie") != "" {
				t.Fatalf("%s: the grant cookie was cleared: %v", name, w.Header())
			}
			e.mint.err = nil // the retry still has the grant
			if w := e.post("{}", grant("g")); w.Code != 200 || e.lastIdentity(t).JoinGrantRoom != "room-m" {
				t.Fatalf("%s: retry %d", name, w.Code)
			}
		}
	})
	t.Run("invalid grant releases the reservation", func(t *testing.T) {
		e := t20New(t)
		if w := e.post("{}", grant("nope")); w.Code != 401 {
			t.Fatalf("%d", w.Code)
		}
		if e.mint.reserved != 1 || e.mint.released != 1 || e.mint.count() != 0 {
			t.Fatalf("reserved %d released %d committed %d", e.mint.reserved, e.mint.released, e.mint.count())
		}
	})
	t.Run("not burned by a request refused for another reason", func(t *testing.T) {
		e := t20New(t)
		e.grants["g"] = "room-m"
		if w := e.post(`{"peerToken":"bad.bad.bad"}`, grant("g")); w.Code != 401 {
			t.Fatalf("%d", w.Code)
		}
		if _, ok := e.grants["g"]; !ok {
			t.Fatal("the grant was consumed by a refused request")
		}
	})
}

func TestConnectTokenDrainingAndBusy(t *testing.T) {
	e := t20New(t, func(e *t20Env) { e.ep.Draining = func() bool { return true } })
	w := e.post("{}")
	if w.Code != 503 || w.Header().Get("Retry-After") != "2" {
		t.Fatalf("%d %v", w.Code, w.Header())
	}
	if code, _ := t20Code(t, w); code != protocol.CodeServerShuttingDown || e.mint.count() != 0 {
		t.Fatalf("code %s", code)
	}

	busy := t20New(t)
	busy.mint.err = &protocol.CodedError{Code: protocol.CodeServerBusy, Message: "full", RetryAfterMs: 1000}
	w = busy.post("{}")
	if code, _ := t20Code(t, w); w.Code != 503 || code != protocol.CodeServerBusy || w.Header().Get("Retry-After") != "1" {
		t.Fatalf("%d %s %v", w.Code, code, w.Header())
	}
	boom := t20New(t)
	boom.mint.err = errors.New("rand failed: secret-detail")
	w = boom.post("{}")
	if w.Code != 500 || strings.Contains(w.Body.String(), "secret-detail") {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
}

func TestConnectTokenOrigin(t *testing.T) {
	embed := "https://embed.example.org"
	e := t20New(t, func(e *t20Env) {
		e.ep.ExtraOrigins = func() []string { return []string{embed + "/", "https://meet.example.com"} }
	})
	cases := []struct {
		name         string
		origin, site string
		host         string
		ok           bool
	}{
		{"no origin no metadata (curl)", "", "", "", true},
		{"same-origin fetch", "https://aedes.test", "same-origin", "aedes.test", true},
		{"same host without metadata", "http://aedes.test", "", "aedes.test", true},
		{"cross-site attacker", "https://evil.example", "cross-site", "aedes.test", false},
		{"cross-site attacker without metadata", "https://evil.example", "", "aedes.test", false},
		{"same-site sibling", "https://evil.aedes.test", "same-site", "aedes.test", false},
		{"null origin", "null", "cross-site", "aedes.test", false},
		{"no origin but cross-site metadata", "", "cross-site", "aedes.test", false},
		{"listed embed origin", embed, "cross-site", "aedes.test", true},
		{"listed public url", "https://meet.example.com", "same-origin", "aedes.test", true},
		{"listed origin different case", "https://EMBED.example.org", "cross-site", "aedes.test", true},
		{"origin host spoof", "https://aedes.test.evil.example", "cross-site", "aedes.test", false},
		{"same host but cross-site metadata (forged)", "https://aedes.test", "cross-site", "aedes.test", false},
		{"same host but same-site metadata (forged)", "https://aedes.test", "same-site", "aedes.test", false},
		{"bad scheme", "chrome-extension://abc", "", "aedes.test", false},
		{"garbage origin", "://", "", "aedes.test", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := e.mint.count()
			w := e.post("{}", func(r *http.Request) {
				r.Host = "aedes.test"
				if tc.origin != "" {
					r.Header.Set("Origin", tc.origin)
				}
				if tc.site != "" {
					r.Header.Set("Sec-Fetch-Site", tc.site)
				}
			})
			if tc.ok != (w.Code == 200) {
				t.Fatalf("status %d: %s", w.Code, w.Body)
			}
			if !tc.ok {
				if code, _ := t20Code(t, w); code != protocol.CodeAuthForbidden {
					t.Fatalf("code %s", code)
				}
				if e.mint.count() != before {
					t.Fatal("minted for a refused origin")
				}
			}
		})
	}
}

func TestConnectTokenRegisterRequiresLimiter(t *testing.T) {
	e := t20New(t)
	rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{Enabled: true}, nil)})
	defer func() {
		if recover() == nil {
			t.Fatal("Register accepted a nil rate limiter")
		}
	}()
	e.ep.Register(rt, nil)
}

func TestConnectTokenRateClassHook(t *testing.T) {
	e := t20New(t)
	e.post("{}")
	e.post("{}")
	if e.calls != 2 {
		t.Fatalf("the injected rate-limit middleware ran %d times, want 2", e.calls)
	}
}

func TestConnectTokenClientIPFallback(t *testing.T) {
	e := t20New(t, func(e *t20Env) { e.ep.ClientIP = nil })
	e.post("{}", func(r *http.Request) { r.RemoteAddr = "198.51.100.9:4444" })
	if got := e.mint.got[0].ip; got != netip.MustParseAddr("198.51.100.9") {
		t.Fatalf("ip %v", got)
	}
}

// TestConnectTokenNothingSecretIsLogged runs every path with a captured logger.
func TestConnectTokenNothingSecretIsLogged(t *testing.T) {
	e := t20New(t)
	e.grants["grant-secret-value"] = "room-m"
	peer := e.peerToken(t, auth.PeerTokenSpec{Subject: "alice"})
	ident, _, _ := e.svc.IssueIdentity(auth.Principal{Subject: "oidc:i|1", Name: "Olive", Email: "olive@example.com", Source: auth.SourceOIDC})
	secrets := []string{peer, ident, "bad.bad.bad", "grant-secret-value", t20Ticket, "Olive", "olive@example.com"}
	e.post(t20JSON(map[string]any{"peerToken": peer, "serviceTokens": map[string]string{"identity": ident}}), func(r *http.Request) {
		r.AddCookie(&http.Cookie{Name: JoinGrantCookie, Value: "grant-secret-value"})
	})
	e.post(`{"peerToken":"bad.bad.bad"}`)
	e.post(t20JSON(map[string]any{"serviceTokens": map[string]string{"identity": peer}}))
	e.post("{}", func(r *http.Request) { r.AddCookie(&http.Cookie{Name: JoinGrantCookie, Value: "nope-secret"}) })
	secrets = append(secrets, "nope-secret")
	if e.logs.Len() == 0 {
		t.Fatal("nothing was logged: the test proves nothing")
	}
	for _, s := range secrets {
		if strings.Contains(e.logs.String(), s) {
			t.Fatalf("log contains %q:\n%s", s, e.logs)
		}
	}
}
