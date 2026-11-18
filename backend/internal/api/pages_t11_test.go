package api

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

const t11Root = "api-session-root-secret-0123456789abcdef-0123"

type t11Env struct {
	rt      *Router
	ha      *HostAuth
	sess    *auth.SessionManager
	jwt     *auth.PeerJWT
	limiter *auth.AttemptLimiter
	logs    *bytes.Buffer
	ip      netip.Addr
	ipOK    bool
	redir   string
}

type t11BusyPool struct{}

func (t11BusyPool) Verify(context.Context, []byte, []byte, func(bool)) bool { return false }

func t11New(t *testing.T, mut ...func(*HostAuthOptions)) *t11Env {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	pool := auth.NewBcryptWorkerPool(ctx, auth.WithPoolCost(bcrypt.MinCost))
	t.Cleanup(func() { cancel(); pool.Close() })
	users, err := auth.LoadHostUsers(config.HostUsers{
		{Username: "alice", Password: config.Secret("correct-horse"), DisplayName: "Dr. Alice", AllowedRooms: []string{"team-*"}},
		{Username: "bob", Password: config.Secret("battery-staple")},
	}, auth.WithHashCost(bcrypt.MinCost))
	if err != nil {
		t.Fatal(err)
	}
	kr, err := auth.NewKeyring(config.Secret(t11Root))
	if err != nil {
		t.Fatal(err)
	}
	sess, err := auth.NewSessionManager(kr)
	if err != nil {
		t.Fatal(err)
	}
	jwt, err := auth.NewPeerJWT(config.AuthConfig{JWT: config.JWTConfig{Audience: "aedes"}}, kr)
	if err != nil {
		t.Fatal(err)
	}
	e := &t11Env{sess: sess, jwt: jwt, limiter: auth.NewAttemptLimiter(), logs: &bytes.Buffer{}, ip: netip.MustParseAddr("203.0.113.7"), ipOK: true}
	e.rt = NewRouter(Options{Guard: NewGuard(config.APIConfig{}, nil)})
	o := HostAuthOptions{
		Users: users, Pool: pool, Limiter: e.limiter, Sessions: sess, JWT: jwt, PublicURL: "https://aedes.example", Logger: slog.New(slog.DiscardHandler),
		ClientIP: func(*http.Request) (netip.Addr, bool) { return e.ip, e.ipOK },
		Shell:    http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("shell")) }),
		LogoutRedirect: func(http.ResponseWriter, *http.Request, auth.Session) (string, bool) {
			return e.redir, e.redir != ""
		},
	}
	for _, m := range mut {
		m(&o)
	}
	e.ha, err = RegisterHostAuth(e.rt, o)
	if err != nil {
		t.Fatal(err)
	}
	return e
}

func (e *t11Env) do(method, path, ctype, body string, hdr map[string]string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if ctype != "" {
		r.Header.Set("Content-Type", ctype)
	}
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	for _, c := range cookies {
		r.AddCookie(c)
	}
	w := httptest.NewRecorder()
	e.rt.Handler().ServeHTTP(w, r)
	return w
}

func (e *t11Env) login(user, pass string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	b, _ := json.Marshal(map[string]string{"username": user, "password": pass})
	return e.do("POST", "/login", "application/json", string(b), nil, cookies...)
}

func t11Cookie(w *httptest.ResponseRecorder) *http.Cookie {
	for _, c := range w.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			return c
		}
	}
	return nil
}

func t11JSON(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
		t.Fatalf("not JSON: %q", w.Body.String())
	}
	return m
}

