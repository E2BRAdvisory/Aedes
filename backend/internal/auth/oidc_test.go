package auth

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

const (
	t13Root         = "t13-root-secret-0123456789abcdef-0123456789"
	t13ClientID     = "aedes-client"
	t13ClientSecret = "t13-client-secret-do-not-log"
	t13Redirect     = "https://aedes.example/auth/callback"
)

// t13IdP is a fake OpenID provider: discovery, JWKS, authorization-code
// exchange with PKCE, and a few knobs to misbehave.
type t13IdP struct {
	srv *httptest.Server
	key *ecdsa.PrivateKey
	clk *t11Clock

	mu            sync.Mutex
	discoveryFail int // number of discovery requests still answered with 503
	discoveries   int
	tokenRequests int
	codes         map[string]t13Code
	lastForm      url.Values
	lastAuth      string
	mutate        func(jwt.MapClaims)
	wrongKey      bool
	noIDToken     bool
	omitEndpoint  string // discovery field to drop
	issuerLie     string // discovery "issuer" to announce
	endSession    bool
	tokenStatus   int // when non-zero the token endpoint answers this status
	bigToken      bool
	extraDisco    map[string]any
	other         *httptest.Server // a second server the discovery document may point at
	otherHits     atomic.Int32
}

type t13Code struct {
	nonce, challenge string
	claims           jwt.MapClaims
}

func t13NewIdP(t *testing.T, clk *t11Clock) *t13IdP {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	p := &t13IdP{key: key, clk: clk, codes: map[string]t13Code{}, endSession: true}
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/openid-configuration", p.discovery)
	mux.HandleFunc("/jwks", p.jwks)
	mux.HandleFunc("/token", p.token)
	p.srv = httptest.NewServer(mux)
	p.other = httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { p.otherHits.Add(1) }))
	t.Cleanup(p.srv.Close)
	t.Cleanup(p.other.Close)
	return p
}

func (p *t13IdP) issuer() string { return p.srv.URL }

func (p *t13IdP) discovery(w http.ResponseWriter, _ *http.Request) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.discoveries++
	if p.discoveryFail > 0 {
		p.discoveryFail--
		http.Error(w, "down", http.StatusServiceUnavailable)
		return
	}
	iss := p.issuer()
	if p.issuerLie != "" {
		iss = p.issuerLie
	}
	doc := map[string]any{
		"issuer": iss, "authorization_endpoint": p.srv.URL + "/authorize", "token_endpoint": p.srv.URL + "/token",
		"jwks_uri": p.srv.URL + "/jwks", "id_token_signing_alg_values_supported": []string{"ES256"},
	}
	if p.endSession {
		doc["end_session_endpoint"] = p.srv.URL + "/logout"
	}
	for k, v := range p.extraDisco {
		doc[k] = v
	}
	delete(doc, p.omitEndpoint)
	_ = json.NewEncoder(w).Encode(doc)
}

func (p *t13IdP) jwks(w http.ResponseWriter, _ *http.Request) {
	pub := p.key.PublicKey
	_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]any{{
		"kty": "EC", "crv": "P-256", "kid": "k1", "alg": "ES256", "use": "sig",
		"x": base64.RawURLEncoding.EncodeToString(pub.X.FillBytes(make([]byte, 32))),
		"y": base64.RawURLEncoding.EncodeToString(pub.Y.FillBytes(make([]byte, 32))),
	}}})
}

// authorize plays the user agreeing at the IdP: it records the request of the
// authorization URL and returns the code the callback carries.
func (p *t13IdP) authorize(t *testing.T, authURL string, claims jwt.MapClaims) string {
	t.Helper()
	u, err := url.Parse(authURL)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	if !strings.HasPrefix(authURL, p.srv.URL+"/authorize?") || q.Get("response_type") != "code" ||
		q.Get("client_id") != t13ClientID || q.Get("redirect_uri") != t13Redirect {
		t.Fatalf("unexpected authorization request %q", u.Redacted())
	}
	if q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" || q.Get("state") == "" || q.Get("nonce") == "" {
		t.Fatalf("PKCE S256, state and nonce are required: %v", q)
	}
	if got := q.Get("scope"); got != "openid profile email" {
		t.Fatalf("scope = %q", got)
	}
	raw := make([]byte, 12)
	_, _ = rand.Read(raw)
	code := "code-" + base64.RawURLEncoding.EncodeToString(raw)
	p.mu.Lock()
	p.codes[code] = t13Code{nonce: q.Get("nonce"), challenge: q.Get("code_challenge"), claims: claims}
	p.mu.Unlock()
	return code
}

