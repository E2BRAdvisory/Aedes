package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/signaling"
)

// t13IdP is a compact fake OpenID provider (made-up values only).
type t13IdP struct {
	srv   *httptest.Server
	key   *ecdsa.PrivateKey
	mu    sync.Mutex
	codes map[string][2]string // code -> nonce, challenge
}

func t13NewIdP(t *testing.T) *t13IdP {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	p := &t13IdP{key: key, codes: map[string][2]string{}}
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer": p.srv.URL, "authorization_endpoint": p.srv.URL + "/authorize", "token_endpoint": p.srv.URL + "/token",
			"jwks_uri": p.srv.URL + "/jwks", "end_session_endpoint": p.srv.URL + "/logout",
			"id_token_signing_alg_values_supported": []string{"ES256"},
		})
	})
	mux.HandleFunc("/jwks", func(w http.ResponseWriter, _ *http.Request) {
		pub := key.PublicKey
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]any{{
			"kty": "EC", "crv": "P-256", "kid": "k1", "alg": "ES256", "use": "sig",
			"x": base64.RawURLEncoding.EncodeToString(pub.X.FillBytes(make([]byte, 32))),
			"y": base64.RawURLEncoding.EncodeToString(pub.Y.FillBytes(make([]byte, 32))),
		}}})
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		p.mu.Lock()
		c, ok := p.codes[r.PostForm.Get("code")]
		p.mu.Unlock()
		sum := sha256.Sum256([]byte(r.PostForm.Get("code_verifier")))
		if !ok || base64.RawURLEncoding.EncodeToString(sum[:]) != c[1] {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		now := time.Now()
		tok := jwt.NewWithClaims(jwt.SigningMethodES256, jwt.MapClaims{
			"iss": p.srv.URL, "aud": "aedes-test", "sub": "user-1", "nonce": c[0], "name": "Alice Rossi",
			"email": "alice@example.com", "email_verified": true, "iat": now.Unix(), "exp": now.Add(5 * time.Minute).Unix(),
		})
		tok.Header["kid"] = "k1"
		signed, err := tok.SignedString(key)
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

func (p *t13IdP) authorize(authURL string) (code, state string) {
	u, _ := url.Parse(authURL)
	q := u.Query()
	code = "code-" + q.Get("state")[:10]
	p.mu.Lock()
	p.codes[code] = [2]string{q.Get("nonce"), q.Get("code_challenge")}
	p.mu.Unlock()
	return code, q.Get("state")
}

// t13Config is a whole configuration with OIDC on (issuer given) or off (issuer "").
func t13Config(issuer, oidcExtra string) func(listen, secret, token string) string {
	return func(listen, secret, token string) string {
		oidc, access := "", ""
		if issuer != "" {
			access = "access:\n  host_protected: true\n"
			oidc = fmt.Sprintf(`  oidc:
    enabled: true
    issuer: %s
    client_id: aedes-test
    client_secret: made-up-client-secret-for-tests
    redirect_url: http://127.0.0.1/auth/callback
    lock_name: true
%s`, issuer, oidcExtra)
		}
		return fmt.Sprintf(`server:
  listen: %s
  public_url: http://127.0.0.1
  shutdown_timeout: 3s
log:
  level: info
  format: text
auth:
  secret: %s
  presenters: ["alice@example.com"]
%s
%s
observability:
  metrics:
    enabled: true
    token: %s
`, listen, secret, oidc, access, token)
	}
}

func t13Cookie(r reply, name string) string {
	for _, c := range (&http.Response{Header: r.Header}).Cookies() {
		if c.Name == name && c.MaxAge >= 0 && c.Value != "" {
			return name + "=" + c.Value
		}
	}
	return ""
}

func t13WaitReady(t *testing.T, ts *testServer) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		if r, _ := ts.get("/readyz"); r.StatusCode == 200 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("/readyz never became 200:\n%s", ts.log.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// The state cookie and the code of the last t13SignIn, for the log assertions.
var t13State, t13Code string

// t13SignIn runs the code flow and returns the session cookie ("name=value").
func t13SignIn(t *testing.T, ts *testServer, idp *t13IdP, returnTo string) string {
	t.Helper()
	r, _ := ts.get("/auth/login?returnTo=" + url.QueryEscape(returnTo))
	loc := r.Header.Get("Location")
	if r.StatusCode != 302 || !strings.HasPrefix(loc, idp.srv.URL+"/authorize?") {
		t.Fatalf("/auth/login: %d %q", r.StatusCode, loc)
	}
	state := t13Cookie(r, "oidc-state")
	if state == "" {
		t.Fatal("no state cookie")
	}
	code, st := idp.authorize(loc)
	t13State, t13Code = state, code
	r, _ = ts.get("/auth/callback?"+url.Values{"code": {code}, "state": {st}}.Encode(), "Cookie", state)
	if r.StatusCode != 302 || r.Header.Get("Location") != returnTo {
		t.Fatalf("/auth/callback: %d %q", r.StatusCode, r.Header.Get("Location"))
	}
	sess := t13Cookie(r, auth.SessionCookieName)
	if sess == "" {
		t.Fatal("no session cookie")
	}
	return sess
}

func TestMainOIDCEndToEnd(t *testing.T) {
	idp := t13NewIdP(t)
	var tickets *signaling.TicketRegistry
	ts := startServerWith(t, t13Config(idp.srv.URL, "    required: true\n"), hooks{OnTickets: func(r *signaling.TicketRegistry) { tickets = r }})
	t13WaitReady(t, ts)

	// Guarded pages go to the login, in every spelling the bundle handler serves.
	for _, p := range []string{"/", "/newcall", "/activeRooms", "/customizeRoom", "/newcall%2F"} {
		r, _ := ts.get(p)
		if r.StatusCode != 302 || !strings.HasPrefix(r.Header.Get("Location"), "/auth/login?returnTo=") {
			t.Errorf("%s anonymous: %d %q", p, r.StatusCode, r.Header.Get("Location"))
		}
	}
	if r, _ := ts.get("/join?room=standup"); r.StatusCode == 302 && strings.HasPrefix(r.Header.Get("Location"), "/auth/login") {
		t.Error("/join must not be guarded")
	}

	sess := t13SignIn(t, ts, idp, "/newcall")
	if r, _ := ts.get("/newcall", "Cookie", sess); r.StatusCode != 200 {
		t.Fatalf("/newcall with a session: %d", r.StatusCode)
	}
	if _, body := ts.get("/profile", "Cookie", sess); jsonField(t, body, "name") != "Alice Rossi" || jsonField(t, body, "source") != "oidc" {
		t.Fatalf("/profile: %s", body)
	}

	// Service tokens from the three endpoints are accepted by the mint (R12) and the
	// identity it captures is the OIDC one.
	_, body := ts.get("/oidcIdentity", "Cookie", sess)
	identity, _ := jsonField(t, body, "token").(string)
	if jsonField(t, body, "locked") != true || identity == "" {
		t.Fatalf("/oidcIdentity: %s", body)
	}
	_, body = ts.get("/createRoomToken?room=standup", "Cookie", sess)
	createRoom, _ := jsonField(t, body, "token").(string)
	if jsonField(t, body, "required") != true || createRoom == "" {
		t.Fatalf("/createRoomToken: %s", body)
	}
	_, body = ts.get("/oidcPresenterToken?room=standup", "Cookie", sess)
	presenter, _ := jsonField(t, body, "token").(string)
	if presenter == "" {
		t.Fatalf("/oidcPresenterToken: %s", body)
	}
	mint := func(tokens map[string]string, hdr ...string) (reply, string) {
		b, _ := json.Marshal(map[string]any{"serviceTokens": tokens})
		return ts.do(http.MethodPost, "/api/v1/session/connect-token", string(b), hdr...)
	}
	r, body := mint(map[string]string{"identity": identity, "presenter": presenter, "createRoom": createRoom}, "Cookie", sess)
	if r.StatusCode != 200 {
		t.Fatalf("connect-token: %d %s", r.StatusCode, body)
	}
	ticket, _ := jsonField(t, body, "ticket").(string)
	id, err := tickets.Consume(ticket, netip.MustParseAddr("127.0.0.1"))
	if err != nil {
		t.Fatal(err)
	}
	p := id.Principal
	if p.Source != auth.SourceOIDC || !strings.HasPrefix(p.Subject, "oidc:"+idp.srv.URL+"|user-1") || p.Name != "Alice Rossi" || !p.LockName ||
		p.Email != "alice@example.com" || id.PresenterRoom != "standup" || len(p.CreateRooms) != 1 || p.CreateRooms[0] != "standup" {
		t.Fatalf("captured identity = %+v presenterRoom=%q", id, id.PresenterRoom)
	}
	// A token of another purpose in a slot, and the identity token without the session, are refused.
	if r, _ := mint(map[string]string{"presenter": createRoom}, "Cookie", sess); r.StatusCode != 401 {
		t.Errorf("a createRoom token in the presenter slot: %d", r.StatusCode)
	}
	if r, _ := mint(map[string]string{"identity": identity + "x"}, "Cookie", sess); r.StatusCode != 401 {
		t.Errorf("a tampered identity token: %d", r.StatusCode)
	}

	// The guarded pages other than "/" ignore auth_error.
	for _, p := range []string{"/newcall", "/activeRooms", "/customizeRoom"} {
		if r, _ := ts.get(p + "?auth_error=auth.forbidden"); r.StatusCode != 302 {
			t.Errorf("%s?auth_error: %d, want 302", p, r.StatusCode)
		}
	}
	if r, _ := ts.get("/?auth_error=auth.forbidden"); r.StatusCode != 200 {
		t.Errorf("landing page with auth_error: %d", r.StatusCode)
	}

	// Nothing secret reached the log, at start-up or after the whole flow.
	logs := ts.log.String()
	for name, secret := range map[string]string{"client secret": "made-up-client-secret-for-tests", "state cookie": strings.TrimPrefix(t13State, "oidc-state="),
		"code": t13Code, "id_token": "eyJ", "session": strings.TrimPrefix(sess, auth.SessionCookieName+"=")} {
		if secret != "" && strings.Contains(logs, secret) {
			t.Errorf("the %s is in the logs", name)
		}
	}

	// Logout revokes the session and goes to the end-session endpoint.
	r, _ = ts.get("/logout", "Cookie", sess)
	if loc := r.Header.Get("Location"); r.StatusCode != 302 || !strings.HasPrefix(loc, idp.srv.URL+"/logout?") {
		t.Fatalf("/logout: %d %q", r.StatusCode, loc)
	}
	if r, _ := ts.get("/profile", "Cookie", sess); r.StatusCode != 401 {
		t.Fatalf("the session survived the logout: %d", r.StatusCode)
	}
}

func TestMainOIDCRefusedLoginDoesNotLoop(t *testing.T) {
	idp := t13NewIdP(t)
	ts := startServerWith(t, t13Config(idp.srv.URL, "    required: true\n    allowed_domains: [corp.test]\n"), hooks{})
	t13WaitReady(t, ts)
	target, cookies := "/newcall", ""
	for step := 1; step <= 8; step++ {
		var hdr []string
		if cookies != "" {
			hdr = []string{"Cookie", cookies}
		}
		r, _ := ts.get(target, hdr...)
		if r.StatusCode == 200 {
			if t13Cookie(r, auth.SessionCookieName) != "" || strings.Contains(cookies, auth.SessionCookieName) {
				t.Fatal("a refused identity got a session")
			}
			return
		}
		loc := r.Header.Get("Location")
		if r.StatusCode != 302 {
			t.Fatalf("step %d: %d", step, r.StatusCode)
		}
		if c := t13Cookie(r, "oidc-state"); c != "" {
			cookies = c
		}
		if strings.HasPrefix(loc, idp.srv.URL+"/authorize?") {
			code, st := idp.authorize(loc)
			target = "/auth/callback?" + url.Values{"code": {code}, "state": {st}}.Encode()
		} else {
			target = loc
		}
	}
	t.Fatal("redirect loop")
}

func TestMainOIDCUnreachableProviderKeepsServerUpButNotReady(t *testing.T) {
	ts := startServerWith(t, t13Config("http://127.0.0.1:1", ""), hooks{})
	r, body := ts.get("/readyz")
	if r.StatusCode != 503 || !strings.Contains(body, "oidc") {
		t.Fatalf("/readyz = %d %s", r.StatusCode, body)
	}
	if r, _ := ts.get("/healthz"); r.StatusCode != 200 {
		t.Fatalf("/healthz = %d: the process must stay alive", r.StatusCode)
	}
	if r, _ := ts.get("/auth/login"); r.StatusCode != 503 {
		t.Fatalf("/auth/login = %d, want 503", r.StatusCode)
	}
	if r, _ := ts.get("/newcall"); r.StatusCode != 200 {
		t.Fatalf("a page that is not required stays served: %d", r.StatusCode)
	}
	// The cleanup stops the server; TestMain (goleak) fails the package if the retry goroutine outlives it.
}

func TestMainOIDCOffLeavesNoOIDCRoutes(t *testing.T) {
	ts := startServerWith(t, t13Config("", ""), hooks{})
	// The web fallback answers a real 404 for the OIDC-only routes.
	for _, p := range []string{"/auth/login", "/auth/callback"} {
		if r, _ := ts.get(p); r.StatusCode != 404 {
			t.Errorf("%s with OIDC off: %d, want 404", p, r.StatusCode)
		}
	}
	r, body := ts.get("/readyz")
	if r.StatusCode != 200 || strings.Contains(body, "oidc") {
		t.Fatalf("/readyz = %d %s", r.StatusCode, body)
	}
	if r, _ := ts.get("/newcall"); r.StatusCode != 200 {
		t.Fatalf("/newcall = %d", r.StatusCode)
	}
	if _, body := ts.get("/oidcIdentity"); jsonField(t, body, "locked") != false {
		t.Fatalf("/oidcIdentity: %s", body)
	}
	if r, _ := ts.get("/profile"); r.StatusCode != 401 {
		t.Fatalf("/profile = %d", r.StatusCode)
	}
}