func TestLogin(t *testing.T) {
	t.Run("json success", func(t *testing.T) {
		e := t11New(t)
		w := e.login("Alice", "correct-horse")
		if w.Code != 200 {
			t.Fatalf("status %d: %s", w.Code, w.Body)
		}
		m := t11JSON(t, w)
		if m["displayname"] != "Dr. Alice" || len(m["allowedRooms"].([]any)) != 1 || m["allowedRooms"].([]any)[0] != "team-*" {
			t.Fatalf("body = %v", m)
		}
		_, c, err := e.jwt.Verify(m["message"].(string))
		if err != nil || c.Subject != "alice" || len(c.Rooms) != 1 || c.Rooms[0] != "team-*" {
			t.Fatalf("token: %v %+v", err, c)
		}
		ck := t11Cookie(w)
		if ck == nil || !ck.Secure || !ck.HttpOnly || ck.Path != "/" || ck.Domain != "" || ck.SameSite != http.SameSiteLaxMode {
			t.Fatalf("cookie = %+v", ck)
		}
		if s, ok := e.sess.Open(ck.Value); !ok || s.Principal.Subject != "host:alice" || !s.Principal.AllowsRoom("team-a") || s.Principal.AllowsRoom("other") {
			t.Fatalf("session = %+v %v", s, ok)
		}
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("login response must be no-store")
		}
	})

	t.Run("form success", func(t *testing.T) {
		e := t11New(t)
		w := e.do("POST", "/login", "application/x-www-form-urlencoded", "username=bob&password=battery-staple", nil)
		if w.Code != 200 || t11Cookie(w) == nil {
			t.Fatalf("status %d: %s", w.Code, w.Body)
		}
		if t11JSON(t, w)["displayname"] != "bob" {
			t.Fatalf("body = %s", w.Body)
		}
	})

	t.Run("unknown user and wrong password are identical", func(t *testing.T) {
		e := t11New(t)
		a, b := e.login("nobody", "whatever"), e.login("alice", "wrong")
		if a.Code != 401 || b.Code != 401 || t11Cookie(a) != nil || t11Cookie(b) != nil {
			t.Fatalf("status %d %d", a.Code, b.Code)
		}
		ma, mb := t11JSON(t, a), t11JSON(t, b)
		delete(ma, "requestId")
		delete(mb, "requestId")
		ja, _ := json.Marshal(ma)
		jb, _ := json.Marshal(mb)
		if !bytes.Equal(ja, jb) || ma["code"] != "auth.login_failed" {
			t.Fatalf("%s vs %s", ja, jb)
		}
	})

	t.Run("bad bodies", func(t *testing.T) {
		e := t11New(t)
		for _, tc := range []struct {
			name, ctype, body string
			status            int
		}{
			{"unknown field", "application/json", `{"username":"a","password":"b","next":"/x"}`, 400},
			{"wrong type", "application/json", `{"username":1,"password":"b"}`, 400},
			{"empty password", "application/json", `{"username":"a","password":""}`, 400},
			{"missing username", "application/json", `{"password":"b"}`, 400},
			{"long password", "application/json", `{"username":"a","password":"` + strings.Repeat("p", 257) + `"}`, 400},
			{"trailing data", "application/json", `{"username":"a","password":"b"}{}`, 400},
			{"text/plain", "text/plain", `username=a`, 415},
			{"no content type", "", `{}`, 415},
			{"form unknown field", "application/x-www-form-urlencoded", "username=a&password=b&x=1", 400},
			{"form duplicate", "application/x-www-form-urlencoded", "username=a&username=b&password=b", 400},
			{"huge body", "application/json", `{"username":"` + strings.Repeat("a", 20000) + `"}`, 413},
		} {
			if w := e.do("POST", "/login", tc.ctype, tc.body, nil); w.Code != tc.status {
				t.Errorf("%s: status %d, want %d (%s)", tc.name, w.Code, tc.status, w.Body)
			}
		}
		if e.limiter.Len() != 0 {
			t.Fatal("a malformed request was charged to the limiter")
		}
	})

	t.Run("limiter per ip and user", func(t *testing.T) {
		e := t11New(t)
		for i := range 5 {
			if w := e.login("alice", "wrong"); w.Code != 401 {
				t.Fatalf("attempt %d: %d", i, w.Code)
			}
		}
		w := e.login("alice", "correct-horse") // blocked even with the right password
		if w.Code != 429 || t11JSON(t, w)["code"] != "auth.login_blocked" || w.Header().Get("Retry-After") == "" {
			t.Fatalf("status %d: %s", w.Code, w.Body)
		}
		if w := e.login("ALICE", "correct-horse"); w.Code != 429 {
			t.Fatalf("case change bought a fresh budget: %d", w.Code)
		}
		if w := e.login("bob", "battery-staple"); w.Code != 200 {
			t.Fatalf("another user is blocked: %d", w.Code)
		}
		e.ip = netip.MustParseAddr("198.51.100.9")
		if w := e.login("alice", "correct-horse"); w.Code != 200 {
			t.Fatalf("another address is blocked: %d", w.Code)
		}
	})

	t.Run("success resets the counter", func(t *testing.T) {
		e := t11New(t)
		for range 4 {
			e.login("alice", "wrong")
		}
		if w := e.login("alice", "correct-horse"); w.Code != 200 {
			t.Fatal(w.Code)
		}
		for i := range 4 {
			if w := e.login("alice", "wrong"); w.Code != 401 {
				t.Fatalf("attempt %d after reset: %d", i, w.Code)
			}
		}
	})

	t.Run("pool refusal is server.busy and refunded", func(t *testing.T) {
		e := t11New(t, func(o *HostAuthOptions) { o.Pool = t11BusyPool{} })
		for range 8 {
			w := e.login("alice", "correct-horse")
			if w.Code != 503 || t11JSON(t, w)["code"] != "server.busy" {
				t.Fatalf("status %d: %s", w.Code, w.Body)
			}
		}
		if _, blocked := e.limiter.Blocked(auth.UserKey(e.ip, "alice")); blocked {
			t.Fatal("busy responses burned the attempts")
		}
	})

	t.Run("no usable client address", func(t *testing.T) {
		e := t11New(t)
		e.ipOK = false
		if w := e.login("alice", "correct-horse"); w.Code != 403 || t11Cookie(w) != nil {
			t.Fatalf("status %d", w.Code)
		}
		if e.limiter.Len() != 0 {
			t.Fatal("charged to a shared bucket")
		}
	})

	t.Run("cross-origin refused", func(t *testing.T) {
		e := t11New(t)
		for name, h := range map[string]map[string]string{
			"foreign origin":  {"Origin": "https://evil.example"},
			"cross-site":      {"Sec-Fetch-Site": "cross-site"},
			"same-origin xhr": nil,
		} {
			b := `{"username":"alice","password":"correct-horse"}`
			w := e.do("POST", "/login", "application/json", b, h)
			want := 403
			if h == nil {
				want = 200
			}
			if w.Code != want {
				t.Errorf("%s: %d, want %d", name, w.Code, want)
			}
		}
		ok := e.do("POST", "/login", "application/json", `{"username":"bob","password":"battery-staple"}`, map[string]string{"Origin": "https://aedes.example"})
		if ok.Code != 200 {
			t.Fatalf("public origin refused: %d", ok.Code)
		}
	})

	t.Run("rotation revokes the previous session", func(t *testing.T) {
		e := t11New(t)
		first := t11Cookie(e.login("alice", "correct-horse"))
		second := t11Cookie(e.login("alice", "correct-horse", first))
		if _, ok := e.sess.Open(first.Value); ok {
			t.Fatal("old session survived the login")
		}
		s1, _ := e.sess.Open(second.Value)
		if s1.ID == "" {
			t.Fatal("new session invalid")
		}
	})

	t.Run("no secret in logs", func(t *testing.T) {
		lg := newT11Logger(t)
		e := t11New(t, func(o *HostAuthOptions) { o.Logger = lg.l })
		e.login("alice", "wrong-pass-XYZ")
		w := e.login("alice", "correct-horse")
		ck := t11Cookie(w)
		for _, secret := range []string{"wrong-pass-XYZ", "correct-horse", ck.Value, t11JSON(t, w)["message"].(string)} {
			if strings.Contains(lg.buf.String(), secret) {
				t.Fatalf("log contains a secret: %s", lg.buf)
			}
		}
	})
}