func (p *t13IdP) token(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tokenRequests++
	_ = r.ParseForm()
	p.lastForm = r.PostForm
	p.lastAuth = r.Header.Get("Authorization")
	if p.tokenStatus != 0 {
		if p.tokenStatus >= 300 && p.tokenStatus < 400 {
			w.Header().Set("Location", "http://127.0.0.1:1/elsewhere")
		}
		w.WriteHeader(p.tokenStatus)
		return
	}
	if p.bigToken {
		_, _ = w.Write(bytes.Repeat([]byte("a"), 2<<20))
		return
	}
	user, pass, basic := r.BasicAuth()
	if !basic {
		user, pass = r.PostForm.Get("client_id"), r.PostForm.Get("client_secret")
	}
	c, ok := p.codes[r.PostForm.Get("code")]
	delete(p.codes, r.PostForm.Get("code"))
	sum := sha256.Sum256([]byte(r.PostForm.Get("code_verifier")))
	if !ok || user != t13ClientID || pass != t13ClientSecret || r.PostForm.Get("grant_type") != "authorization_code" ||
		r.PostForm.Get("redirect_uri") != t13Redirect || base64.RawURLEncoding.EncodeToString(sum[:]) != c.challenge {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
		return
	}
	now := p.clk.Now()
	claims := jwt.MapClaims{
		"iss": p.issuer(), "aud": t13ClientID, "sub": "user-1", "nonce": c.nonce, "name": "Alice Rossi",
		"email": "alice@example.com", "email_verified": true,
		"iat": now.Unix(), "exp": now.Add(5 * time.Minute).Unix(),
	}
	for k, v := range c.claims {
		if v == nil {
			delete(claims, k)
		} else {
			claims[k] = v
		}
	}
	if p.mutate != nil {
		p.mutate(claims)
	}
	key := p.key
	if p.wrongKey {
		key, _ = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodES256, claims)
	tok.Header["kid"] = "k1"
	signed, err := tok.SignedString(key)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	resp := map[string]any{"access_token": "at-secret", "token_type": "Bearer", "expires_in": 60}
	if !p.noIDToken {
		resp["id_token"] = signed
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

// t13Buf is a log sink safe to read while the discovery goroutine writes.
type t13Buf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (b *t13Buf) Write(p []byte) (int, error) { b.mu.Lock(); defer b.mu.Unlock(); return b.b.Write(p) }
func (b *t13Buf) String() string              { b.mu.Lock(); defer b.mu.Unlock(); return b.b.String() }

type t13Env struct {
	o    *OIDC
	idp  *t13IdP
	clk  *t11Clock
	logs *t13Buf
}

func t13Config(idp *t13IdP) config.OIDCConfig {
	return config.OIDCConfig{
		Enabled: true, Issuer: idp.issuer(), ClientID: t13ClientID, ClientSecret: config.Secret(t13ClientSecret),
		RedirectURL: t13Redirect, Scopes: []string{"openid", "profile", "email"},
	}
}

// t13New builds an OIDC against a fake IdP and waits for discovery.
func t13New(t *testing.T, mutCfg func(*config.OIDCConfig), presenters []string, mutIdP func(*t13IdP)) *t13Env {
	t.Helper()
	clk := &t11Clock{t: time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)}
	idp := t13NewIdP(t, clk)
	if mutIdP != nil {
		mutIdP(idp)
	}
	for i, p := range presenters {
		presenters[i] = strings.ReplaceAll(p, "{iss}", idp.issuer())
	}
	cfg := t13Config(idp)
	if mutCfg != nil {
		mutCfg(&cfg)
	}
	logs := &t13Buf{}
	o, err := NewOIDC(cfg, presenters, keyringNew(t, t13Root), WithOIDCClock(clk.Now),
		WithOIDCLogger(slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))))
	if err != nil {
		t.Fatal(err)
	}
	o.Start(context.Background())
	t.Cleanup(o.Close)
	t13WaitReady(t, o)
	return &t13Env{o: o, idp: idp, clk: clk, logs: logs}
}

