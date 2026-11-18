package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/turn"
)

const (
	t15TurnSecret = "t15-turn-secret-0123456789abcdef0123456789"
	t15Peer       = "0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f"
)

type t15Env struct {
	h   http.Handler
	ep  *TurnEndpoint
	cfg *config.TURNConfig
}

func t15New(t *testing.T, mutate func(*config.TURNConfig)) *t15Env {
	t.Helper()
	cfg := &config.TURNConfig{
		StunURLs:      []string{"stun:turn.example.com:3478"},
		TURNURLs:      []string{"turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:5349?transport=tcp"},
		Secret:        config.Secret(t15TurnSecret),
		CredentialTTL: config.Duration(12 * time.Hour),
	}
	if mutate != nil {
		mutate(cfg)
	}
	e := &t15Env{cfg: cfg}
	e.ep = &TurnEndpoint{
		ICE: turn.NewIssuer(func() config.TURNConfig { return *e.cfg }),
		Now: func() time.Time { return time.Unix(1_700_000_000, 0) },
	}
	rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{Enabled: true}, nil)})
	e.ep.Register(rt)
	e.h = rt.Handler()
	return e
}

func (e *t15Env) get(query, bearer string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, TurnPath+query, nil)
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	for _, m := range mod {
		m(r)
	}
	w := httptest.NewRecorder()
	e.h.ServeHTTP(w, r)
	return w
}

func t15Code(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var b struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &b)
	return b.Code
}

func t15Cookie(r *http.Request) bool { return r.Header.Get("X-T15-Cookie") == "ok" }

func t15WithCookie(r *http.Request) { r.Header.Set("X-T15-Cookie", "ok") }