func TestHostIdentity(t *testing.T) {
	e := t11New(t)
	tok := t11JSON(t, e.login("alice", "correct-horse"))["message"].(string)
	for _, tc := range []struct {
		name, auth string
		locked     bool
		display    string
	}{
		{"valid", "Bearer " + tok, true, "Dr. Alice"},
		{"lowercase scheme", "bearer " + tok, true, "Dr. Alice"},
		{"missing", "", false, ""},
		{"garbage", "Bearer not-a-token", false, ""},
		{"tampered", "Bearer " + tok + "x", false, ""},
		{"no scheme", tok, false, ""},
	} {
		h := map[string]string{}
		if tc.auth != "" {
			h["Authorization"] = tc.auth
		}
		w := e.do("GET", "/hostIdentity", "", "", h)
		m := t11JSON(t, w)
		if w.Code != 200 || m["locked"] != tc.locked || (tc.display != "" && m["name"] != tc.display) || (!tc.locked && m["name"] != nil) {
			t.Errorf("%s: %d %v", tc.name, w.Code, m)
		}
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: Cache-Control = %q", tc.name, w.Header().Get("Cache-Control"))
		}
	}
	// a token minted under another auth.secret is not valid
	kr2, _ := auth.NewKeyring(config.Secret("another-root-secret-0123456789abcdef-012345"))
	j2, _ := auth.NewPeerJWT(config.AuthConfig{JWT: config.JWTConfig{Audience: "aedes"}}, kr2)
	foreign, _, _ := j2.Issue(auth.PeerTokenSpec{Subject: "alice", Name: "X", AllowedRooms: []string{"*"}})
	if m := t11JSON(t, e.do("GET", "/hostIdentity", "", "", map[string]string{"Authorization": "Bearer " + foreign})); m["locked"] != false {
		t.Fatalf("foreign token locked: %v", m)
	}
}

