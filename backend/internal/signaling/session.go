// Package signaling holds the WebSocket side of the control plane. This file is
// the connect-ticket part of the session registry (02 section 1.4); the session
// part (resume, grace) is completed by P2-T07.
package signaling

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Connect ticket parameters (02 section 1.4).
const (
	// TicketBytes is the entropy of a ticket.
	TicketBytes = 32
	// TicketLen is the length of its base64url text.
	TicketLen = 43
	// TicketTTL is the validity from mint.
	TicketTTL = 60 * time.Second
	// DefaultMaxTickets bounds the registry. The ceiling is the memory bound under
	// a flood: a full registry refuses new mints (server.busy), it never evicts a
	// ticket that is still valid, so an attacker cannot push a victim's ticket out.
	DefaultMaxTickets = 10000

	ticketSweepEvery  = 10 * time.Second // amortised expiry sweep
	ticketForcedEvery = time.Second      // at most one forced sweep per second when full

	ticketV4Bits = 24
	ticketV6Bits = 56
)

// ErrTicketInvalid is the one answer of Consume to a missing, malformed,
// unknown, expired, already used or IP-mismatched ticket: the WebSocket handler
// closes 4001 auth_failed and tells the cases apart to nobody.
var ErrTicketInvalid = protocol.NewError(protocol.CodeAuthTicketInvalid, "", "invalid or expired connect ticket")

// ErrTicketsBusy is returned by Mint when the registry is full of valid tickets.
var ErrTicketsBusy = &protocol.CodedError{Code: protocol.CodeServerBusy, Message: "too many pending connect tickets", RetryAfterMs: 1000}

type ticketEntry struct {
	id       auth.ConnectIdentity
	exp      time.Time
	bound    bool
	prefix   netip.Prefix
	reserved bool // slot taken by Reserve, not yet committed: never redeemable
}

// TicketRegistry is the in-memory registry of connect tickets. Only
// SHA-256(ticket) is stored, so a dump of the process does not yield a usable
// ticket; the registry never logs one. It is safe for concurrent use and starts
// no goroutine: expired entries are swept on Mint (at most every 10 s, or once a
// second when full), and the size is bounded by max, so a flood cannot grow it.
// (It is session registry state, not room state: the hub-ownership rule does not
// apply, a mutex guards the map.)
type TicketRegistry struct {
	mu        sync.Mutex
	m         map[[sha256.Size]byte]ticketEntry
	max       int
	ttl       time.Duration
	now       func() time.Time
	lastSweep time.Time
	bindIP    atomic.Bool
}

// TicketOption configures NewTicketRegistry.
type TicketOption func(*TicketRegistry)

// WithTicketClock injects the clock (tests).
func WithTicketClock(now func() time.Time) TicketOption {
	return func(r *TicketRegistry) {
		if now != nil {
			r.now = now
		}
	}
}

// WithMaxTickets sets the size ceiling (DefaultMaxTickets when n <= 0).
func WithMaxTickets(n int) TicketOption {
	return func(r *TicketRegistry) {
		if n > 0 {
			r.max = n
		}
	}
}

// WithTicketTTL overrides the 60 s validity (tests only).
func WithTicketTTL(d time.Duration) TicketOption {
	return func(r *TicketRegistry) {
		if d > 0 {
			r.ttl = d
		}
	}
}

// NewTicketRegistry builds a registry. bindIP is signaling.ticket_bind_ip.
func NewTicketRegistry(bindIP bool, opts ...TicketOption) *TicketRegistry {
	r := &TicketRegistry{
		m:   make(map[[sha256.Size]byte]ticketEntry),
		max: DefaultMaxTickets,
		ttl: TicketTTL,
		now: time.Now,
	}
	for _, o := range opts {
		o(r)
	}
	r.lastSweep = r.now()
	r.bindIP.Store(bindIP)
	return r
}

// SetBindIP applies a reloaded signaling.ticket_bind_ip. It affects tickets
// minted afterwards; a ticket keeps the binding it was minted with.
func (r *TicketRegistry) SetBindIP(v bool) { r.bindIP.Store(v) }

// Len returns the number of stored tickets, expired ones not yet swept included.
func (r *TicketRegistry) Len() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.m)
}

// prefixOf is the binding prefix of ip: /24 for IPv4 (IPv4-mapped IPv6 included),
// /56 for IPv6. An invalid address yields the zero prefix.
func prefixOf(ip netip.Addr) netip.Prefix {
	ip = ip.Unmap().WithZone("")
	if !ip.IsValid() {
		return netip.Prefix{}
	}
	bits := ticketV6Bits
	if ip.Is4() {
		bits = ticketV4Bits
	}
	p, err := ip.Prefix(bits)
	if err != nil {
		return netip.Prefix{}
	}
	return p
}

func hashTicket(ticket string) [sha256.Size]byte { return sha256.Sum256([]byte(ticket)) }

// sweepLocked drops the expired entries.
func (r *TicketRegistry) sweepLocked(now time.Time) {
	for k, e := range r.m {
		if !now.Before(e.exp) {
			delete(r.m, k)
		}
	}
	r.lastSweep = now
}