func t13WaitReady(t *testing.T, o *OIDC) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !o.Ready() {
		if time.Now().After(deadline) {
			t.Fatal("discovery did not complete")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// t13Login runs Begin + the IdP + the callback request and returns the callback
// request, ready for Complete.
func (e *t13Env) t13Login(t *testing.T, returnTo string, claims jwt.MapClaims) (*http.Request, string, *http.Cookie) {
	t.Helper()
	authURL, cookie, err := e.o.Begin(returnTo)
	if err != nil {
		t.Fatal(err)
	}
	code := e.idp.authorize(t, authURL, claims)
	u, _ := url.Parse(authURL)
	q := url.Values{"code": {code}, "state": {u.Query().Get("state")}}
	r := httptest.NewRequest(http.MethodGet, "/auth/callback?"+q.Encode(), nil)
	r.AddCookie(cookie)
	return r, authURL, cookie
}

func TestOIDC(t *testing.T) {
	t.Run("code flow with PKCE yields the principal", func(t *testing.T) {
		e := t13New(t, func(c *config.OIDCConfig) { c.LockName = true }, nil, nil)
		r, authURL, cookie := e.t13Login(t, "/join/standup?x=1", nil)

		if cookie.Name != "oidc-state" || !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteLaxMode ||
			cookie.Path != "/auth/callback" || cookie.MaxAge != 600 || cookie.Domain != "" {
			t.Fatalf("state cookie attributes: %+v", cookie)
		}
		u, _ := url.Parse(authURL)
		for _, secret := range []string{u.Query().Get("state"), u.Query().Get("nonce"), "/join/standup"} {
			if strings.Contains(cookie.Value, secret) {
				t.Fatalf("state cookie is not sealed: contains %q", secret)
			}
		}
		res, err := e.o.Complete(t.Context(), r)
		if err != nil {
			t.Fatal(err)
		}
		want := Principal{Subject: "oidc:" + e.idp.issuer() + "|user-1", Name: "Alice Rossi", Email: "alice@example.com", Source: SourceOIDC, LockName: true}
		got := res.Principal
		if got.Subject != want.Subject || got.Name != want.Name || got.Email != want.Email || got.Source != SourceOIDC ||
			!got.LockName || got.Presenter || len(got.Rooms) != 0 || len(got.CreateRooms) != 0 {
			t.Fatalf("principal = %+v, want %+v", got, want)
		}
		if res.ReturnTo != "/join/standup?x=1" {
			t.Fatalf("ReturnTo = %q", res.ReturnTo)
		}
		e.idp.mu.Lock()
		defer e.idp.mu.Unlock()
		if e.idp.tokenRequests != 1 || e.idp.lastForm.Get("code_verifier") == "" {
			t.Fatalf("token requests = %d, verifier = %q", e.idp.tokenRequests, e.idp.lastForm.Get("code_verifier"))
		}
	})

	t.Run("state is single use: replay is refused without reaching the IdP", func(t *testing.T) {
		e := t13New(t, nil, nil, nil)
		r, _, _ := e.t13Login(t, "/", nil)
		if _, err := e.o.Complete(t.Context(), r); err != nil {
			t.Fatal(err)
		}
		if _, err := e.o.Complete(t.Context(), r); !errors.Is(err, ErrOIDCState) {
			t.Fatalf("replay err = %v, want ErrOIDCState", err)
		}
		e.idp.mu.Lock()
		defer e.idp.mu.Unlock()
		if e.idp.tokenRequests != 1 {
			t.Fatalf("token requests = %d, want 1", e.idp.tokenRequests)
		}
	})

	t.Run("state cookie and parameter", func(t *testing.T) {
		cases := []struct {
			name string
			mut  func(t *testing.T, e *t13Env, r *http.Request) *http.Request
		}{
			{"no cookie", func(_ *testing.T, _ *t13Env, r *http.Request) *http.Request {
				r2 := httptest.NewRequest(http.MethodGet, r.URL.String(), nil)
				return r2
			}},
			{"state mismatch", func(_ *testing.T, _ *t13Env, r *http.Request) *http.Request {
				q := r.URL.Query()
				q.Set("state", "other")
				r.URL.RawQuery = q.Encode()
				return r
			}},
			{"state missing", func(_ *testing.T, _ *t13Env, r *http.Request) *http.Request {
				q := r.URL.Query()
				q.Del("state")
				r.URL.RawQuery = q.Encode()
				return r
			}},
			{"tampered cookie", func(_ *testing.T, _ *t13Env, r *http.Request) *http.Request {
				c, _ := r.Cookie(OIDCStateCookieName)
				v := []byte(c.Value)
				v[len(v)/2] ^= 1
				r2 := httptest.NewRequest(http.MethodGet, r.URL.String(), nil)
				r2.AddCookie(&http.Cookie{Name: OIDCStateCookieName, Value: string(v)})
				return r2
			}},
			{"expired cookie", func(_ *testing.T, e *t13Env, r *http.Request) *http.Request {
				e.clk.Add(OIDCStateTTL + time.Second)
				return r
			}},
			{"cookie sealed under another root", func(t *testing.T, e *t13Env, r *http.Request) *http.Request {
				other, err := NewOIDC(t13Config(e.idp), nil, keyringNew(t, "another-root-secret-0123456789abcdef-0123456"), WithOIDCClock(e.clk.Now))
				if err != nil {
					t.Fatal(err)
				}
				other.Start(context.Background())
				t.Cleanup(other.Close)
				t13WaitReady(t, other)
				_, foreign, err := other.Begin("/")
				if err != nil {
					t.Fatal(err)
				}
				r2 := httptest.NewRequest(http.MethodGet, r.URL.String(), nil)
				r2.AddCookie(foreign)
				return r2
			}},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				e := t13New(t, nil, nil, nil)
				r, _, _ := e.t13Login(t, "/", nil)
				r = tc.mut(t, e, r)
				if _, err := e.o.Complete(t.Context(), r); !errors.Is(err, ErrOIDCState) {
					t.Fatalf("err = %v, want ErrOIDCState", err)
				}
				e.idp.mu.Lock()
				defer e.idp.mu.Unlock()
				if e.idp.tokenRequests != 0 {
					t.Fatal("the IdP was contacted despite a bad state")
				}
			})
		}
	})

	t.Run("a mismatched state does not burn the real one", func(t *testing.T) {
		e := t13New(t, nil, nil, nil)
		r, _, _ := e.t13Login(t, "/", nil)
		bad := httptest.NewRequest(http.MethodGet, "/auth/callback?code=x&state=forged", nil)
		c, _ := r.Cookie(OIDCStateCookieName)
		bad.AddCookie(c)
		if _, err := e.o.Complete(t.Context(), bad); !errors.Is(err, ErrOIDCState) {
			t.Fatal(err)
		}
		if _, err := e.o.Complete(t.Context(), r); err != nil {
			t.Fatalf("genuine callback refused after a forged one: %v", err)
		}
	})

	t.Run("ID token checks", func(t *testing.T) {
		cases := []struct {
			name string
			mut  func(*t13IdP)
		}{
			{"wrong issuer", func(p *t13IdP) { p.mutate = func(c jwt.MapClaims) { c["iss"] = "https://evil.example" } }},
			{"wrong audience", func(p *t13IdP) { p.mutate = func(c jwt.MapClaims) { c["aud"] = "someone-else" } }},
			{"expired", func(p *t13IdP) {
				p.mutate = func(c jwt.MapClaims) { c["exp"] = p.clk.Now().Add(-time.Hour).Unix() }
			}},
			{"wrong nonce", func(p *t13IdP) { p.mutate = func(c jwt.MapClaims) { c["nonce"] = "replayed-nonce" } }},
			{"missing nonce", func(p *t13IdP) { p.mutate = func(c jwt.MapClaims) { delete(c, "nonce") } }},
			{"forged signature", func(p *t13IdP) { p.wrongKey = true }},
			{"no id_token", func(p *t13IdP) { p.noIDToken = true }},
			{"no subject", func(p *t13IdP) { p.mutate = func(c jwt.MapClaims) { delete(c, "sub") } }},
			{"token endpoint 400", func(p *t13IdP) { p.tokenStatus = 400 }},
			{"token endpoint redirects", func(p *t13IdP) { p.tokenStatus = 302 }},
			{"token response over the size limit", func(p *t13IdP) { p.bigToken = true }},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				e := t13New(t, nil, nil, tc.mut)
				r, _, _ := e.t13Login(t, "/", nil)
				if _, err := e.o.Complete(t.Context(), r); !errors.Is(err, ErrOIDCExchange) {
					t.Fatalf("err = %v, want ErrOIDCExchange", err)
				}
			})
		}
	})

	t.Run("provider error parameter", func(t *testing.T) {
		e := t13New(t, nil, nil, nil)
		r, _, _ := e.t13Login(t, "/", nil)
		q := r.URL.Query()
		q.Set("error", "access_denied")
		q.Del("code")
		r.URL.RawQuery = q.Encode()
		if _, err := e.o.Complete(t.Context(), r); !errors.Is(err, ErrOIDCExchange) {
			t.Fatalf("err = %v", err)
		}
		if _, err := e.o.Complete(t.Context(), r); !errors.Is(err, ErrOIDCState) {
			t.Fatal("the state must be consumed by a provider error too")
		}
	})

	t.Run("return target is stored only when it is a local path", func(t *testing.T) {
		for _, bad := range []string{"//evil.example", "/\\evil.example", "https://evil.example/", "javascript:alert(1)", "/ok\r\nSet-Cookie: x=1", "", "evil", "/" + strings.Repeat("a", 2000)} {
			e := t13New(t, nil, nil, nil)
			r, _, _ := e.t13Login(t, bad, nil)
			res, err := e.o.Complete(t.Context(), r)
			if err != nil {
				t.Fatal(err)
			}
			if res.ReturnTo != "/" {
				t.Fatalf("returnTo %q stored as %q, want /", bad, res.ReturnTo)
			}
		}
	})

	t.Run("presenters match verified identities only", func(t *testing.T) {
		cases := []struct {
			name       string
			presenters []string
			claims     jwt.MapClaims
			want       bool
		}{
			{"verified email", []string{"alice@example.com"}, nil, true},
			{"verified email, other case", []string{"ALICE@Example.com"}, nil, true},
			{"unverified email never matches", []string{"alice@example.com"}, jwt.MapClaims{"email_verified": false}, false},
			{"email_verified missing", []string{"alice@example.com"}, jwt.MapClaims{"email_verified": nil}, false},
			{"email_verified as string true", []string{"alice@example.com"}, jwt.MapClaims{"email_verified": "true"}, true},
			{"email_verified as string false", []string{"alice@example.com"}, jwt.MapClaims{"email_verified": "false"}, false},
			{"sub matches even if the email is unverified", []string{"user-1"}, jwt.MapClaims{"email_verified": false}, true},
			{"full subject", []string{"oidc:{iss}|user-1"}, nil, true},
			{"wildcard", []string{"*"}, nil, true},
			{"not listed", []string{"bob@example.com", "user-2"}, nil, false},
			{"empty list", nil, nil, false},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				e := t13New(t, nil, tc.presenters, nil)
				r, _, _ := e.t13Login(t, "/", tc.claims)
				res, err := e.o.Complete(t.Context(), r)
				if err != nil {
					t.Fatal(err)
				}
				if res.Principal.Presenter != tc.want {
					t.Fatalf("Presenter = %v, want %v", res.Principal.Presenter, tc.want)
				}
				if e.o.IsPresenter(res.Principal) != tc.want {
					t.Fatal("IsPresenter disagrees with the principal")
				}
			})
		}
		t.Run("a non-OIDC principal is never a presenter", func(t *testing.T) {
			e := t13New(t, nil, []string{"*"}, nil)
			if e.o.IsPresenter(Principal{Subject: "host:bob", Source: SourceHostUser}) || e.o.IsPresenter(Principal{}) {
				t.Fatal("only an OIDC identity can match auth.presenters")
			}
		})
	})

	t.Run("unverified email is not kept in the principal", func(t *testing.T) {
		e := t13New(t, nil, nil, nil)
		r, _, _ := e.t13Login(t, "/", jwt.MapClaims{"email_verified": false})
		res, err := e.o.Complete(t.Context(), r)
		if err != nil {
			t.Fatal(err)
		}
		if res.Principal.Email != "" {
			t.Fatalf("Email = %q, want empty", res.Principal.Email)
		}
	})

	t.Run("name falls back to preferred_username, is bounded, and LockName needs a name", func(t *testing.T) {
		e := t13New(t, func(c *config.OIDCConfig) { c.LockName = true }, nil, nil)
		r, _, _ := e.t13Login(t, "/", jwt.MapClaims{"name": nil, "preferred_username": "arossi"})
		res, err := e.o.Complete(t.Context(), r)
		if err != nil || res.Principal.Name != "arossi" || !res.Principal.LockName {
			t.Fatalf("%+v %v", res.Principal, err)
		}
		r, _, _ = e.t13Login(t, "/", jwt.MapClaims{"name": nil})
		res, err = e.o.Complete(t.Context(), r)
		if err != nil || res.Principal.Name != "" || res.Principal.LockName {
			t.Fatalf("no name: %+v %v", res.Principal, err)
		}
		r, _, _ = e.t13Login(t, "/", jwt.MapClaims{"name": strings.Repeat("x", 500)})
		res, err = e.o.Complete(t.Context(), r)
		if err != nil || len([]rune(res.Principal.Name)) != 64 {
			t.Fatalf("long name: %d %v", len([]rune(res.Principal.Name)), err)
		}
	})

	t.Run("end session URL with and without the endpoint", func(t *testing.T) {
		e := t13New(t, nil, nil, nil)
		got, ok := e.o.EndSessionURL("https://aedes.example/")
		u, err := url.Parse(got)
		if !ok || err != nil || u.Path != "/logout" || u.Query().Get("client_id") != t13ClientID ||
			u.Query().Get("post_logout_redirect_uri") != "https://aedes.example/" {
			t.Fatalf("EndSessionURL = %q, %v", got, ok)
		}
		e = t13New(t, nil, nil, func(p *t13IdP) { p.endSession = false })
		if got, ok := e.o.EndSessionURL("https://aedes.example/"); ok || got != "" {
			t.Fatalf("EndSessionURL without endpoint = %q, %v", got, ok)
		}
		e = t13New(t, nil, nil, func(p *t13IdP) { p.extraDisco = map[string]any{"end_session_endpoint": "javascript:alert(1)"} })
		if _, ok := e.o.EndSessionURL("https://aedes.example/"); ok {
			t.Fatal("an unusable end-session endpoint must turn the logout local")
		}
	})

	t.Run("nothing secret reaches the logs", func(t *testing.T) {
		e := t13New(t, nil, nil, nil)
		r, authURL, cookie := e.t13Login(t, "/", nil)
		code := r.URL.Query().Get("code")
		state := r.URL.Query().Get("state")
		if _, err := e.o.Complete(t.Context(), r); err != nil {
			t.Fatal(err)
		}
		_, _ = e.o.Complete(t.Context(), r) // replay
		r2, _, _ := e.t13Login(t, "/", jwt.MapClaims{"aud": "x"})
		code2 := r2.URL.Query().Get("code")
		_, _ = e.o.Complete(t.Context(), r2)
		logs := e.logs.String()
		for _, secret := range []string{t13ClientSecret, code, code2, state, cookie.Value, "at-secret", "code_verifier", authURL, "eyJ"} {
			if strings.Contains(logs, secret) {
				t.Fatalf("logs contain a secret %q:\n%s", secret[:min(len(secret), 12)], logs)
			}
		}
	})

	t.Run("client secret reaches only the token request", func(t *testing.T) {
		e := t13New(t, nil, nil, nil)
		r, authURL, _ := e.t13Login(t, "/", nil)
		if strings.Contains(authURL, t13ClientSecret) {
			t.Fatal("the authorization URL carries the client secret")
		}
		if _, err := e.o.Complete(t.Context(), r); err != nil {
			t.Fatal(err)
		}
	})
}

