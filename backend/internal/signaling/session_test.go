package signaling

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/netip"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

type t20Clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *t20Clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *t20Clock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func t20Registry(bind bool, opts ...TicketOption) (*TicketRegistry, *t20Clock) {
	clk := &t20Clock{t: time.Unix(1_700_000_000, 0)}
	return NewTicketRegistry(bind, append([]TicketOption{WithTicketClock(clk.Now)}, opts...)...), clk
}

var (
	t20IP = netip.MustParseAddr("203.0.113.7")
	t20ID = auth.ConnectIdentity{Principal: auth.Principal{Subject: "host:alice", Name: "Alice", Source: auth.SourceHostUser, Rooms: []string{"*"}}, PresenterRoom: "ops-1", JoinGrantRoom: "ops-2"}
)

func TestTicketFormat(t *testing.T) {
	r, _ := t20Registry(false)
	seen := map[string]bool{}
	for range 50 {
		tk, exp, err := r.Mint(t20ID, t20IP)
		if err != nil {
			t.Fatal(err)
		}
		if len(tk) != TicketLen {
			t.Fatalf("ticket length %d, want 43", len(tk))
		}
		raw, err := base64.RawURLEncoding.DecodeString(tk)
		if err != nil || len(raw) != 32 {
			t.Fatalf("ticket is not 32 bytes of base64url: %v %d", err, len(raw))
		}
		if seen[tk] {
			t.Fatal("duplicate ticket")
		}
		seen[tk] = true
		if want := time.Unix(1_700_000_060, 0); !exp.Equal(want) {
			t.Fatalf("exp %v, want mint+60s", exp)
		}
	}
}

func TestTicketStoresOnlyHash(t *testing.T) {
	r, _ := t20Registry(false)
	tk, _, err := r.Mint(t20ID, t20IP)
	if err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.m[sha256.Sum256([]byte(tk))]; !ok || len(r.m) != 1 {
		t.Fatal("registry is not keyed by SHA-256(ticket)")
	}
	// No field of the stored entry can hold the ticket text.
	for _, e := range r.m {
		v := reflect.ValueOf(e)
		for i := range v.NumField() {
			if v.Field(i).Kind() == reflect.String && v.Field(i).String() == tk {
				t.Fatal("the entry holds the plain ticket")
			}
		}
	}
}

func TestTicketReuse(t *testing.T) {
	r, _ := t20Registry(true)
	tk, _, _ := r.Mint(t20ID, t20IP)
	id, err := r.Consume(tk, t20IP)
	if err != nil || !id.Equal(t20ID) {
		t.Fatalf("first Consume = %v, %v", id, err)
	}
	if _, err := r.Consume(tk, t20IP); !errors.Is(err, ErrTicketInvalid) {
		t.Fatalf("second Consume = %v, want ErrTicketInvalid", err)
	}
	if r.Len() != 0 {
		t.Fatal("consumed ticket still stored")
	}
}

func TestTicketConsumeConcurrentOneWinner(t *testing.T) {
	for range 20 {
		r, _ := t20Registry(false)
		tk, _, _ := r.Mint(t20ID, t20IP)
		var wins atomic.Int32
		var wg sync.WaitGroup
		start := make(chan struct{})
		for range 16 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				if _, err := r.Consume(tk, t20IP); err == nil {
					wins.Add(1)
				}
			}()
		}
		close(start)
		wg.Wait()
		if wins.Load() != 1 {
			t.Fatalf("%d concurrent consumers won, want exactly 1", wins.Load())
		}
	}
}

func TestTicketExpiry(t *testing.T) {
	r, clk := t20Registry(false)
	tk, _, _ := r.Mint(t20ID, t20IP)
	clk.Advance(59 * time.Second)
	tk2, _, _ := r.Mint(t20ID, t20IP)
	if _, err := r.Consume(tk2, t20IP); err != nil {
		t.Fatalf("fresh ticket refused: %v", err)
	}
	clk.Advance(time.Second) // tk is exactly 60 s old
	if _, err := r.Consume(tk, t20IP); !errors.Is(err, ErrTicketInvalid) {
		t.Fatalf("60 s old ticket accepted: %v", err)
	}
}

func TestTicketMalformedAndUnknown(t *testing.T) {
	r, _ := t20Registry(false)
	for _, tk := range []string{"", "short", string(make([]byte, 43)), "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"} {
		if _, err := r.Consume(tk, t20IP); !errors.Is(err, ErrTicketInvalid) {
			t.Fatalf("Consume(%q) = %v", tk, err)
		}
	}
}

