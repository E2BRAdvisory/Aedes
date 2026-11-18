package api

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

const (
	t13Client   = "aedes-client"
	t13Secret   = "t13-api-client-secret"
	t13Redirect = "https://aedes.example/auth/callback"
)

// t13IdP is a compact fake OpenID provider (see auth/oidc_test.go for the full one).
type t13IdP struct {
	srv *httptest.Server
	key *ecdsa.PrivateKey

	mu            sync.Mutex
	discoveryFail int
	endSession    bool
	codes         map[string]t13Auth
	claims        jwt.MapClaims // overrides for the next tokens
}

type t13Auth struct{ nonce, challenge string }

func t13NewIdP(t *testing.T) *t13IdP {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	p := &t13IdP{key: key, endSession: true, codes: map[string]t13Auth{}}
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.discoveryFail > 0 {
			p.discoveryFail--
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		doc := map[string]any{
			"issuer": p.srv.URL, "authorization_endpoint": p.srv.URL + "/authorize", "token_endpoint": p.srv.URL + "/token",
			"jwks_uri": p.srv.URL + "/jwks", "id_token_signing_alg_values_supported": []string{"ES256"},
		}
		if p.endSession {
			doc["end_session_endpoint"] = p.srv.URL + "/logout"
		}
		_ = json.NewEncoder(w).Encode(doc)
	})
	mux.HandleFunc("/jwks", func(w http.ResponseWriter, _ *http.Request) {
		pub := p.key.PublicKey
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]any{{
			"kty": "EC", "crv": "P-256", "kid": "k1", "alg": "ES256", "use": "sig",
			"x": base64.RawURLEncoding.EncodeToString(pub.X.FillBytes(make([]byte, 32))),
			"y": base64.RawURLEncoding.EncodeToString(pub.Y.FillBytes(make([]byte, 32))),
		}}})
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		defer p.mu.Unlock()
		_ = r.ParseForm()
		a, ok := p.codes[r.PostForm.Get("code")]
		sum := sha256.Sum256([]byte(r.PostForm.Get("code_verifier")))
		if !ok || base64.RawURLEncoding.EncodeToString(sum[:]) != a.challenge {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		now := time.Now()
		claims := jwt.MapClaims{
			"iss": p.srv.URL, "aud": t13Client, "sub": "user-1", "nonce": a.nonce, "name": "Alice Rossi",
			"email": "alice@example.com", "email_verified": true, "iat": now.Unix(), "exp": now.Add(5 * time.Minute).Unix(),
		}
		for k, v := range p.claims {
			claims[k] = v
		}
		tok := jwt.NewWithClaims(jwt.SigningMethodES256, claims)
		tok.Header["kid"] = "k1"
		signed, err := tok.SignedString(p.key)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "at", "token_type": "Bearer", "expires_in": 60, "id_token": signed})
	})
	p.srv = httptest.NewServer(mux)
	t.Cleanup(p.srv.Close)
	return p
}

// authorize plays the user agreeing at the IdP for the authorization URL.
func (p *t13IdP) authorize(authURL string) (code, state string) {
	u, _ := url.Parse(authURL)
	q := u.Query()
	code = "code-" + q.Get("state")[:8]
	p.mu.Lock()
	p.codes[code] = t13Auth{nonce: q.Get("nonce"), challenge: q.Get("code_challenge")}
	p.mu.Unlock()
	return code, q.Get("state")
}

type t13Env struct {
	*t11Env
	idp      *t13IdP
	oidc     *auth.OIDC
	pages    *OIDCPages
	cfg      *config.Config
	tokens   *auth.ServiceTokens
	hits     atomic.Int32 // service-token middleware passes
	flowHits atomic.Int32 // login-class middleware passes
	deny     bool         // the fake IdP answers the authorization request with error=access_denied
	jar      map[string]*http.Cookie
}

type t13Opts struct {
	mutCfg     func(*config.Config)
	presenters []string
	idpDown    int
	noEndSess  bool
	noOIDC     bool
}

