package signaling

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// t07Conn is a minimal room.PeerConn.
type t07Conn struct{ _ byte }

func (*t07Conn) ID() room.ConnID                  { return "c" }
func (*t07Conn) Send(room.OutboundFrame) bool     { return true }
func (*t07Conn) Close(protocol.CloseCode, string) {}
func (*t07Conn) RemoteIP() netip.Addr             { return netip.Addr{} }

func TestHandlerGracefulClose(t *testing.T) {
	for code, want := range map[int]bool{
		-1: true, 1006: true, 1009: true, 1011: true, 4008: true, 4013: true,
		1000: false, 1001: false, 4000: false, 4004: false, 4005: false, 4006: false, 4009: false, 4010: false, 4011: false, 4012: false,
	} {
		if got := gracefulClose(code); got != want {
			t.Errorf("gracefulClose(%d) = %v, want %v", code, got, want)
		}
	}
}

// ---- session registry ----

func t07Registry(opts ...SessionRegistryOption) (*SessionRegistry, *room.FakeClock, *[]string) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	var ended []string
	var mu sync.Mutex
	opts = append(opts, WithSessionEnded(func(s *Session) { mu.Lock(); ended = append(ended, s.ID()); mu.Unlock() }))
	return NewSessionRegistry(clk, opts...), clk, &ended
}