func TestOIDCClaimChecks(t *testing.T) {
	cases := []struct {
		name    string
		mutCfg  func(*config.OIDCConfig)
		claims  jwt.MapClaims
		allowed bool
	}{
		{"no restriction", nil, nil, true},
		{"domain allowed", func(c *config.OIDCConfig) { c.AllowedDomains = []string{"example.com"} }, nil, true},
		{"domain allowed, listed with @ and other case", func(c *config.OIDCConfig) { c.AllowedDomains = []string{"@Example.COM"} }, nil, true},
		{"one of several domains", func(c *config.OIDCConfig) { c.AllowedDomains = []string{"corp.test", "example.com"} }, nil, true},
		{"email in upper case against a lower-case domain", func(c *config.OIDCConfig) { c.AllowedDomains = []string{"allowed.com"} }, jwt.MapClaims{"email": "ALICE@ALLOWED.COM"}, true},
		{"mixed-case domain entry", func(c *config.OIDCConfig) { c.AllowedDomains = []string{"Allowed.COM"} }, jwt.MapClaims{"email": "alice@ALLOWED.com"}, true},
		{"domain refused", func(c *config.OIDCConfig) { c.AllowedDomains = []string{"corp.test"} }, nil, false},
		{"a sub-domain is not the domain", func(c *config.OIDCConfig) { c.AllowedDomains = []string{"example.com"} }, jwt.MapClaims{"email": "a@evil.example.com"}, false},
		{"a suffix trick is not the domain", func(c *config.OIDCConfig) { c.AllowedDomains = []string{"example.com"} }, jwt.MapClaims{"email": "a@notexample.com"}, false},
		{"embedded @ in the local part", func(c *config.OIDCConfig) { c.AllowedDomains = []string{"example.com"} }, jwt.MapClaims{"email": "a@example.com@evil.test"}, false},
		{"unverified email is refused", func(c *config.OIDCConfig) { c.AllowedDomains = []string{"example.com"} }, jwt.MapClaims{"email_verified": false}, false},
		{"no email is refused", func(c *config.OIDCConfig) { c.AllowedDomains = []string{"example.com"} }, jwt.MapClaims{"email": nil}, false},
		{"group present", func(c *config.OIDCConfig) { c.RequiredGroups = []string{"staff"} }, jwt.MapClaims{"groups": []string{"staff", "x"}}, true},
		{"any of the required groups", func(c *config.OIDCConfig) { c.RequiredGroups = []string{"admins", "staff"} }, jwt.MapClaims{"groups": []string{"staff"}}, true},
		{"group missing", func(c *config.OIDCConfig) { c.RequiredGroups = []string{"admins"} }, jwt.MapClaims{"groups": []string{"staff"}}, false},
		{"no groups claim", func(c *config.OIDCConfig) { c.RequiredGroups = []string{"admins"} }, nil, false},
		{"groups claim of the wrong type", func(c *config.OIDCConfig) { c.RequiredGroups = []string{"admins"} }, jwt.MapClaims{"groups": 7}, false},
		{"single-string groups claim", func(c *config.OIDCConfig) { c.RequiredGroups = []string{"admins"} }, jwt.MapClaims{"groups": "admins"}, true},
		{"group match is case-sensitive", func(c *config.OIDCConfig) { c.RequiredGroups = []string{"Admins"} }, jwt.MapClaims{"groups": []string{"admins"}}, false},
		{"custom groups claim", func(c *config.OIDCConfig) { c.RequiredGroups = []string{"g1"}; c.GroupsClaim = "roles" }, jwt.MapClaims{"roles": []string{"g1"}}, true},
		{"custom groups claim ignores the default one", func(c *config.OIDCConfig) { c.RequiredGroups = []string{"g1"}; c.GroupsClaim = "roles" }, jwt.MapClaims{"groups": []string{"g1"}}, false},
		{"domain and group both required", func(c *config.OIDCConfig) {
			c.AllowedDomains = []string{"example.com"}
			c.RequiredGroups = []string{"staff"}
		}, jwt.MapClaims{"groups": []string{"other"}}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := t13New(t, tc.mutCfg, nil, nil)
			r, _, _ := e.t13Login(t, "/", tc.claims)
			res, err := e.o.Complete(t.Context(), r)
			if tc.allowed {
				if err != nil || res.Principal.Subject == "" {
					t.Fatalf("refused: %v", err)
				}
				return
			}
			if !errors.Is(err, ErrOIDCForbidden) {
				t.Fatalf("err = %v, want ErrOIDCForbidden", err)
			}
			if res.Principal.Subject != "" {
				t.Fatal("a refused identity leaked a principal")
			}
		})
	}
}