func t13New(t *testing.T, o t13Opts) *t13Env {
	t.Helper()
	idp := t13NewIdP(t)
	idp.discoveryFail, idp.endSession = o.idpDown, !o.noEndSess
	cfg := config.Default()
	cfg.Auth.Presenters = o.presenters
	cfg.Auth.OIDC = config.OIDCConfig{
		Enabled: !o.noOIDC, Issuer: idp.srv.URL, ClientID: t13Client, ClientSecret: config.Secret(t13Secret),
		RedirectURL: t13Redirect, Scopes: []string{"openid", "profile", "email"}, LockName: true,
	}
	if o.mutCfg != nil {
		o.mutCfg(cfg)
	}
	e := &t13Env{idp: idp, cfg: cfg, jar: map[string]*http.Cookie{}}
	kr, err := auth.NewKeyring(config.Secret(t11Root))
	if err != nil {
		t.Fatal(err)
	}
	if e.tokens, err = auth.NewServiceTokens(kr); err != nil {
		t.Fatal(err)
	}
	var rel *auth.OIDC
	if cfg.Auth.OIDC.Enabled {
		neverFires := func(time.Duration) (<-chan time.Time, func()) { return make(chan time.Time), func() {} }
		rel, err = auth.NewOIDC(cfg.Auth.OIDC, cfg.Auth.Presenters, kr, auth.WithOIDCTimer(neverFires))
		if err != nil {
			t.Fatal(err)
		}
		rel.Start(context.Background())
		t.Cleanup(rel.Close)
		if o.idpDown == 0 {
			deadline := time.Now().Add(5 * time.Second)
			for !rel.Ready() {
				if time.Now().After(deadline) {
					t.Fatal("discovery did not complete")
				}
				time.Sleep(5 * time.Millisecond)
			}
		}
	}
	e.oidc = rel
	// The pages and the host auth share one router and one session manager; /logout
	// asks the pages where to go.
	e.t11Env = t11New(t, func(h *HostAuthOptions) {
		h.LogoutRedirect = func(w http.ResponseWriter, r *http.Request, s auth.Session) (string, bool) {
			return e.pages.LogoutRedirect(w, r, s)
		}
	})
	counter := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { e.hits.Add(1); next.ServeHTTP(w, r) })
	}
	flowCounter := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { e.flowHits.Add(1); next.ServeHTTP(w, r) })
	}
	e.pages, err = RegisterOIDCPages(e.rt, OIDCPagesOptions{
		OIDC: rel, Sessions: e.sess, Tokens: e.tokens, Config: func() *config.Config { return e.cfg },
		Shell:                  http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("shell")) }),
		ServiceTokenMiddleware: []Middleware{counter}, FlowMiddleware: []Middleware{flowCounter}, PublicURL: "https://aedes.example", Logger: e.ha.o.Logger,
	})
	if err != nil {
		t.Fatal(err)
	}
	return e
}

// get sends a GET with the cookies of the jar, and keeps the cookies it receives.
func (e *t13Env) get(target string, hdr map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, target, nil)
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	for _, c := range e.jar {
		r.AddCookie(c)
	}
	w := httptest.NewRecorder()
	e.rt.Handler().ServeHTTP(w, r)
	for _, c := range w.Result().Cookies() {
		if c.MaxAge < 0 || c.Value == "" {
			delete(e.jar, c.Name)
		} else {
			e.jar[c.Name] = c
		}
	}
	return w
}

// signIn runs the whole flow and returns the callback response.
func (e *t13Env) signIn(t *testing.T, returnTo string, claims jwt.MapClaims) *httptest.ResponseRecorder {
	t.Helper()
	e.idp.mu.Lock()
	e.idp.claims = claims
	e.idp.mu.Unlock()
	w := e.get("/auth/login?returnTo="+url.QueryEscape(returnTo), nil)
	if w.Code != http.StatusFound {
		t.Fatalf("login status %d: %s", w.Code, w.Body)
	}
	code, state := e.idp.authorize(w.Header().Get("Location"))
	return e.get("/auth/callback?"+url.Values{"code": {code}, "state": {state}}.Encode(), nil)
}

func t13Body(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
		t.Fatalf("not JSON: %q", w.Body.String())
	}
	return m
}