// ErrTicketAddr is returned by Reserve when ticket_bind_ip is on and the client
// address is unusable: the ticket would be bound to nothing, so none is issued.
var ErrTicketAddr = protocol.NewError(protocol.CodeAuthForbidden, "", "client address unavailable")

// TicketHold is a reserved slot (see Reserve). It is an unnamed interface type so that
// the registry satisfies api.TicketMinter without either package importing the other.
type TicketHold = interface {
	Commit(id auth.ConnectIdentity) (ticket string, exp time.Time)
	Release()
}

type reservation struct {
	r      *TicketRegistry
	key    [sha256.Size]byte
	ticket string
	bound  bool
	prefix netip.Prefix
	done   bool // guarded by r.mu
}

// Reserve is the first phase of a mint: it sweeps the expired entries, checks the size
// ceiling, validates the address and draws the random value, i.e. everything that can
// fail. The slot counts against the ceiling at once, and an uncommitted reservation
// expires like a ticket (TTL), at the next sweep. Expired tickets are removed here,
// inside Reserve: there is no janitor goroutine on purpose, and memory stays bounded
// by the ceiling. A full registry answers ErrTicketsBusy and evicts nothing.
func (r *TicketRegistry) Reserve(ip netip.Addr) (TicketHold, error) {
	bound := r.bindIP.Load()
	prefix := prefixOf(ip)
	if bound && !prefix.IsValid() {
		return nil, ErrTicketAddr
	}
	var raw [TicketBytes]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return nil, fmt.Errorf("signaling: reserve ticket: %w", err)
	}
	ticket := base64.RawURLEncoding.EncodeToString(raw[:])
	clear(raw[:])
	key := hashTicket(ticket)

	now := r.now()
	r.mu.Lock()
	defer r.mu.Unlock()
	since := now.Sub(r.lastSweep)
	if since >= ticketSweepEvery || (len(r.m) >= r.max && since >= ticketForcedEvery) {
		r.sweepLocked(now)
	}
	if len(r.m) >= r.max {
		return nil, ErrTicketsBusy
	}
	r.m[key] = ticketEntry{exp: now.Add(r.ttl), bound: bound, prefix: prefix, reserved: true}
	return &reservation{r: r, key: key, ticket: ticket, bound: bound, prefix: prefix}, nil
}

// Commit publishes the ticket for id (the second phase) and returns it with its expiry
// of now+TTL. It cannot fail: should the reservation have expired and been swept in the
// meantime the slot is taken again (bounded by the requests in flight). A second call
// after Commit or Release returns an empty ticket. The ticket is a secret.
//
//aedes:secret-result
func (h *reservation) Commit(id auth.ConnectIdentity) (string, time.Time) {
	r := h.r
	now := r.now()
	r.mu.Lock()
	defer r.mu.Unlock()
	if h.done {
		return "", time.Time{}
	}
	h.done = true
	// Rebuilt from the reservation, not from the map: the slot may have been swept.
	e := ticketEntry{id: id.Clone(), exp: now.Add(r.ttl), bound: h.bound, prefix: h.prefix}
	r.m[h.key] = e
	return h.ticket, e.exp
}

// Release frees an uncommitted slot. Idempotent; a no-op after Commit.
func (h *reservation) Release() {
	r := h.r
	r.mu.Lock()
	defer r.mu.Unlock()
	if h.done {
		return
	}
	h.done = true
	if e, ok := r.m[h.key]; ok && e.reserved {
		delete(r.m, h.key)
	}
}

// Mint reserves and commits in one step (tests and callers with nothing in between).
//
//aedes:secret-result
func (r *TicketRegistry) Mint(id auth.ConnectIdentity, ip netip.Addr) (string, time.Time, error) {
	h, err := r.Reserve(ip)
	if err != nil {
		return "", time.Time{}, err
	}
	t, exp := h.Commit(id)
	return t, exp, nil
}

// Consume redeems a ticket for the identity captured at mint, an auth.ConnectIdentity
// (contract for the WebSocket handler, P2-T07: the presenter role is granted only when
// the roomId of room.join equals PresenterRoom, and CreateRooms/JoinGrantRoom are
// matched against that room at join). The ticket is
// deleted by the first attempt whatever its outcome (single use: a replay, or a
// mismatching address, cannot be retried), atomically under the registry lock, so
// of two concurrent consumers only one can win. Every failure is ErrTicketInvalid.
func (r *TicketRegistry) Consume(ticket string, clientAddr netip.Addr) (auth.ConnectIdentity, error) {
	if len(ticket) != TicketLen {
		return auth.ConnectIdentity{}, ErrTicketInvalid
	}
	key := hashTicket(ticket)
	now := r.now()
	r.mu.Lock()
	e, ok := r.m[key]
	if ok && !e.reserved {
		delete(r.m, key)
	}
	r.mu.Unlock()
	if !ok || e.reserved || !now.Before(e.exp) {
		return auth.ConnectIdentity{}, ErrTicketInvalid
	}
	if e.bound && prefixOf(clientAddr) != e.prefix {
		return auth.ConnectIdentity{}, ErrTicketInvalid
	}
	return e.id, nil
}
