package auth

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

const t11Root = "session-root-secret-0123456789abcdef-0123456789"

type t11Clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *t11Clock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *t11Clock) Add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func t11Manager(t *testing.T, root string, clk *t11Clock, opts ...SessionOption) *SessionManager {
	t.Helper()
	opts = append([]SessionOption{WithSessionClock(clk.Now)}, opts...)
	m, err := NewSessionManager(t10Keyring(t, root), opts...)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func t11Principal(sub string) Principal {
	return Principal{Subject: sub, Name: "Alice", Rooms: []string{"team-*"}, Source: SourceHostUser, LockName: true, CreateRooms: []string{"leak"}}
}

func TestSessionCookie(t *testing.T) {
	clk := &t11Clock{t: time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)}
	m := t11Manager(t, t11Root, clk)
	s, val, err := m.New(t11Principal("host:alice"))
	if err != nil {
		t.Fatal(err)
	}

	t.Run("attributes", func(t *testing.T) {
		c := m.Cookie(val, s)
		if c.Domain != "" || c.Path != "/" || !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode {
			t.Fatalf("flags: %+v", c)
		}
		if !c.Expires.Equal(s.ExpiresAt) || time.Duration(c.MaxAge)*time.Second != s.ExpiresAt.Sub(s.IssuedAt) ||
			!s.ExpiresAt.Equal(clk.Now().Add(12*time.Hour)) {
			t.Fatalf("Max-Age/Expires %v/%d vs session %v..%v", c.Expires, c.MaxAge, s.IssuedAt, s.ExpiresAt)
		}
		if c.Name != "__Host-aedes_sess" || c.Path != "/" || c.Domain != "" || !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode {
			t.Fatalf("cookie = %+v", c)
		}
		if c.MaxAge != int((12 * time.Hour).Seconds()) {
			t.Fatalf("MaxAge = %d", c.MaxAge)
		}
		w := httptest.NewRecorder()
		http.SetCookie(w, c)
		if h := w.Header().Get("Set-Cookie"); !strings.Contains(h, "SameSite=Lax") || strings.Contains(h, "Domain") {
			t.Fatalf("Set-Cookie = %q", h)
		}
		cl := ClearCookie()
		w = httptest.NewRecorder()
		http.SetCookie(w, cl)
		if h := w.Header().Get("Set-Cookie"); !strings.Contains(h, "Max-Age=0") || !strings.Contains(h, "Secure") || !strings.Contains(h, "HttpOnly") {
			t.Fatalf("clear = %q", h)
		}
	})

	t.Run("sealed", func(t *testing.T) {
		for _, plain := range []string{"alice", "Alice", "team-", "host_user"} {
			if strings.Contains(val, plain) {
				t.Fatalf("cookie value shows %q", plain)
			}
		}
		got, ok := m.Open(val)
		if !ok || got.Principal.Subject != "host:alice" || got.Principal.Name != "Alice" || !got.Principal.LockName ||
			got.ID != s.ID || len(got.Principal.Rooms) != 1 || got.Principal.Rooms[0] != "team-*" {
			t.Fatalf("Open = %+v %v", got, ok)
		}
		if got.Principal.CreateRooms != nil {
			t.Fatal("CreateRooms must never be carried by a cookie")
		}
	})

	t.Run("tamper is anonymous", func(t *testing.T) {
		// every position, every other alphabet character (this includes the
		// substitutions that only change the unused bits of the last character)
		const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
		for i := range val {
			for _, c := range []byte(alphabet) {
				if c == val[i] {
					continue
				}
				b := []byte(val)
				b[i] = c
				if _, ok := m.Open(string(b)); ok {
					t.Fatalf("substitution %q at %d accepted", c, i)
				}
			}
		}
		for _, bad := range []string{"", "!!!", val[:10], val + "A", strings.Repeat("A", 5000)} {
			if _, ok := m.Open(bad); ok {
				t.Fatalf("%q accepted", bad[:min(len(bad), 12)])
			}
		}
	})

	t.Run("rotated secret invalidates", func(t *testing.T) {
		other := t11Manager(t, "another-root-secret-0123456789abcdef-012345", clk)
		if _, ok := other.Open(val); ok {
			t.Fatal("cookie opened under another auth.secret")
		}
	})

	t.Run("other purpose key does not open", func(t *testing.T) {
		// a value sealed with the jwt-peer subkey must not open as a session
		kr := t10Keyring(t, t11Root)
		fake := t11Manager(t, t11Root, clk)
		a, err := newAEAD(kr.Key(PurposeJWTPeer))
		if err != nil {
			t.Fatal(err)
		}
		fake.aead = a
		_, v, _ := fake.New(t11Principal("host:alice"))
		if _, ok := m.Open(v); ok {
			t.Fatal("cookie sealed with another purpose key accepted")
		}
	})

	t.Run("anonymous principal refused", func(t *testing.T) {
		if _, _, err := m.New(Principal{}); err == nil {
			t.Fatal("anonymous session created")
		}
	})
}