func TestOIDCDiscoveryRetry(t *testing.T) {
	clk := &t11Clock{t: time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)}
	idp := t13NewIdP(t, clk)
	idp.discoveryFail = 3

	waits := make(chan time.Duration)
	fire := make(chan chan time.Time) // the test hands out the channel each wait fires on
	timer := func(d time.Duration) (<-chan time.Time, func()) {
		ch := make(chan time.Time, 1)
		waits <- d
		fire <- ch
		return ch, func() {}
	}
	o, err := NewOIDC(t13Config(idp), nil, keyringNew(t, t13Root), WithOIDCClock(clk.Now), WithOIDCTimer(timer))
	if err != nil {
		t.Fatal(err)
	}
	o.Start(context.Background())
	o.Start(context.Background()) // idempotent

	prev := time.Duration(0)
	for i, base := range []time.Duration{time.Second, 2 * time.Second, 4 * time.Second} {
		d := <-waits
		ch := <-fire
		if d < base*8/10 || d > base*12/10 {
			t.Fatalf("wait %d = %v, want %v +-20%%", i, d, base)
		}
		if d <= prev/2 {
			t.Fatalf("backoff did not grow: %v after %v", d, prev)
		}
		prev = d
		if o.Ready() {
			t.Fatal("ready before discovery succeeded")
		}
		if _, _, err := o.Begin("/"); !errors.Is(err, ErrOIDCNotReady) {
			t.Fatalf("Begin while not ready: %v", err)
		}
		ch <- time.Now()
	}
	t13WaitReady(t, o)
	if _, _, err := o.Begin("/"); err != nil {
		t.Fatalf("Begin once ready: %v", err)
	}
	o.Close() // returns: the goroutine has ended
	o.Close() // idempotent
}