func TestHandlerSessionRegistry(t *testing.T) {
	anon := auth.ConnectIdentity{}
	t.Run("create stores only a hash", func(t *testing.T) {
		r, _, _ := t07Registry()
		s, tok, err := r.Create(anon, netip.MustParseAddr("192.0.2.1"), &t07Conn{}, "app/1")
		if err != nil {
			t.Fatal(err)
		}
		if !protocol.IsBase64URL32(tok) || s.ID() == "" || s.PeerID() == "" || s.ID() == s.PeerID() {
			t.Fatalf("token %q ids %q %q", tok, s.ID(), s.PeerID())
		}
		if v := protocol.NewValidator().UUIDv7("peerId", s.PeerID()); v != nil {
			t.Fatalf("peer id is not a UUIDv7: %v", v)
		}
		want := sha256.Sum256([]byte(tok))
		s.mu.Lock()
		got := s.resume
		s.mu.Unlock()
		if !got.equal(want) {
			t.Fatal("stored hash is not SHA-256(token)")
		}
		if _, ok := r.byResume[resumeHash{}]; ok {
			t.Fatal("zero hash present")
		}
	})
	t.Run("ceiling", func(t *testing.T) {
		r, _, _ := t07Registry(WithMaxSessions(2))
		for i := 0; i < 2; i++ {
			if _, _, err := r.Create(anon, netip.Addr{}, &t07Conn{}, ""); err != nil {
				t.Fatal(err)
			}
		}
		if _, _, err := r.Create(anon, netip.Addr{}, &t07Conn{}, ""); !errors.Is(err, ErrSessionsBusy) {
			t.Fatalf("err %v, want ErrSessionsBusy", err)
		}
		if r.Len() != 2 {
			t.Fatalf("len %d", r.Len())
		}
	})
	t.Run("end frees the slot and is idempotent", func(t *testing.T) {
		r, _, ended := t07Registry(WithMaxSessions(1))
		s, _, _ := r.Create(anon, netip.Addr{}, &t07Conn{}, "")
		r.End(s)
		r.End(s)
		if len(*ended) != 1 || r.Len() != 0 || !s.Ended() {
			t.Fatalf("ended=%v len=%d", *ended, r.Len())
		}
		if _, _, err := r.Create(anon, netip.Addr{}, &t07Conn{}, ""); err != nil {
			t.Fatal(err)
		}
		s.SetMembership(t07Member{"r"})
		if s.Membership() != nil {
			t.Fatal("membership set on an ended session")
		}
	})
	t.Run("grace, resume, supersede, expiry", func(t *testing.T) {
		r, clk, ended := t07Registry()
		c1, c2 := &t07Conn{}, &t07Conn{}
		s, tok, _ := r.Create(anon, netip.Addr{}, c1, "")
		s.SetMembership(t07Member{"room1"})
		if !r.Detach(s, c1, true) || !s.InGrace() || s.Conn() != nil || s.Membership() == nil {
			t.Fatal("detach")
		}
		if r.Detach(s, c1, true) {
			t.Fatal("a second detach of the same connection must be a no-op")
		}
		got, tok2, old, err := r.Resume(tok, anon, c2, "v2")
		if err != nil || got != s || old != nil || tok2 == tok || s.Conn() != c2 || s.ClientVersion() != "v2" {
			t.Fatalf("resume: %v %v %v", got, old, err)
		}
		clk.Advance(time.Hour)
		if len(*ended) != 0 {
			t.Fatal("grace timer not cancelled by the resume")
		}
		// resume while live: the previous connection is returned
		c3 := &t07Conn{}
		_, tok3, old, err := r.Resume(tok2, anon, c3, "")
		if err != nil || old != c2 {
			t.Fatalf("supersede: %v %v", old, err)
		}
		// the superseded connection going away must not touch the session
		if r.Detach(s, c2, true) || s.Conn() != c3 {
			t.Fatal("stale detach")
		}
		// real drop then expiry
		r.Detach(s, c3, true)
		clk.Advance(DefaultResumeGrace)
		if len(*ended) != 1 || r.Len() != 0 {
			t.Fatalf("ended %v len %d", *ended, r.Len())
		}
		if _, _, _, err := r.Resume(tok3, anon, &t07Conn{}, ""); !errors.Is(err, ErrResumeExpired) {
			t.Fatalf("err %v, want expired", err)
		}
		if _, _, _, err := r.Resume(strings.Repeat("C", 43), anon, &t07Conn{}, ""); !errors.Is(err, ErrResumeUnknown) {
			t.Fatalf("err %v, want unknown", err)
		}
		if _, _, _, err := r.Resume("short", anon, &t07Conn{}, ""); !errors.Is(err, ErrResumeUnknown) {
			t.Fatalf("err %v, want unknown", err)
		}
	})
	t.Run("a stale grace timer of an earlier period does nothing", func(t *testing.T) {
		r, clk, ended := t07Registry()
		c1, c2 := &t07Conn{}, &t07Conn{}
		s, tok, _ := r.Create(anon, netip.Addr{}, c1, "")
		r.Detach(s, c1, true)
		clk.Advance(DefaultResumeGrace - time.Second)
		_, _, _, _ = r.Resume(tok, anon, c2, "")
		r.Detach(s, c2, true) // new period, new full grace
		clk.Advance(DefaultResumeGrace - time.Second)
		if len(*ended) != 0 {
			t.Fatal("the new grace period was cut short")
		}
		clk.Advance(time.Second)
		if len(*ended) != 1 {
			t.Fatal("grace did not expire")
		}
	})
	t.Run("non-graceful detach ends at once", func(t *testing.T) {
		r, clk, ended := t07Registry()
		c := &t07Conn{}
		s, _, _ := r.Create(anon, netip.Addr{}, c, "")
		if r.Detach(s, c, false) || len(*ended) != 1 || r.Len() != 0 || clk.Pending() != 0 {
			t.Fatalf("ended %v len %d timers %d", *ended, r.Len(), clk.Pending())
		}
	})
	t.Run("tombstones are bounded and expire", func(t *testing.T) {
		r, clk, _ := t07Registry()
		var toks []string
		for i := 0; i < maxEnded+50; i++ {
			s, tok, _ := r.Create(anon, netip.Addr{}, &t07Conn{}, "")
			r.End(s)
			toks = append(toks, tok)
		}
		if len(r.ended) > maxEnded {
			t.Fatalf("tombstones %d > %d", len(r.ended), maxEnded)
		}
		clk.Advance(endedTTL + time.Second)
		if _, _, _, err := r.Resume(toks[len(toks)-1], anon, &t07Conn{}, ""); !errors.Is(err, ErrResumeUnknown) {
			t.Fatalf("an old tombstone must degrade to unknown, got %v", err)
		}
	})
	t.Run("EndAll", func(t *testing.T) {
		r, _, ended := t07Registry()
		for i := 0; i < 5; i++ {
			_, _, _ = r.Create(anon, netip.Addr{}, &t07Conn{}, "")
		}
		r.EndAll()
		if len(*ended) != 5 || r.Len() != 0 {
			t.Fatalf("ended %d len %d", len(*ended), r.Len())
		}
	})
	t.Run("rotate", func(t *testing.T) {
		r, _, _ := t07Registry()
		s, tok, _ := r.Create(anon, netip.Addr{}, &t07Conn{}, "")
		tok2, err := r.Rotate(s)
		if err != nil || tok2 == tok {
			t.Fatal(err)
		}
		r.Detach(s, s.Conn(), true)
		if _, _, _, err := r.Resume(tok, anon, &t07Conn{}, ""); !errors.Is(err, ErrResumeUnknown) {
			t.Fatalf("rotated-out token: %v", err)
		}
	})
}