func TestLoginLogoutLogged(t *testing.T) {
	e := t11New(t)
	ck := t11Cookie(e.login("alice", "correct-horse"))

	if w := e.do("GET", "/logged", "", "", nil); w.Code != 302 || w.Header().Get("Location") != "/login" {
		t.Fatalf("anonymous /logged: %d %q", w.Code, w.Header().Get("Location"))
	}
	if w := e.do("GET", "/logged", "", "", nil, &http.Cookie{Name: ck.Name, Value: ck.Value + "x"}); w.Code != 302 {
		t.Fatalf("tampered cookie /logged: %d", w.Code)
	}
	if w := e.do("GET", "/logged", "", "", nil, ck); w.Code != 200 || w.Body.String() != "shell" {
		t.Fatalf("session /logged: %d %q", w.Code, w.Body)
	}

	for name, h := range map[string]map[string]string{
		"cross-site": {"Sec-Fetch-Site": "cross-site"}, "same-site": {"Sec-Fetch-Site": "same-site"},
		"foreign origin": {"Origin": "https://evil.example"},
	} {
		w := e.do("GET", "/logout", "", "", h, ck)
		if w.Code != 302 || w.Header().Get("Location") != "/" || t11Cookie(w) != nil {
			t.Fatalf("%s logout: %d", name, w.Code)
		}
		if _, ok := e.sess.Open(ck.Value); !ok {
			t.Fatalf("%s logout ended the session", name)
		}
	}
	// own origins and same-origin fetches are fine (checked last: it ends the session)
	ck2 := t11Cookie(e.login("bob", "battery-staple"))
	for name, h := range map[string]map[string]string{
		"public origin": {"Origin": "https://aedes.example"}, "request host": {"Origin": "http://example.com"},
		"same-origin": {"Sec-Fetch-Site": "same-origin"}, "none": nil,
	} {
		c := ck2
		if w := e.do("GET", "/logout", "", "", h, c); t11Cookie(w) == nil {
			t.Fatalf("%s: logout refused", name)
		}
		ck2 = t11Cookie(e.login("bob", "battery-staple"))
	}

	e.redir = "https://idp.example/end?x=1"
	w := e.do("GET", "/logout", "", "", nil, ck)
	cleared := t11Cookie(w)
	if w.Code != 302 || w.Header().Get("Location") != e.redir || cleared == nil || cleared.MaxAge >= 0 || cleared.Value != "" {
		t.Fatalf("logout: %d %q %+v", w.Code, w.Header().Get("Location"), cleared)
	}
	if _, ok := e.sess.Open(ck.Value); ok {
		t.Fatal("logout did not invalidate the session server-side")
	}
	if w := e.do("GET", "/logged", "", "", nil, ck); w.Code != 302 {
		t.Fatalf("stolen copy after logout: %d", w.Code)
	}
	// anonymous logout is harmless and goes home
	e.redir = ""
	if w := e.do("GET", "/logout", "", "", nil); w.Code != 302 || w.Header().Get("Location") != "/" {
		t.Fatalf("anonymous logout: %d %q", w.Code, w.Header().Get("Location"))
	}
}