func TestOIDCCloseStopsRetry(t *testing.T) {
	clk := &t11Clock{t: time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)}
	idp := t13NewIdP(t, clk)
	idp.discoveryFail = 1 << 30
	entered := make(chan struct{}, 1)
	var stopped sync.WaitGroup
	timer := func(time.Duration) (<-chan time.Time, func()) {
		stopped.Add(1)
		entered <- struct{}{}
		return make(chan time.Time), stopped.Done // never fires
	}
	o, err := NewOIDC(t13Config(idp), nil, keyringNew(t, t13Root), WithOIDCClock(clk.Now), WithOIDCTimer(timer))
	if err != nil {
		t.Fatal(err)
	}
	o.Start(context.Background())
	<-entered
	done := make(chan struct{})
	go func() { o.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Close did not stop the discovery goroutine")
	}
	stopped.Wait() // the timer was stopped
	if o.Ready() {
		t.Fatal("ready")
	}
}

func TestOIDCCancelledContextStopsRetry(t *testing.T) {
	clk := &t11Clock{t: time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)}
	idp := t13NewIdP(t, clk)
	idp.discoveryFail = 1 << 30
	entered := make(chan struct{}, 1)
	o, err := NewOIDC(t13Config(idp), nil, keyringNew(t, t13Root), WithOIDCClock(clk.Now),
		WithOIDCTimer(func(time.Duration) (<-chan time.Time, func()) {
			entered <- struct{}{}
			return make(chan time.Time), func() {}
		}))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	o.Start(ctx)
	<-entered
	cancel()
	done := make(chan struct{})
	go func() { o.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the goroutine outlived its context")
	}
}