func TestOIDCPagesFlow(t *testing.T) {
	t.Run("login, callback, profile, logout with end-session", func(t *testing.T) {
		e := t13New(t, t13Opts{})
		w := e.get("/auth/login?returnTo=%2Fjoin%2Fstandup", nil)
		loc, _ := url.Parse(w.Header().Get("Location"))
		if w.Code != 302 || !strings.HasPrefix(loc.String(), e.idp.srv.URL+"/authorize?") || loc.Query().Get("code_challenge_method") != "S256" ||
			w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("login: %d %v", w.Code, w.Header())
		}
		sc := e.jar["oidc-state"]
		if sc == nil || !sc.HttpOnly || !sc.Secure || sc.SameSite != http.SameSiteLaxMode || sc.Path != "/auth/callback" || sc.MaxAge != 600 {
			t.Fatalf("state cookie = %+v", sc)
		}
		code, state := e.idp.authorize(loc.String())
		w = e.get("/auth/callback?"+url.Values{"code": {code}, "state": {state}}.Encode(), nil)
		if w.Code != 302 || w.Header().Get("Location") != "/join/standup" || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("callback: %d %v", w.Code, w.Header())
		}
		if e.jar["oidc-state"] != nil {
			t.Fatal("the state cookie must be cleared")
		}
		sc = e.jar[auth.SessionCookieName]
		if sc == nil || !sc.HttpOnly || !sc.Secure || sc.Path != "/" || sc.Domain != "" || sc.SameSite != http.SameSiteLaxMode {
			t.Fatalf("session cookie = %+v", sc)
		}
		s, ok := e.sess.Open(sc.Value)
		if !ok || s.Principal.Source != auth.SourceOIDC || !strings.HasPrefix(s.Principal.Subject, "oidc:"+e.idp.srv.URL+"|user-1") ||
			s.Principal.Name != "Alice Rossi" || !s.Principal.LockName {
			t.Fatalf("session = %+v ok=%v", s, ok)
		}
		w = e.get("/profile", nil)
		if m := t13Body(t, w); w.Code != 200 || m["name"] != "Alice Rossi" || m["email"] != "alice@example.com" || m["source"] != "oidc" || m["subject"] != nil {
			t.Fatalf("profile: %d %v", w.Code, m)
		}
		w = e.get("/logout", nil)
		end, _ := url.Parse(w.Header().Get("Location"))
		if w.Code != 302 || end.Host != loc.Host || end.Path != "/logout" || end.Query().Get("client_id") != t13Client ||
			end.Query().Get("post_logout_redirect_uri") != "https://aedes.example/" {
			t.Fatalf("logout: %d %v", w.Code, w.Header())
		}
		if e.get("/profile", nil).Code != 401 {
			t.Fatal("the session survived the logout")
		}
	})

	t.Run("logout without an end-session endpoint goes home", func(t *testing.T) {
		e := t13New(t, t13Opts{noEndSess: true})
		e.signIn(t, "/", nil)
		w := e.get("/logout", nil)
		if w.Code != 302 || w.Header().Get("Location") != "/" {
			t.Fatalf("logout: %d %v", w.Code, w.Header())
		}
	})

	t.Run("logout of a host session never goes to the IdP", func(t *testing.T) {
		e := t13New(t, t13Opts{})
		w := e.login("alice", "correct-horse")
		e.jar[auth.SessionCookieName] = t11Cookie(w)
		w = e.get("/logout", nil)
		if w.Header().Get("Location") != "/" {
			t.Fatalf("Location = %q", w.Header().Get("Location"))
		}
	})

	t.Run("open redirect through returnTo", func(t *testing.T) {
		for _, bad := range []string{"//evil.example/x", "/\\evil.example", "https://evil.example", "javascript:alert(1)", "/a\r\nSet-Cookie: x=1", "evil.example"} {
			e := t13New(t, t13Opts{})
			w := e.signIn(t, bad, nil)
			if w.Code != 302 || w.Header().Get("Location") != "/" {
				t.Fatalf("returnTo %q: %d Location %q", bad, w.Code, w.Header().Get("Location"))
			}
		}
		e := t13New(t, t13Opts{})
		if loc := e.signIn(t, "/newcall?x=1#f", nil).Header().Get("Location"); loc != "/newcall?x=1" && loc != "/newcall?x=1#f" {
			t.Fatalf("a local target was lost: %q", loc)
		}
	})

	t.Run("callback replay and provider errors never reflect text", func(t *testing.T) {
		e := t13New(t, t13Opts{})
		w := e.get("/auth/login", nil)
		code, state := e.idp.authorize(w.Header().Get("Location"))
		cb := "/auth/callback?" + url.Values{"code": {code}, "state": {state}}.Encode()
		cookie := *e.jar["oidc-state"]
		if e.get(cb, nil).Header().Get("Location") != "/" {
			t.Fatal("first callback")
		}
		delete(e.jar, auth.SessionCookieName)
		e.jar["oidc-state"] = &cookie // the browser replays the callback with the old cookie
		w = e.get(cb, nil)
		if w.Header().Get("Location") != "/?auth_error=auth.unauthorized" || e.jar[auth.SessionCookieName] != nil {
			t.Fatalf("replay: %d %v", w.Code, w.Header())
		}

		e = t13New(t, t13Opts{})
		w = e.get("/auth/login", nil)
		_, state = e.idp.authorize(w.Header().Get("Location"))
		w = e.get("/auth/callback?"+url.Values{"error": {"<script>alert(1)</script>"}, "error_description": {"EVIL-TEXT"}, "state": {state}}.Encode(), nil)
		if w.Header().Get("Location") != "/?auth_error=auth.unauthorized" || strings.Contains(w.Body.String(), "EVIL") || strings.Contains(w.Body.String(), "script") {
			t.Fatalf("provider error: %d %v %q", w.Code, w.Header(), w.Body)
		}
		w = e.get("/auth/callback", nil)
		if w.Header().Get("Location") != "/?auth_error=auth.unauthorized" {
			t.Fatalf("no state at all: %v", w.Header())
		}
	})

	t.Run("a refused identity gets the forbidden code and no session", func(t *testing.T) {
		e := t13New(t, t13Opts{mutCfg: func(c *config.Config) { c.Auth.OIDC.AllowedDomains = []string{"corp.test"} }})
		w := e.signIn(t, "/", nil)
		if w.Header().Get("Location") != "/?auth_error=auth.forbidden" || e.jar[auth.SessionCookieName] != nil {
			t.Fatalf("%d %v", w.Code, w.Header())
		}
	})

	t.Run("login while the provider is not ready", func(t *testing.T) {
		e := t13New(t, t13Opts{idpDown: 1 << 30})
		w := e.get("/auth/login", nil)
		if w.Code != 503 || t13Body(t, w)["code"] != "server.unavailable" || w.Header().Get("Retry-After") == "" {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		if e.jar["oidc-state"] != nil {
			t.Fatal("a state cookie was set without a provider")
		}
	})

	t.Run("a new login rotates the session id", func(t *testing.T) {
		e := t13New(t, t13Opts{})
		e.signIn(t, "/", nil)
		first, _ := e.sess.Open(e.jar[auth.SessionCookieName].Value)
		e.signIn(t, "/", nil)
		second, ok := e.sess.Open(e.jar[auth.SessionCookieName].Value)
		if !ok || second.ID == first.ID {
			t.Fatal("session id reused across logins")
		}
	})

	t.Run("the previous session is revoked by the callback", func(t *testing.T) {
		e := t13New(t, t13Opts{})
		e.signIn(t, "/", nil)
		old := *e.jar[auth.SessionCookieName]
		e.signIn(t, "/", nil)
		if _, ok := e.sess.Open(old.Value); ok {
			t.Fatal("the session that was open before the login is still valid")
		}
		if e.get("/profile", nil).Code != 200 {
			t.Fatal("the new session does not work")
		}
	})

	t.Run("the login-class middleware wraps both flow routes", func(t *testing.T) {
		e := t13New(t, t13Opts{})
		before := e.flowHits.Load()
		e.signIn(t, "/", nil)
		if e.flowHits.Load() != before+2 {
			t.Fatalf("flow middleware ran %d times, want 2", e.flowHits.Load()-before)
		}
	})

	t.Run("routes exist only when OIDC is on", func(t *testing.T) {
		e := t13New(t, t13Opts{noOIDC: true})
		if w := e.get("/auth/login", nil); w.Code == 302 {
			t.Fatalf("login route registered without OIDC: %d", w.Code)
		}
	})
}