// TestNoIPGlobalAuth: one client's login never authorises another one behind the
// same address (Fix 6).
func TestNoIPGlobalAuth(t *testing.T) {
	e := t11New(t)
	ck := t11Cookie(e.login("alice", "correct-horse"))
	if w := e.do("GET", "/logged", "", "", nil, ck); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if w := e.do("GET", "/logged", "", "", nil); w.Code != 302 { // same e.ip, no cookie
		t.Fatalf("second client from the same IP was let in: %d", w.Code)
	}
}

func TestLoginSlidingCookie(t *testing.T) {
	now := time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)
	e := t11New(t)
	kr, _ := auth.NewKeyring(config.Secret(t11Root))
	sm, _ := auth.NewSessionManager(kr, auth.WithSessionClock(func() time.Time { return now }))
	e.ha.o.Sessions = sm
	_, val, _ := sm.New(auth.Principal{Subject: "host:alice", Source: auth.SourceHostUser, Rooms: []string{"*"}})
	now = now.Add(10 * time.Minute)
	r := httptest.NewRequest("GET", "/", nil)
	r.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: val})
	w := httptest.NewRecorder()
	if _, ok := e.ha.Session(w, r); !ok || t11Cookie(w) == nil {
		t.Fatal("cookie not slid")
	}
}

func TestLoginRegisterRequiresCollaborators(t *testing.T) {
	rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{}, nil)})
	if _, err := RegisterHostAuth(rt, HostAuthOptions{}); err == nil {
		t.Fatal("registered without collaborators")
	}
}

func TestSafeLocalPath(t *testing.T) {
	for _, tc := range []struct {
		in string
		ok bool
	}{
		{"/logged", true}, {"/join/room-1?a=b#c", true}, {"/", true},
		{"", false}, {"//evil.example", false}, {"/\\evil.example", false}, {"https://evil.example", false},
		{"javascript:alert(1)", false}, {"evil", false}, {"/a\nb", false}, {"/a\\b", false}, {"///x", false},
		{"/%2F%2Fevil", false}, {strings.Repeat("/a", 2000), false},
	} {
		got, ok := SafeLocalPath(tc.in)
		if ok != tc.ok || (!ok && got != "/") || (ok && got != tc.in) {
			t.Errorf("SafeLocalPath(%q) = %q %v", tc.in, got, ok)
		}
	}
}

// TestLoginConcurrent: charge-first means parallel guesses cannot exceed the
// budget: exactly 5 reach bcrypt, the rest are blocked.
func TestLoginConcurrent(t *testing.T) {
	e := t11New(t)
	const n = 12
	codes := make(chan int, n)
	for range n {
		go func() { codes <- e.login("alice", "wrong").Code }()
	}
	got := map[int]int{}
	for range n {
		got[<-codes]++
	}
	if got[401] != 5 || got[429] != n-5 {
		t.Fatalf("codes = %v", got)
	}
}

func TestLoginTooManyRooms(t *testing.T) {
	rooms := make([]string, 0, 200)
	for range 200 {
		rooms = append(rooms, "team-room-name-0123456789")
	}
	e := t11New(t, func(o *HostAuthOptions) {
		u, err := auth.LoadHostUsers(config.HostUsers{{Username: "carol", Password: config.Secret("pw-carol-long"), AllowedRooms: rooms}}, auth.WithHashCost(bcrypt.MinCost))
		if err != nil {
			t.Fatal(err)
		}
		o.Users = u
	})
	w := e.login("carol", "pw-carol-long")
	if w.Code != 403 || t11Cookie(w) != nil || strings.Contains(w.Body.String(), "message\":\"ey") {
		t.Fatalf("status %d cookie %v: %s", w.Code, t11Cookie(w), w.Body)
	}
}