func TestOIDCDiscoveryRejections(t *testing.T) {
	cases := []struct {
		name string
		mut  func(*t13IdP)
	}{
		{"issuer mismatch", func(p *t13IdP) { p.issuerLie = "https://evil.example" }},
		{"no token endpoint", func(p *t13IdP) { p.omitEndpoint = "token_endpoint" }},
		{"no authorization endpoint", func(p *t13IdP) { p.omitEndpoint = "authorization_endpoint" }},
		{"no jwks_uri", func(p *t13IdP) { p.omitEndpoint = "jwks_uri" }},
		{"endpoint with credentials", func(p *t13IdP) {
			p.extraDisco = map[string]any{"token_endpoint": "http://user:pw@127.0.0.1:1/token"}
		}},
		{"endpoint on the metadata address", func(p *t13IdP) {
			p.extraDisco = map[string]any{"token_endpoint": "http://169.254.169.254/latest/meta-data"}
		}},
		{"endpoint on another host:port of the same machine", func(p *t13IdP) {
			p.extraDisco = map[string]any{"jwks_uri": p.other.URL + "/jwks"}
		}},
		{"endpoint is not http(s)", func(p *t13IdP) { p.extraDisco = map[string]any{"jwks_uri": "file:///etc/passwd"} }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clk := &t11Clock{t: time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)}
			idp := t13NewIdP(t, clk)
			tc.mut(idp)
			o, err := NewOIDC(t13Config(idp), nil, keyringNew(t, t13Root), WithOIDCClock(clk.Now))
			if err != nil {
				t.Fatal(err)
			}
			if err := o.discover(context.Background()); err == nil || o.Ready() {
				t.Fatalf("discovery accepted a bad document (err=%v)", err)
			}
			if idp.otherHits.Load() != 0 {
				t.Fatal("a request was sent to the unlisted host")
			}
		})
	}
	t.Run("a listed host is accepted", func(t *testing.T) {
		clk := &t11Clock{t: time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)}
		idp := t13NewIdP(t, clk)
		u, _ := url.Parse(idp.other.URL)
		idp.extraDisco = map[string]any{"jwks_uri": idp.other.URL + "/jwks"}
		cfg := t13Config(idp)
		cfg.AllowedEndpointHosts = []string{u.Hostname()} // same machine, other port: any port of a listed host
		o, err := NewOIDC(cfg, nil, keyringNew(t, t13Root), WithOIDCClock(clk.Now))
		if err != nil {
			t.Fatal(err)
		}
		if err := o.discover(context.Background()); err != nil || !o.Ready() {
			t.Fatalf("listed host refused: %v", err)
		}
	})
	t.Run("discovery document over the size limit", func(t *testing.T) {
		clk := &t11Clock{t: time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)}
		idp := t13NewIdP(t, clk)
		idp.extraDisco = map[string]any{"padding": strings.Repeat("a", 2<<20)}
		o, err := NewOIDC(t13Config(idp), nil, keyringNew(t, t13Root), WithOIDCClock(clk.Now))
		if err != nil {
			t.Fatal(err)
		}
		if err := o.discover(context.Background()); err == nil || o.Ready() {
			t.Fatalf("a 2 MiB discovery document was accepted (err=%v)", err)
		}
	})
}