type t07Member struct{ room string }

func (m t07Member) RoomID() string { return m.room }
func (t07Member) Waiting() bool    { return false }

func TestHandlerSanitizeClientVersion(t *testing.T) {
	for _, tc := range []struct{ app, ver, want string }{
		{"aedes-web", "1.2.3", "aedes-web/1.2.3"},
		{"a\x00b", "v\n1", "a_b/v_1"},
		{"é", "ü", "__/__"},
		{strings.Repeat("a", 100), "1", strings.Repeat("a", ClientVersionMaxLen)},
	} {
		if got := SanitizeClientVersion(tc.app, tc.ver); got != tc.want {
			t.Errorf("Sanitize(%q,%q) = %q, want %q", tc.app, tc.ver, got, tc.want)
		}
	}
}

func TestHandlerDedupeCache(t *testing.T) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	d := NewDedupeCache(clk)
	if _, seen := d.Lookup("a"); seen {
		t.Fatal("empty cache")
	}
	d.Remember("a", []byte("resp"))
	d.Remember("ev", nil)
	if r, seen := d.Lookup("a"); !seen || string(r) != "resp" {
		t.Fatalf("lookup a: %q %v", r, seen)
	}
	if r, seen := d.Lookup("ev"); !seen || r != nil {
		t.Fatalf("lookup ev: %q %v", r, seen)
	}
	clk.Advance(DedupeWindow - time.Second)
	if _, seen := d.Lookup("a"); !seen {
		t.Fatal("expired too early")
	}
	clk.Advance(time.Second)
	if _, seen := d.Lookup("a"); seen || d.Len() != 0 {
		t.Fatalf("not expired: len %d", d.Len())
	}
	for i := 0; i < DedupeMaxEntries+10; i++ {
		d.Remember(fmt.Sprintf("id-%d", i), nil)
	}
	if d.Len() != DedupeMaxEntries {
		t.Fatalf("len %d, want %d", d.Len(), DedupeMaxEntries)
	}
	if _, seen := d.Lookup("id-0"); seen {
		t.Fatal("oldest must be evicted first")
	}
	if _, seen := d.Lookup(fmt.Sprintf("id-%d", DedupeMaxEntries+9)); !seen {
		t.Fatal("newest evicted")
	}
	// byte bound: big responses evict older ones, a response over the bound is not stored
	d = NewDedupeCache(clk)
	big := make([]byte, DedupeMaxBytes/2+1)
	d.Remember("x", big)
	d.Remember("y", big)
	if _, seen := d.Lookup("x"); seen {
		t.Fatal("byte budget not enforced")
	}
	d.Remember("z", make([]byte, DedupeMaxBytes+1))
	if r, seen := d.Lookup("z"); !seen || r != nil {
		t.Fatal("an oversized response must be remembered as seen, without bytes")
	}
}