func TestGuardedPages(t *testing.T) {
	guarded := []string{"/", "/newcall", "/activeRooms", "/customizeRoom"}
	required := func(c *config.Config) { c.Auth.OIDC.Required = true }

	t.Run("not required: every page is served", func(t *testing.T) {
		e := t13New(t, t13Opts{})
		for _, p := range guarded {
			if w := e.get(p, nil); w.Code != 200 || w.Body.String() != "shell" {
				t.Fatalf("%s: %d %q", p, w.Code, w.Body)
			}
		}
	})

	t.Run("required: anonymous goes to the login", func(t *testing.T) {
		e := t13New(t, t13Opts{mutCfg: required})
		for _, p := range guarded {
			w := e.get(p, nil)
			if w.Code != 302 || w.Header().Get("Location") != "/auth/login?returnTo="+url.QueryEscape(p) ||
				w.Header().Get("Cache-Control") != "no-store" || w.Body.String() == "shell" {
				t.Fatalf("%s: %d %v", p, w.Code, w.Header())
			}
		}
		r := httptest.NewRequest(http.MethodHead, "/newcall", nil)
		w := httptest.NewRecorder()
		e.rt.Handler().ServeHTTP(w, r)
		if w.Code != 302 {
			t.Fatalf("HEAD: %d", w.Code)
		}
		if loc := e.get("/activeRooms?q=a%26b", nil).Header().Get("Location"); loc != "/auth/login?returnTo=%2FactiveRooms%3Fq%3Da%2526b" {
			t.Fatalf("query lost in the return target: %q", loc)
		}
	})

	t.Run("required: the login brings the user back", func(t *testing.T) {
		e := t13New(t, t13Opts{mutCfg: required})
		w := e.get("/customizeRoom", nil)
		login := w.Header().Get("Location")
		if w = e.get(login, nil); w.Code != 302 {
			t.Fatal(w.Code)
		}
		code, state := e.idp.authorize(w.Header().Get("Location"))
		if w = e.get("/auth/callback?"+url.Values{"code": {code}, "state": {state}}.Encode(), nil); w.Header().Get("Location") != "/customizeRoom" {
			t.Fatalf("callback Location %q", w.Header().Get("Location"))
		}
		for _, p := range guarded {
			if w := e.get(p, nil); w.Code != 200 || w.Body.String() != "shell" {
				t.Fatalf("%s after login: %d", p, w.Code)
			}
		}
	})

	t.Run("required: only an OIDC session passes", func(t *testing.T) {
		e := t13New(t, t13Opts{mutCfg: required})
		e.jar[auth.SessionCookieName] = t11Cookie(e.login("alice", "correct-horse"))
		if w := e.get("/", nil); w.Code != 302 {
			t.Fatalf("a host-user session passed the OIDC guard: %d", w.Code)
		}
		e.jar[auth.SessionCookieName] = &http.Cookie{Name: auth.SessionCookieName, Value: "forged"}
		if w := e.get("/", nil); w.Code != 302 {
			t.Fatalf("a forged cookie passed the guard: %d", w.Code)
		}
	})

	t.Run("required but OIDC disabled: no guard", func(t *testing.T) {
		e := t13New(t, t13Opts{noOIDC: true, mutCfg: required})
		if w := e.get("/", nil); w.Code != 200 {
			t.Fatalf("%d", w.Code)
		}
	})

	t.Run("required while the provider is down: still guarded", func(t *testing.T) {
		e := t13New(t, t13Opts{idpDown: 1 << 30, mutCfg: required})
		if w := e.get("/newcall", nil); w.Code != 302 {
			t.Fatalf("%d", w.Code)
		}
	})

	t.Run("other pages are untouched", func(t *testing.T) {
		e := t13New(t, t13Opts{mutCfg: required})
		if w := e.get("/join?room=standup", nil); w.Code == 302 && strings.HasPrefix(w.Header().Get("Location"), "/auth/login") {
			t.Fatal("/join must not be guarded")
		}
	})
}