func TestOIDCEndpointPolicy(t *testing.T) {
	https := &OIDC{issuerHostPort: "idp.example:443", endpointHosts: map[string]bool{"oauth2.googleapis.com": true}}
	plain := &OIDC{issuerHTTP: true, issuerHostPort: "idp.example:80", endpointHosts: map[string]bool{}}
	cases := []struct {
		o        *OIDC
		raw      string
		required bool
		ok       bool
	}{
		{https, "https://idp.example/authorize", true, true},
		{https, "http://idp.example/authorize", true, false},
		{plain, "http://idp.example/authorize", true, true},
		{https, "https://u:p@idp.example/x", true, false},
		{https, "https://idp.example/x#frag", true, false},
		{https, "https:///x", true, false},
		{https, "ftp://idp.example/x", true, false},
		{https, "https://idp.example:443/x", true, true},
		{https, "https://IDP.example/x", true, true},
		{https, "https://idp.example:8443/x", true, false},
		{https, "https://other.example/x", true, false},
		{https, "https://169.254.169.254/latest", true, false},
		{https, "https://oauth2.googleapis.com/token", true, true},
		{https, "https://oauth2.googleapis.com:8443/token", true, true},
		{https, "https://evil.oauth2.googleapis.com/token", true, false},
		{https, "", true, false},
		{https, "", false, true},
	}
	for _, tc := range cases {
		if err := tc.o.checkEndpoint(tc.raw, tc.required); (err == nil) != tc.ok {
			t.Errorf("checkEndpoint(%q, required=%v) = %v, want ok=%v", tc.raw, tc.required, err, tc.ok)
		}
	}
}

func TestOIDCNewValidates(t *testing.T) {
	good := config.OIDCConfig{Issuer: "https://idp.example", ClientID: "c", ClientSecret: "s", RedirectURL: t13Redirect, Scopes: []string{"openid"}}
	kr := keyringNew(t, t13Root)
	if _, err := NewOIDC(good, nil, kr); err != nil {
		t.Fatal(err)
	}
	for name, mut := range map[string]func(*config.OIDCConfig){
		"issuer":       func(c *config.OIDCConfig) { c.Issuer = "javascript:alert(1)" },
		"issuer creds": func(c *config.OIDCConfig) { c.Issuer = "https://u:p@idp.example" },
		"redirect":     func(c *config.OIDCConfig) { c.RedirectURL = "/relative" },
		"client id":    func(c *config.OIDCConfig) { c.ClientID = "" },
		"secret":       func(c *config.OIDCConfig) { c.ClientSecret = "" },
		"openid scope": func(c *config.OIDCConfig) { c.Scopes = []string{"profile"} },
	} {
		c := good
		mut(&c)
		if _, err := NewOIDC(c, nil, kr); !errors.Is(err, ErrOIDCConfig) {
			t.Errorf("%s: err = %v, want ErrOIDCConfig", name, err)
		}
	}
	if _, err := NewOIDC(good, nil, nil); !errors.Is(err, ErrOIDCConfig) {
		t.Errorf("nil keyring: %v", err)
	}
}

func TestOIDCStateMemoryAndCodeShape(t *testing.T) {
	t.Run("the replay memory is bounded, sweeps the expired, then refuses", func(t *testing.T) {
		e := t13New(t, nil, nil, nil)
		e.o.maxUsed = 2
		if !e.o.consume("a") || !e.o.consume("b") {
			t.Fatal("room for two")
		}
		if e.o.consume("c") {
			t.Fatal("a full memory must refuse")
		}
		if e.o.consume("a") {
			t.Fatal("replay accepted")
		}
		e.clk.Add(OIDCStateTTL + 2*time.Minute)
		if !e.o.consume("c") {
			t.Fatal("expired entries were not swept")
		}
	})
	t.Run("a callback without a usable code takes no memory entry", func(t *testing.T) {
		for _, code := range []string{"", strings.Repeat("a", oidcCodeMax+1)} {
			e := t13New(t, nil, nil, nil)
			r, _, _ := e.t13Login(t, "/", nil)
			q := r.URL.Query()
			q.Set("code", code)
			r.URL.RawQuery = q.Encode()
			if _, err := e.o.Complete(t.Context(), r); !errors.Is(err, ErrOIDCExchange) {
				t.Fatalf("err = %v", err)
			}
			if n := len(e.o.used); n != 0 {
				t.Fatalf("%d entries taken by a code-less callback", n)
			}
		}
	})
}