func TestSessionCookieSliding(t *testing.T) {
	clk := &t11Clock{t: time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)}
	m := t11Manager(t, t11Root, clk)
	s, val, _ := m.New(t11Principal("host:alice"))

	if _, _, renewed := m.Renew(s); renewed {
		t.Fatal("renewed a fresh cookie")
	}
	clk.Add(6 * time.Minute)
	n, v2, renewed := m.Renew(s)
	if !renewed || v2 == val || n.ID != s.ID || !n.ExpiresAt.Equal(clk.Now().Truncate(time.Second).Add(12*time.Hour)) {
		t.Fatalf("renew = %+v %v", n, renewed)
	}
	// the old copy still works until its own expiry; the new one outlives it
	clk.Add(11*time.Hour + 56*time.Minute) // t=12h02m: old expired, new valid
	if _, ok := m.Open(val); ok {
		t.Fatal("expired copy accepted")
	}
	if _, ok := m.Open(v2); !ok {
		t.Fatal("renewed copy rejected")
	}
	// absolute cap: keep sliding until Born+7d, then it must die
	cur, curVal := n, v2
	for range 40 {
		clk.Add(10 * time.Hour)
		o, ok := m.Open(curVal)
		if !ok {
			break
		}
		if nn, vv, r := m.Renew(o); r {
			cur, curVal = nn, vv
		}
	}
	clk.Add(time.Hour)
	if _, ok := m.Open(curVal); ok {
		t.Fatalf("session outlived the absolute maximum: %+v", cur)
	}
}

func TestSessionCookieRevoke(t *testing.T) {
	clk := &t11Clock{t: time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)}
	m := t11Manager(t, t11Root, clk, WithSessionMaxRevoked(3))
	s, val, _ := m.New(t11Principal("host:alice"))
	m.Revoke(s)
	if _, ok := m.Open(val); ok {
		t.Fatal("revoked session accepted")
	}
	// ids are fresh at every login (no fixation)
	s2, _, _ := m.New(t11Principal("host:alice"))
	if s2.ID == s.ID {
		t.Fatal("session id reused")
	}
	// the list is bounded and swept without a goroutine
	for range 10 {
		x, _, _ := m.New(t11Principal("host:alice"))
		m.Revoke(x)
	}
	if n := m.Revoked(); n > 3 {
		t.Fatalf("revoked = %d, want at most the cap 3", n)
	}
	if m.EpochRaises() == 0 {
		t.Fatal("overflow did not raise the epoch")
	}
	if _, ok := m.Open(val); ok {
		t.Fatal("the first revoked session came back after overflow")
	}
	clk.Add(13 * time.Hour)
	if n := m.Revoked(); n != 0 {
		t.Fatalf("revoked after ttl = %d", n)
	}
}

// TestNoIPGlobalAuth: authentication is the cookie, not the address (Fix 6).
func TestNoIPGlobalAuth(t *testing.T) {
	clk := &t11Clock{t: time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)}
	m := t11Manager(t, t11Root, clk)
	_, val, _ := m.New(t11Principal("host:alice"))

	login := httptest.NewRequest("GET", "/", nil)
	login.RemoteAddr = "203.0.113.7:1111"
	login.AddCookie(&http.Cookie{Name: SessionCookieName, Value: val})
	if _, ok := m.FromRequest(login); !ok {
		t.Fatal("the logged-in client is not authenticated")
	}
	second := httptest.NewRequest("GET", "/", nil) // same IP, no cookie
	second.RemoteAddr = "203.0.113.7:2222"
	if _, ok := m.FromRequest(second); ok {
		t.Fatal("a second client behind the same IP is authenticated")
	}
	// a cookie of another session identifies another principal
	_, val2, _ := m.New(t11Principal("host:bob"))
	third := httptest.NewRequest("GET", "/", nil)
	third.RemoteAddr = "203.0.113.7:3333"
	third.AddCookie(&http.Cookie{Name: SessionCookieName, Value: val2})
	if s, ok := m.FromRequest(third); !ok || s.Principal.Subject != "host:bob" {
		t.Fatalf("session = %+v %v", s, ok)
	}
}

func TestSessionCookieTooLarge(t *testing.T) {
	clk := &t11Clock{t: time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)}
	m := t11Manager(t, t11Root, clk)
	p := t11Principal("host:alice")
	for range 200 {
		p.Rooms = append(p.Rooms, "team-room-name-0123456789")
	}
	if _, v, err := m.New(p); !errors.Is(err, ErrSessionTooLarge) || v != "" {
		t.Fatalf("err = %v", err)
	}
	// a normal principal still fits, with room to spare for the name
	if _, v, err := m.New(t11Principal("host:alice")); err != nil || len(v)+len(SessionCookieName)+1 > 4096 {
		t.Fatal(err)
	}
}

// A full revocation list raises the epoch without resurrecting old revocations.
func TestSessionCookieEpochKeepsOthers(t *testing.T) {
	clk := &t11Clock{t: time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)}
	m := t11Manager(t, t11Root, clk, WithSessionMaxRevoked(2))
	s1, v1, _ := m.New(t11Principal("host:a"))
	s2, _, _ := m.New(t11Principal("host:b"))
	s3, _, _ := m.New(t11Principal("host:c"))
	m.Revoke(s1)
	m.Revoke(s2)
	m.Revoke(s3) // list full: epoch raised
	if _, ok := m.Open(v1); ok {
		t.Fatal("first revoked session valid again")
	}
	clk.Add(time.Minute)
	_, v4, _ := m.New(t11Principal("host:d"))
	if _, ok := m.Open(v4); !ok {
		t.Fatal("a session born after the epoch was revoked")
	}
}