func TestTurnEndpoint(t *testing.T) {
	t.Run("room session hook", func(t *testing.T) {
		e := t15New(t, nil)
		e.ep.RoomSession = func(r *http.Request) (string, bool, error) {
			return t15Peer, r.Header.Get("Authorization") == "Bearer good", nil
		}
		w := e.get("", "good")
		var cfg protocol.ICEConfig
		_ = json.Unmarshal(w.Body.Bytes(), &cfg)
		exp := time.Unix(1_700_000_000, 0).Add(12 * time.Hour)
		if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || cfg.Servers[1].Username != turn.Username(exp, t15Peer) || cfg.ExpiresAt != exp.UnixMilli() {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		if err := cfg.CheckInvariants(protocol.NewValidator()); err != nil {
			t.Fatal(err)
		}
		if w := e.get("", "bad"); w.Code != 401 {
			t.Fatalf("refused hook: %d", w.Code)
		}
		e.ep.RoomSession = func(*http.Request) (string, bool, error) { return "", false, context.Canceled }
		if w := e.get("", "good"); w.Code != 401 {
			t.Fatalf("hook error: %d", w.Code)
		}
	})
	t.Run("Bearer without hook is 401 and never falls back", func(t *testing.T) {
		e := t15New(t, nil)
		e.ep.HostSession = t15Cookie
		e.ep.IcetestPublic = func() bool { return true }
		e.ep.AnonAllow = func(*http.Request) bool { return true }
		if w := e.get("", "tok", t15WithCookie); w.Code != 401 || t15Code(t, w) != "auth.unauthorized" {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		e.ep.RoomSession = func(*http.Request) (string, bool, error) { return "", false, nil }
		if w := e.get("", "tok", t15WithCookie); w.Code != 401 {
			t.Fatalf("refusing hook: %d", w.Code)
		}
	})
	t.Run("ttl query shortens, bad ttl is 400", func(t *testing.T) {
		e := t15New(t, nil)
		e.ep.HostSession = t15Cookie
		var cfg protocol.ICEConfig
		w := e.get("?ttl=600", "", t15WithCookie)
		_ = json.Unmarshal(w.Body.Bytes(), &cfg)
		if cfg.ExpiresAt != time.Unix(1_700_000_600, 0).UnixMilli() {
			t.Fatalf("expiresAt %d", cfg.ExpiresAt)
		}
		for _, q := range []string{"?ttl=abc", "?ttl=10", "?ttl=999999"} {
			if w := e.get(q, "", t15WithCookie); w.Code != 400 || t15Code(t, w) != "api.bad_request" {
				t.Fatalf("%s: %d %s", q, w.Code, w.Body)
			}
		}
	})
	t.Run("no credentials", func(t *testing.T) {
		e := t15New(t, nil)
		if w := e.get("", ""); w.Code != 401 || t15Code(t, w) != "auth.unauthorized" {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
	})
	t.Run("no TURN configured is 503 turn.disabled", func(t *testing.T) {
		e := t15New(t, func(c *config.TURNConfig) { c.TURNURLs, c.Secret = nil, "" })
		e.ep.HostSession = t15Cookie
		if w := e.get("", "", t15WithCookie); w.Code != 503 || t15Code(t, w) != "turn.disabled" {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
	})
	t.Run("host cookie path uses a random id", func(t *testing.T) {
		e := t15New(t, nil)
		e.ep.HostSession = t15Cookie
		w := e.get("", "", t15WithCookie)
		var cfg protocol.ICEConfig
		_ = json.Unmarshal(w.Body.Bytes(), &cfg)
		if w.Code != 200 || cfg.CheckInvariants(protocol.NewValidator()) != nil {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		if w := e.get("", ""); w.Code != 401 {
			t.Fatalf("no cookie: %d", w.Code)
		}
	})
	t.Run("anonymous icetest", func(t *testing.T) {
		e := t15New(t, nil)
		if w := e.get("", ""); w.Code != 401 {
			t.Fatalf("closed by default: %d", w.Code)
		}
		public, allow := true, true
		e.ep.IcetestPublic = func() bool { return public }
		// icetest_public alone is not enough: the IP limiter is mandatory.
		if w := e.get("", ""); w.Code != 401 || t15Code(t, w) != "auth.unauthorized" {
			t.Fatalf("nil AnonAllow must keep the path closed: %d %s", w.Code, w.Body)
		}
		e.ep.AnonAllow = func(*http.Request) bool { return allow }
		var cfg protocol.ICEConfig
		w := e.get("?ttl=86400", "")
		_ = json.Unmarshal(w.Body.Bytes(), &cfg)
		if w.Code != 200 || cfg.ExpiresAt != time.Unix(1_700_000_600, 0).UnixMilli() {
			t.Fatalf("ttl must clamp to 600 s: %d %d", w.Code, cfg.ExpiresAt)
		}
		allow = false
		if w := e.get("", ""); w.Code != 429 || w.Header().Get("Retry-After") == "" {
			t.Fatalf("rate limit: %d", w.Code)
		}
		public = false // hot reload turns it off
		if w := e.get("", ""); w.Code != 401 {
			t.Fatalf("after reload: %d", w.Code)
		}
	})
	t.Run("hot reload of the TURN config", func(t *testing.T) {
		e := t15New(t, nil)
		e.ep.HostSession = t15Cookie
		e.ep.Now = func() time.Time { return time.Unix(1_700_000_000, 0) }
		cred := func() string {
			var c protocol.ICEConfig
			_ = json.Unmarshal(e.get("", "", t15WithCookie).Body.Bytes(), &c)
			return c.Servers[1].Credential
		}
		a := cred()
		e.cfg.Secret = "another-turn-secret-0123456789abcdef012345"
		if a == cred() {
			t.Fatal("secret change not applied")
		}
	})
}

func TestTurnEndpointResponsesNeverCarryTheSecret(t *testing.T) {
	e := t15New(t, nil)
	e.ep.IcetestPublic = func() bool { return true }
	e.ep.AnonAllow = func(*http.Request) bool { return true }
	for _, w := range []*httptest.ResponseRecorder{
		e.get("", ""), e.get("?ttl=zz", ""), e.get("", "garbage"),
	} {
		if strings.Contains(w.Body.String(), t15TurnSecret) || strings.Contains(w.Header().Get("Set-Cookie"), t15TurnSecret) {
			t.Fatalf("secret leaked: %s", w.Body)
		}
	}
}

// t15RoomTurn is the adapter cmd/server uses: turn cannot import room (depguard), so the
// port room.TurnIssuer is satisfied by wrapping the Issuer.
type t15RoomTurn struct{ *turn.Issuer }

func (a t15RoomTurn) Issue(p room.PeerID, now time.Time) ([]protocol.ICEServer, time.Time) {
	return a.Issuer.Issue(string(p), now)
}

var _ room.TurnIssuer = t15RoomTurn{}