func TestTicketBindIP(t *testing.T) {
	cases := []struct {
		name     string
		bind     bool
		mint, at string
		ok       bool
	}{
		{"same ip", true, "203.0.113.7", "203.0.113.7", true},
		{"same /24", true, "203.0.113.7", "203.0.113.200", true},
		{"other /24", true, "203.0.113.7", "203.0.114.7", false},
		{"v6 same /56", true, "2001:db8:aa:bb00::1", "2001:db8:aa:bbff::9", true},
		{"v6 other /56", true, "2001:db8:aa:bb00::1", "2001:db8:aa:cc00::1", false},
		{"v4 mapped in v6", true, "203.0.113.7", "::ffff:203.0.113.9", true},
		{"v4 vs v6", true, "203.0.113.7", "2001:db8::1", false},
		{"invalid ip at consume", true, "203.0.113.7", "", false},
		{"binding off", false, "203.0.113.7", "198.51.100.1", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, _ := t20Registry(tc.bind)
			tk, _, _ := r.Mint(t20ID, netip.MustParseAddr(tc.mint))
			var at netip.Addr
			if tc.at != "" {
				at = netip.MustParseAddr(tc.at)
			}
			_, err := r.Consume(tk, at)
			if (err == nil) != tc.ok {
				t.Fatalf("err = %v, want ok=%v", err, tc.ok)
			}
			// A mismatching attempt burns the ticket.
			if _, err := r.Consume(tk, netip.MustParseAddr(tc.mint)); err == nil {
				t.Fatal("ticket survived a first attempt")
			}
		})
	}
}

func TestTicketSetBindIPAffectsNewTicketsOnly(t *testing.T) {
	r, _ := t20Registry(false)
	old, _, _ := r.Mint(t20ID, t20IP)
	r.SetBindIP(true)
	nw, _, _ := r.Mint(t20ID, t20IP)
	other := netip.MustParseAddr("198.51.100.1")
	if _, err := r.Consume(old, other); err != nil {
		t.Fatalf("unbound ticket refused: %v", err)
	}
	if _, err := r.Consume(nw, other); err == nil {
		t.Fatal("bound ticket accepted from another prefix")
	}
}

func TestTicketRegistryBoundedNoEviction(t *testing.T) {
	r, clk := t20Registry(false, WithMaxTickets(3))
	var tks []string
	for range 3 {
		tk, _, err := r.Mint(t20ID, t20IP)
		if err != nil {
			t.Fatal(err)
		}
		tks = append(tks, tk)
	}
	_, _, err := r.Mint(t20ID, t20IP)
	if !errors.Is(err, ErrTicketsBusy) || protocol.CodeOf(err) != protocol.CodeServerBusy {
		t.Fatalf("full registry: %v, want server.busy", err)
	}
	for _, tk := range tks { // none of the valid tickets was evicted
		if _, err := r.Consume(tk, t20IP); err != nil {
			t.Fatalf("valid ticket evicted: %v", err)
		}
	}
	// Expired entries are swept to make room.
	for range 3 {
		_, _, _ = r.Mint(t20ID, t20IP)
	}
	clk.Advance(TicketTTL + time.Second)
	if _, _, err := r.Mint(t20ID, t20IP); err != nil {
		t.Fatalf("mint after expiry: %v", err)
	}
	if r.Len() != 1 {
		t.Fatalf("expired tickets not swept: len %d", r.Len())
	}
}

func TestTicketFloodStaysBounded(t *testing.T) {
	r, clk := t20Registry(false, WithMaxTickets(100))
	for i := range 5000 {
		_, _, _ = r.Mint(t20ID, t20IP)
		clk.Advance(50 * time.Millisecond)
		if r.Len() > 100 {
			t.Fatalf("registry grew to %d at %d", r.Len(), i)
		}
	}
}

func TestTicketIdentityIsCopied(t *testing.T) {
	r, _ := t20Registry(false)
	id := t20ID.Clone()
	tk, _, _ := r.Mint(id, t20IP)
	id.Principal.Rooms[0] = "evil"
	got, err := r.Consume(tk, t20IP)
	if err != nil || got.Principal.Rooms[0] != "*" {
		t.Fatalf("registry shares memory with the caller: %v %v", got.Principal.Rooms, err)
	}
}