func TestServiceTokenEndpoints(t *testing.T) {
	hostProtected := func(c *config.Config) { c.Access.HostProtected = true }

	t.Run("registration refuses missing collaborators", func(t *testing.T) {
		e := t13New(t, t13Opts{})
		base := OIDCPagesOptions{
			OIDC: e.oidc, Sessions: e.sess, Tokens: e.tokens, Config: func() *config.Config { return e.cfg },
			Shell:                  http.NotFoundHandler(),
			ServiceTokenMiddleware: []Middleware{func(h http.Handler) http.Handler { return h }},
			FlowMiddleware:         []Middleware{func(h http.Handler) http.Handler { return h }},
		}
		for name, mut := range map[string]func(*OIDCPagesOptions){
			"no rate limit":       func(o *OIDCPagesOptions) { o.ServiceTokenMiddleware = nil },
			"empty rate limit":    func(o *OIDCPagesOptions) { o.ServiceTokenMiddleware = []Middleware{} },
			"no flow rate limit":  func(o *OIDCPagesOptions) { o.FlowMiddleware = nil },
			"no sessions":         func(o *OIDCPagesOptions) { o.Sessions = nil },
			"no tokens":           func(o *OIDCPagesOptions) { o.Tokens = nil },
			"no config":           func(o *OIDCPagesOptions) { o.Config = nil },
			"no shell":            func(o *OIDCPagesOptions) { o.Shell = nil },
			"OIDC on but missing": func(o *OIDCPagesOptions) { o.OIDC = nil },
		} {
			o := base
			mut(&o)
			rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{}, nil)})
			if _, err := RegisterOIDCPages(rt, o); err == nil {
				t.Errorf("%s: accepted", name)
			}
		}
		rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{}, nil)})
		if _, err := RegisterOIDCPages(rt, base); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("the rate-limit middleware wraps all three endpoints", func(t *testing.T) {
		e := t13New(t, t13Opts{})
		for _, p := range []string{"/createRoomToken?room=standup", "/oidcPresenterToken?room=standup", "/oidcIdentity"} {
			before := e.hits.Load()
			e.get(p, nil)
			if e.hits.Load() != before+1 {
				t.Fatalf("%s skipped the service_tokens middleware", p)
			}
		}
	})

	t.Run("createRoomToken", func(t *testing.T) {
		t.Run("not required", func(t *testing.T) {
			e := t13New(t, t13Opts{})
			w := e.get("/createRoomToken?room=standup", nil)
			if m := t13Body(t, w); w.Code != 200 || m["required"] != false || m["token"] != nil {
				t.Fatalf("%d %v", w.Code, m)
			}
			if w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("cacheable token response")
			}
		})
		t.Run("anonymous is refused with the same body shape", func(t *testing.T) {
			e := t13New(t, t13Opts{mutCfg: hostProtected})
			w := e.get("/createRoomToken?room=standup", nil)
			if m := t13Body(t, w); w.Code != 403 || m["required"] != true || m["token"] != nil {
				t.Fatalf("%d %v", w.Code, m)
			}
		})
		t.Run("OIDC user may create when allowed", func(t *testing.T) {
			e := t13New(t, t13Opts{mutCfg: hostProtected})
			e.signIn(t, "/", nil)
			w := e.get("/createRoomToken?room=standup", nil)
			m := t13Body(t, w)
			tok, _ := m["token"].(string)
			if room, err := e.tokens.VerifyCreateRoom(tok); w.Code != 200 || m["required"] != true || err != nil || room != "standup" {
				t.Fatalf("%d %v %v %q", w.Code, m, err, room)
			}
		})
		t.Run("OIDC user may not create when allow_create_for_auth_users is off", func(t *testing.T) {
			e := t13New(t, t13Opts{mutCfg: func(c *config.Config) { hostProtected(c); c.Access.AllowCreateForAuthUsers = false }})
			e.signIn(t, "/", nil)
			if w := e.get("/createRoomToken?room=standup", nil); w.Code != 403 {
				t.Fatalf("%d", w.Code)
			}
		})
		t.Run("a presenter may create even when auth users may not", func(t *testing.T) {
			e := t13New(t, t13Opts{presenters: []string{"alice@example.com"}, mutCfg: func(c *config.Config) {
				hostProtected(c)
				c.Access.AllowCreateForAuthUsers = false
			}})
			e.signIn(t, "/", nil)
			if w := e.get("/createRoomToken?room=standup", nil); w.Code != 200 {
				t.Fatalf("%d", w.Code)
			}
		})
		t.Run("an unverified email does not make a presenter", func(t *testing.T) {
			e := t13New(t, t13Opts{presenters: []string{"alice@example.com"}, mutCfg: func(c *config.Config) {
				hostProtected(c)
				c.Access.AllowCreateForAuthUsers = false
			}})
			e.signIn(t, "/", jwt.MapClaims{"email_verified": false})
			if w := e.get("/createRoomToken?room=standup", nil); w.Code != 403 {
				t.Fatalf("%d", w.Code)
			}
		})
		t.Run("host user within its allowed rooms", func(t *testing.T) {
			e := t13New(t, t13Opts{mutCfg: hostProtected})
			e.jar[auth.SessionCookieName] = t11Cookie(e.login("alice", "correct-horse"))
			if w := e.get("/createRoomToken?room=team-a", nil); w.Code != 200 {
				t.Fatalf("allowed room: %d", w.Code)
			}
			if w := e.get("/createRoomToken?room=other", nil); w.Code != 403 {
				t.Fatalf("room outside allowed_rooms: %d", w.Code)
			}
		})
		t.Run("room parameter", func(t *testing.T) {
			e := t13New(t, t13Opts{mutCfg: hostProtected})
			e.signIn(t, "/", nil)
			for _, q := range []string{"", "?room=", "?room=a%20b", "?room=login", "?room=standup~b1-0123456789ab", "?room=standup&room=other", "?room=" + strings.Repeat("a", 65)} {
				w := e.get("/createRoomToken"+q, nil)
				if w.Code != 400 || t13Body(t, w)["code"] != "room.invalid_id" {
					t.Errorf("%q: %d %s", q, w.Code, w.Body)
				}
			}
		})
	})

	t.Run("oidcPresenterToken", func(t *testing.T) {
		t.Run("listed OIDC identity gets a room-bound token", func(t *testing.T) {
			e := t13New(t, t13Opts{presenters: []string{"alice@example.com"}})
			e.signIn(t, "/", nil)
			m := t13Body(t, e.get("/oidcPresenterToken?room=standup", nil))
			tok, _ := m["token"].(string)
			room, p, err := e.tokens.VerifyPresenter(tok)
			if err != nil || room != "standup" || !p.Presenter || !strings.HasPrefix(p.Subject, "oidc:") {
				t.Fatalf("%v %q %+v", err, room, p)
			}
		})
		t.Run("wildcard and sub", func(t *testing.T) {
			for _, list := range [][]string{{"*"}, {"user-1"}} {
				e := t13New(t, t13Opts{presenters: list})
				e.signIn(t, "/", nil)
				if m := t13Body(t, e.get("/oidcPresenterToken?room=standup", nil)); m["token"] == nil {
					t.Fatalf("%v: no token", list)
				}
			}
		})
		t.Run("not listed, anonymous and host sessions get null", func(t *testing.T) {
			e := t13New(t, t13Opts{presenters: []string{"bob@example.com"}})
			if m := t13Body(t, e.get("/oidcPresenterToken?room=standup", nil)); m["token"] != nil {
				t.Fatal("anonymous got a token")
			}
			e.signIn(t, "/", nil)
			if w := e.get("/oidcPresenterToken?room=standup", nil); w.Code != 200 || t13Body(t, w)["token"] != nil {
				t.Fatalf("unlisted: %d %s", w.Code, w.Body)
			}
			e = t13New(t, t13Opts{presenters: []string{"*"}})
			e.jar[auth.SessionCookieName] = t11Cookie(e.login("alice", "correct-horse"))
			if m := t13Body(t, e.get("/oidcPresenterToken?room=standup", nil)); m["token"] != nil {
				t.Fatal("a host session matched auth.presenters")
			}
		})
		t.Run("unverified email never matches", func(t *testing.T) {
			e := t13New(t, t13Opts{presenters: []string{"alice@example.com"}})
			e.signIn(t, "/", jwt.MapClaims{"email_verified": false})
			if m := t13Body(t, e.get("/oidcPresenterToken?room=standup", nil)); m["token"] != nil {
				t.Fatal("token for an unverified email")
			}
		})
		t.Run("bad room", func(t *testing.T) {
			e := t13New(t, t13Opts{presenters: []string{"*"}})
			e.signIn(t, "/", nil)
			if w := e.get("/oidcPresenterToken?room=..%2Fx", nil); w.Code != 400 {
				t.Fatalf("%d", w.Code)
			}
		})
	})

	t.Run("oidcIdentity", func(t *testing.T) {
		t.Run("locked name with a token", func(t *testing.T) {
			e := t13New(t, t13Opts{})
			e.signIn(t, "/", nil)
			m := t13Body(t, e.get("/oidcIdentity", nil))
			tok, _ := m["token"].(string)
			p, err := e.tokens.VerifyIdentity(tok)
			if m["locked"] != true || m["name"] != "Alice Rossi" || err != nil || p.Name != "Alice Rossi" || !p.LockName || p.Source != auth.SourceOIDC ||
				p.Presenter || len(p.Rooms) != 0 {
				t.Fatalf("%v %v %+v", m, err, p)
			}
		})
		t.Run("not locked", func(t *testing.T) {
			e := t13New(t, t13Opts{mutCfg: func(c *config.Config) { c.Auth.OIDC.LockName = false }})
			e.signIn(t, "/", nil)
			if m := t13Body(t, e.get("/oidcIdentity", nil)); m["locked"] != false || m["token"] != nil || m["name"] != nil {
				t.Fatalf("%v", m)
			}
		})
		t.Run("anonymous and host sessions", func(t *testing.T) {
			e := t13New(t, t13Opts{})
			if m := t13Body(t, e.get("/oidcIdentity", nil)); m["locked"] != false {
				t.Fatalf("%v", m)
			}
			e.jar[auth.SessionCookieName] = t11Cookie(e.login("alice", "correct-horse"))
			if m := t13Body(t, e.get("/oidcIdentity", nil)); m["locked"] != false || m["token"] != nil {
				t.Fatalf("host session: %v", m)
			}
		})
		t.Run("no name from the provider means no lock", func(t *testing.T) {
			e := t13New(t, t13Opts{})
			e.signIn(t, "/", jwt.MapClaims{"name": ""})
			if m := t13Body(t, e.get("/oidcIdentity", nil)); m["locked"] != false {
				t.Fatalf("%v", m)
			}
		})
	})

	t.Run("cross-site requests are refused", func(t *testing.T) {
		e := t13New(t, t13Opts{mutCfg: hostProtected, presenters: []string{"*"}})
		e.signIn(t, "/", nil)
		for _, p := range []string{"/createRoomToken?room=standup", "/oidcPresenterToken?room=standup", "/oidcIdentity", "/profile"} {
			for _, h := range []map[string]string{
				{"Sec-Fetch-Site": "cross-site"}, {"Sec-Fetch-Site": "same-site"}, {"Origin": "https://evil.example"},
			} {
				w := e.get(p, h)
				if w.Code != 403 || t13Body(t, w)["code"] != "auth.forbidden" || strings.Contains(w.Body.String(), "token\":\"") {
					t.Errorf("%s %v: %d %s", p, h, w.Code, w.Body)
				}
			}
			for _, h := range []map[string]string{
				nil, {"Sec-Fetch-Site": "same-origin"}, {"Origin": "https://aedes.example"}, {"Origin": "http://example.com"},
			} {
				if h["Origin"] == "http://example.com" {
					h = map[string]string{"Origin": "http://example.com"} // the request host (httptest default)
				}
				if w := e.get(p, h); w.Code != 200 {
					t.Errorf("%s %v: %d", p, h, w.Code)
				}
			}
		}
	})

	t.Run("profile without a session", func(t *testing.T) {
		e := t13New(t, t13Opts{})
		if w := e.get("/profile", nil); w.Code != 401 || t13Body(t, w)["code"] != "auth.unauthorized" {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
	})
}

// follow walks the redirects from target like a browser with an SSO session at the
// IdP: a redirect to the IdP is answered at once with a code (or error=access_denied
// when e.deny), local redirects are followed. It returns the final response and the
// number of requests made.
func (e *t13Env) follow(t *testing.T, target string) (*httptest.ResponseRecorder, int) {
	t.Helper()
	for step := 1; step <= 10; step++ {
		w := e.get(target, nil)
		if w.Code != http.StatusFound {
			return w, step
		}
		loc := w.Header().Get("Location")
		switch {
		case strings.HasPrefix(loc, e.idp.srv.URL+"/authorize?"):
			code, state := e.idp.authorize(loc)
			q := url.Values{"code": {code}, "state": {state}}
			if e.deny {
				q = url.Values{"error": {"access_denied"}, "state": {state}}
			}
			target = "/auth/callback?" + q.Encode()
		case strings.HasPrefix(loc, "/"):
			target = loc
		default:
			t.Fatalf("redirect leaves the app: %q", loc)
		}
	}
	t.Fatal("redirect loop: no final page after 10 requests")
	return nil, 0
}

func TestOIDCRefusedLoginDoesNotLoop(t *testing.T) {
	required := func(c *config.Config) { c.Auth.OIDC.Required = true }
	t.Run("identity outside allowed_domains", func(t *testing.T) {
		e := t13New(t, t13Opts{mutCfg: func(c *config.Config) { required(c); c.Auth.OIDC.AllowedDomains = []string{"corp.test"} }})
		w, steps := e.follow(t, "/")
		if w.Code != 200 || w.Body.String() != "shell" || steps > 6 {
			t.Fatalf("final %d after %d requests", w.Code, steps)
		}
		if e.jar[auth.SessionCookieName] != nil {
			t.Fatal("a refused identity got a session")
		}
	})
	t.Run("provider answers access_denied", func(t *testing.T) {
		e := t13New(t, t13Opts{mutCfg: required})
		e.deny = true
		w, steps := e.follow(t, "/newcall")
		if w.Code != 200 || steps > 6 {
			t.Fatalf("final %d after %d requests", w.Code, steps)
		}
	})
	t.Run("only a registry code is a pass", func(t *testing.T) {
		e := t13New(t, t13Opts{mutCfg: required})
		for q, want := range map[string]int{
			"auth_error=auth.forbidden": 200, "auth_error=auth.unauthorized": 200,
			"auth_error=bogus": 302, "auth_error=": 302, "auth_error=AUTH.FORBIDDEN": 302,
			"auth_error=auth.forbidden&auth_error=auth.forbidden": 302, "auth_error=auth.forbidden&auth_error=x": 302,
			"x=auth_error%3Dauth.forbidden": 302,
		} {
			for _, p := range []string{"/", "/newcall", "/activeRooms"} {
				exp := want
				if p != "/" {
					exp = 302 // the pass is for the landing page only
				}
				if w := e.get(p+"?"+q, nil); w.Code != exp {
					t.Errorf("%s?%s: %d, want %d", p, q, w.Code, exp)
				}
			}
		}
	})
	t.Run("login strips auth_error from the return target", func(t *testing.T) {
		e := t13New(t, t13Opts{})
		w := e.signIn(t, "/newcall?auth_error=auth.forbidden&x=1", nil)
		if got := w.Header().Get("Location"); got != "/newcall?x=1" {
			t.Fatalf("Location = %q", got)
		}
		w = e.signIn(t, "/?auth_error=auth.forbidden", nil)
		if got := w.Header().Get("Location"); got != "/" {
			t.Fatalf("Location = %q", got)
		}
	})
}