func TestTicketReserveCommitRelease(t *testing.T) {
	r, clk := t20Registry(false, WithMaxTickets(2))
	h1, err := r.Reserve(t20IP)
	if err != nil {
		t.Fatal(err)
	}
	h2, _ := r.Reserve(t20IP)
	if _, err := r.Reserve(t20IP); !errors.Is(err, ErrTicketsBusy) {
		t.Fatalf("reserved slots must count against the ceiling: %v", err)
	}
	h2.Release()
	h2.Release() // idempotent
	if r.Len() != 1 {
		t.Fatalf("len %d after release", r.Len())
	}
	tk, exp, _ := func() (string, time.Time, error) { a, b := h1.Commit(t20ID); return a, b, nil }()
	if len(tk) != TicketLen || !exp.Equal(clk.Now().Add(TicketTTL)) {
		t.Fatalf("commit: %q %v", tk, exp)
	}
	h1.Release() // no-op after Commit
	if r.Len() != 1 {
		t.Fatal("Release removed a committed ticket")
	}
	if _, err := r.Consume(tk, t20IP); err != nil {
		t.Fatal(err)
	}
	if again, _ := h1.Commit(t20ID); again != "" {
		t.Fatal("double Commit returned a ticket")
	}
}

func TestTicketUncommittedReservationExpires(t *testing.T) {
	r, clk := t20Registry(false, WithMaxTickets(1))
	if _, err := r.Reserve(t20IP); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Reserve(t20IP); !errors.Is(err, ErrTicketsBusy) {
		t.Fatal("expected busy")
	}
	clk.Advance(TicketTTL + 2*time.Second)
	if _, err := r.Reserve(t20IP); err != nil {
		t.Fatalf("abandoned reservation kept its slot: %v", err)
	}
}

func TestTicketReservedIsNotRedeemable(t *testing.T) {
	r, _ := t20Registry(false)
	h, _ := r.Reserve(t20IP)
	if _, err := r.Consume(h.(*reservation).ticket, t20IP); !errors.Is(err, ErrTicketInvalid) {
		t.Fatalf("an uncommitted reservation was redeemed: %v", err)
	}
	tk, _ := h.Commit(t20ID) // the failed attempt did not destroy the slot
	if _, err := r.Consume(tk, t20IP); err != nil {
		t.Fatalf("committed ticket refused: %v", err)
	}
}

func TestTicketInvalidAddressFailsClosed(t *testing.T) {
	r, _ := t20Registry(true)
	if _, err := r.Reserve(netip.Addr{}); !errors.Is(err, ErrTicketAddr) || protocol.CodeOf(err) != protocol.CodeAuthForbidden {
		t.Fatalf("%v", err)
	}
	if r.Len() != 0 {
		t.Fatal("slot taken")
	}
	r.SetBindIP(false)
	if _, err := r.Reserve(netip.Addr{}); err != nil {
		t.Fatalf("unbound registry must not need an address: %v", err)
	}
}

func TestTicketReserveConcurrentNeverExceedsCeiling(t *testing.T) {
	const max = 20
	r, _ := t20Registry(false, WithMaxTickets(max))
	var wg sync.WaitGroup
	var peak atomic.Int64
	var committed sync.Map
	for g := range 64 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 50 {
				h, err := r.Reserve(t20IP)
				if err != nil {
					continue
				}
				if n := int64(r.Len()); n > peak.Load() {
					peak.Store(n)
				}
				if g%2 == 0 {
					tk, _ := h.Commit(t20ID)
					committed.Store(tk, true)
					if _, err := r.Consume(tk, t20IP); err != nil {
						t.Errorf("own ticket refused: %v", err)
					}
				} else {
					h.Release()
				}
			}
		}()
	}
	wg.Wait()
	if peak.Load() > max {
		t.Fatalf("registry reached %d, ceiling %d", peak.Load(), max)
	}
	if r.Len() != 0 {
		t.Fatalf("leftover entries: %d", r.Len())
	}
}

func TestTicketCommitAfterSweepKeepsBinding(t *testing.T) {
	r, clk := t20Registry(true)
	h, err := r.Reserve(t20IP)
	if err != nil {
		t.Fatal(err)
	}
	clk.Advance(TicketTTL + time.Second)
	h2, err := r.Reserve(netip.MustParseAddr("198.51.100.1")) // sweeps the first slot
	if err != nil {
		t.Fatal(err)
	}
	h2.Release()
	if r.Len() != 0 {
		t.Fatalf("slot not swept: %d", r.Len())
	}
	tk, _ := h.Commit(t20ID)
	if _, err := r.Consume(tk, netip.MustParseAddr("198.51.100.1")); !errors.Is(err, ErrTicketInvalid) {
		t.Fatalf("other prefix accepted after a late Commit: %v", err)
	}
	tk, _ = h.Commit(t20ID) // already done: empty
	h3, _ := r.Reserve(t20IP)
	h3.Release()
	h4, _ := r.Reserve(t20IP)
	h4.Release()
	h5, _ := r.Reserve(t20IP)
	tk5, _ := h5.Commit(t20ID)
	if _, err := r.Consume(tk5, netip.MustParseAddr("203.0.113.99")); err != nil {
		t.Fatalf("same prefix refused: %v", err)
	}
	_ = tk
}
