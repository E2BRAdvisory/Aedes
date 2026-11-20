// Package signaling holds the WebSocket side of the control plane. This file is
// the connect-ticket part of the session registry (02 section 1.4); the session
// part (resume, grace) is completed by P2-T07.
package signaling

import (
	"container/list"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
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

// ---- session registry (P2-T07, 02 sections 0, 3.5, 4.2, 4.6) ----

// Session registry parameters.
const (
	// DefaultMaxSessions bounds the registry (live sessions plus sessions in grace).
	// A full registry refuses a new handshake with server.busy and evicts nothing.
	DefaultMaxSessions = 20000
	// DefaultResumeGrace is the 30 s of 02 section 4.6.
	DefaultResumeGrace = 30 * time.Second
	// DedupeMaxEntries and DedupeWindow are the session dedupe cache of 02 section 3.5.
	DedupeMaxEntries = 512
	DedupeWindow     = 120 * time.Second
	// DedupeMaxBytes bounds the cached response bytes (own bound, not in 02): 512 cached
	// responses may otherwise hold 512 MiB for one session.
	DedupeMaxBytes = 1 << 20
	// DedupeMaxPending bounds the ids that are claimed and not yet settled (requests in flight)
	// of one session; past it Claim refuses and the router answers server.busy.
	DedupeMaxPending = 512
	// endedTTL is how long a finished session is remembered so that a late resume is told
	// session.resume_expired and not session.resume_unknown.
	endedTTL = 5 * time.Minute
	// maxEnded bounds those tombstones; beyond it the oldest are forgotten (the answer
	// degrades to resume_unknown, which is equally safe).
	maxEnded = 10000
	// ClientVersionMaxLen bounds the browser-reported version kept for support.
	ClientVersionMaxLen = 64
)

// ErrSessionsBusy is returned by Create when the registry is full.
var ErrSessionsBusy = &protocol.CodedError{Code: protocol.CodeServerBusy, Message: "too many sessions", RetryAfterMs: 1000}

// ErrResumeUnknown and ErrResumeExpired are the two answers of Resume (02 section 4.6).
var (
	ErrResumeUnknown = protocol.NewError(protocol.CodeSessionResumeUnknown, "", "unknown resume token")
	ErrResumeExpired = protocol.NewError(protocol.CodeSessionResumeExpired, "", "resume grace expired")
)

// resumeHash is SHA-256(resumeToken). The token itself is never stored.
//
//aedes:secret
type resumeHash [sha256.Size]byte

// equal compares in constant time.
func (h resumeHash) equal(o resumeHash) bool { return subtle.ConstantTimeCompare(h[:], o[:]) == 1 }

// Membership is the session's pointer to its room membership (R7): the hub owns the
// state, the session only remembers where it is a member so that a connection loss,
// a resume and the end of the session can be routed to the right room. It is an
// immutable value set by the layer that runs room.join (P2-T09/P2-T26); the registry
// never looks inside it.
type Membership interface {
	// RoomID is the id of the room (main or breakout) the session is a member of.
	RoomID() string
	// Waiting reports whether the session is in the lobby, not yet a member.
	Waiting() bool
}

// Session is the server-side identity of a tab (02 section 0). It survives connection
// drops for the resume grace. The fields are guarded by mu; this is session registry
// state, not room state (the hub-ownership rule does not apply).
type Session struct {
	id       string
	peerID   string
	identity auth.ConnectIdentity
	ip       netip.Addr
	created  time.Time
	dedupe   *DedupeCache

	mu            sync.Mutex
	resume        resumeHash
	conn          room.PeerConn
	membership    Membership
	graceTimer    room.Timer
	graceGen      uint64
	graceDeadline time.Time
	idle          room.Timer
	ended         bool
	clientVersion string
}

// ID is the session id (UUIDv7).
func (s *Session) ID() string { return s.id }

// PeerID is the public id of the session in rooms (UUIDv7), stable across resumes.
func (s *Session) PeerID() string { return s.peerID }

// Identity returns a copy of the identity captured in the connect ticket.
func (s *Session) Identity() auth.ConnectIdentity { return s.identity.Clone() }

// RemoteIP is the client address at the first upgrade (peer IP tracking).
func (s *Session) RemoteIP() netip.Addr { return s.ip }

// Dedupe is the session's dedupe cache (02 section 3.5); it survives a resume.
func (s *Session) Dedupe() *DedupeCache { return s.dedupe }

// ClientVersion is the sanitised "app/version" the browser reported, for support.
func (s *Session) ClientVersion() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.clientVersion
}

// Conn is the connection currently bound to the session, nil while in grace.
func (s *Session) Conn() room.PeerConn {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.conn
}

// Membership returns the room membership pointer (nil when in no room).
func (s *Session) Membership() Membership {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.membership
}

// SetMembership sets or clears (nil) the room membership pointer. It is a no-op on an ended session.
func (s *Session) SetMembership(m Membership) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.ended {
		s.membership = m
		if m != nil && s.idle != nil { // a successful join (or lobby entry) ends the 4012 countdown
			s.idle.Stop()
			s.idle = nil
		}
	}
}

// ArmIdle installs the 10-minute no-room.join timer of the current connection, replacing
// (and stopping) a previous one. It is stopped by SetMembership with a non-nil value, never
// by a room.join frame merely passing through: a join that fails leaves it running. If the
// session is already a member the timer is stopped at once.
func (s *Session) ArmIdle(t room.Timer) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.idle != nil {
		s.idle.Stop()
		s.idle = nil
	}
	if s.membership != nil || s.ended {
		t.Stop()
		return
	}
	s.idle = t
}

// Ended reports whether the session is over (grace expired, left, kicked, shutdown).
func (s *Session) Ended() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ended
}

// InGrace reports whether the session has no connection and is waiting for a resume.
func (s *Session) InGrace() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.ended && s.conn == nil
}

// SessionRegistryOption configures NewSessionRegistry.
type SessionRegistryOption func(*SessionRegistry)

// WithMaxSessions sets the ceiling (DefaultMaxSessions when n <= 0).
func WithMaxSessions(n int) SessionRegistryOption {
	return func(r *SessionRegistry) {
		if n > 0 {
			r.max = n
		}
	}
}

// WithResumeGrace sets the grace (DefaultResumeGrace when d <= 0).
func WithResumeGrace(d time.Duration) SessionRegistryOption {
	return func(r *SessionRegistry) {
		if d > 0 {
			r.grace = d
		}
	}
}

// WithSessionEnded registers the callback run (outside every lock, on the goroutine of
// the clock or of the caller of End) when a session ends, whatever the reason. It must not block.
func WithSessionEnded(f func(*Session)) SessionRegistryOption {
	return func(r *SessionRegistry) { r.onEnded = f }
}

// SessionRegistry holds the live sessions and those in grace. It starts no goroutine:
// grace timers come from the injected Clock, and the size is bounded by the ceiling.
type SessionRegistry struct {
	clock   room.Clock
	max     int
	grace   time.Duration
	onEnded func(*Session)

	mu       sync.Mutex
	byID     map[string]*Session
	byResume map[resumeHash]*Session
	ended    map[resumeHash]*list.Element // tombstones of finished sessions
	endedQ   *list.List                   // the same, oldest first
}

// NewSessionRegistry builds a registry; clock must not be nil.
func NewSessionRegistry(clock room.Clock, opts ...SessionRegistryOption) *SessionRegistry {
	r := &SessionRegistry{
		clock:    clock,
		max:      DefaultMaxSessions,
		grace:    DefaultResumeGrace,
		byID:     make(map[string]*Session),
		byResume: make(map[resumeHash]*Session),
		ended:    make(map[resumeHash]*list.Element),
		endedQ:   list.New(),
	}
	for _, o := range opts {
		o(r)
	}
	return r
}

// Grace is the configured resume grace.
func (r *SessionRegistry) Grace() time.Duration { return r.grace }

// Len is the number of live sessions and sessions in grace.
func (r *SessionRegistry) Len() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.byID)
}

// Get returns the session with the given id (nil when unknown or ended).
func (r *SessionRegistry) Get(id string) *Session {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.byID[id]
}

// newResumeToken draws a token and returns it with its hash.
//
//aedes:secret-result
func newResumeToken() (string, resumeHash, error) {
	var raw [TicketBytes]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", resumeHash{}, fmt.Errorf("signaling: resume token: %w", err)
	}
	tok := base64.RawURLEncoding.EncodeToString(raw[:])
	clear(raw[:])
	return tok, sha256.Sum256([]byte(tok)), nil
}

// SanitizeClientVersion builds the "app/version" kept for support: printable ASCII
// only (anything else becomes '_'), at most ClientVersionMaxLen bytes.
func SanitizeClientVersion(app, version string) string {
	b := make([]byte, 0, ClientVersionMaxLen)
	for _, s := range []string{app, "/", version} {
		for i := 0; i < len(s) && len(b) < ClientVersionMaxLen; i++ {
			c := s[i]
			if c < 0x20 || c > 0x7e {
				c = '_'
			}
			b = append(b, c)
		}
	}
	return string(b)
}

// Create registers a new session bound to conn and returns it with its first resume
// token (to be sent in session.welcome; only its hash is kept).
//
//aedes:secret-result
func (r *SessionRegistry) Create(id auth.ConnectIdentity, ip netip.Addr, conn room.PeerConn, clientVersion string) (*Session, string, error) {
	tok, h, err := newResumeToken()
	if err != nil {
		return nil, "", err
	}
	s := &Session{
		id: logging.NewID(), peerID: logging.NewID(), identity: id.Clone(), ip: ip,
		created: r.clock.Now(), dedupe: NewDedupeCache(r.clock),
		resume: h, conn: conn, clientVersion: clientVersion,
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.byID) >= r.max {
		return nil, "", ErrSessionsBusy
	}
	r.byID[s.id] = s
	r.byResume[h] = s
	return s, tok, nil
}

// sameIdentity is the resume binding of 02 section 4.6 step 2: anonymous with anonymous,
// the same subject and source otherwise.
func sameIdentity(a, b auth.ConnectIdentity) bool {
	if a.Principal.IsAnonymous() || b.Principal.IsAnonymous() {
		return a.Principal.IsAnonymous() && b.Principal.IsAnonymous()
	}
	return a.Principal.Subject == b.Principal.Subject && a.Principal.Source == b.Principal.Source
}

// Resume looks the token up by its hash (then compares in constant time), checks the
// identity binding, binds conn, cancels the grace timer and rotates the token. old is
// the connection that was still bound (duplicate tab, half-open TCP), to be told
// session.superseded and closed with 4007 by the caller; it is nil for a session in grace.
// Unknown token or identity mismatch: ErrResumeUnknown (the existence is not revealed);
// a finished session: ErrResumeExpired.
//
//aedes:secret-result
func (r *SessionRegistry) Resume(token string, id auth.ConnectIdentity, conn room.PeerConn, clientVersion string) (s *Session, newToken string, old room.PeerConn, err error) {
	if !protocol.IsBase64URL32(token) {
		return nil, "", nil, ErrResumeUnknown
	}
	h := sha256.Sum256([]byte(token))
	newTok, newHash, err := newResumeToken()
	if err != nil {
		return nil, "", nil, err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	s = r.byResume[h]
	if s == nil || !s.resume.equal(h) {
		if el, ok := r.ended[h]; ok && r.clock.Now().Sub(el.Value.(*endedEntry).at) < endedTTL {
			// Knowing a token that really existed is what distinguishes "expired" from "unknown".
			return nil, "", nil, ErrResumeExpired
		}
		return nil, "", nil, ErrResumeUnknown
	}
	if !sameIdentity(s.identity, id) {
		return nil, "", nil, ErrResumeUnknown
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended {
		return nil, "", nil, ErrResumeExpired
	}
	old = s.conn
	s.conn = conn
	s.graceGen++
	if s.graceTimer != nil {
		s.graceTimer.Stop()
		s.graceTimer = nil
	}
	delete(r.byResume, s.resume)
	s.resume = newHash
	r.byResume[newHash] = s
	if clientVersion != "" {
		s.clientVersion = clientVersion
	}
	return s, newTok, old, nil
}

// Rotate replaces the resume token of a live session (every welcome rotates it).
//
//aedes:secret-result
func (r *SessionRegistry) Rotate(s *Session) (string, error) {
	tok, h, err := newResumeToken()
	if err != nil {
		return "", err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended {
		return "", ErrResumeExpired
	}
	delete(r.byResume, s.resume)
	s.resume = h
	r.byResume[h] = s
	return tok, nil
}

// Detach unbinds conn from the session after the connection is gone. If conn is no
// longer the bound connection (superseded) nothing happens and it returns false. With
// graceful the session enters the resume grace and it returns true; otherwise the
// session ends at once (client left, kicked, shutdown, protocol abuse) and it returns false.
func (r *SessionRegistry) Detach(s *Session, conn room.PeerConn, graceful bool) (inGrace bool) {
	s.mu.Lock()
	if s.ended || s.conn != conn {
		s.mu.Unlock()
		return false
	}
	s.conn = nil
	if !graceful {
		s.mu.Unlock()
		r.End(s)
		return false
	}
	s.graceGen++
	gen := s.graceGen
	s.graceDeadline = r.clock.Now().Add(r.grace)
	s.graceTimer = r.clock.AfterFunc(r.grace, func() { r.expire(s, gen) })
	s.mu.Unlock()
	return true
}

// expire is the grace timer: it ends the session if it is still the same grace period.
func (r *SessionRegistry) expire(s *Session, gen uint64) {
	s.mu.Lock()
	current := !s.ended && s.conn == nil && s.graceGen == gen
	s.mu.Unlock()
	if current {
		r.End(s)
	}
}

// End finishes the session: it is removed, its token is remembered as expired for a
// while, its timer stopped and the SessionEnded callback runs once. Idempotent.
func (r *SessionRegistry) End(s *Session) {
	r.mu.Lock()
	s.mu.Lock()
	if s.ended {
		s.mu.Unlock()
		r.mu.Unlock()
		return
	}
	s.ended = true
	if s.idle != nil {
		s.idle.Stop()
		s.idle = nil
	}
	if s.graceTimer != nil {
		s.graceTimer.Stop()
		s.graceTimer = nil
	}
	s.conn = nil
	delete(r.byID, s.id)
	delete(r.byResume, s.resume)
	now := r.clock.Now()
	r.rememberEndedLocked(s.resume, now)
	s.mu.Unlock()
	r.mu.Unlock()
	if r.onEnded != nil {
		r.onEnded(s)
	}
}

func (r *SessionRegistry) rememberEndedLocked(h resumeHash, now time.Time) {
	// FIFO: entries are appended in time order, so expiry and the size bound both pop
	// from the front in O(1) each (no scan under r.mu).
	for f := r.endedQ.Front(); f != nil; f = r.endedQ.Front() {
		en := f.Value.(*endedEntry)
		if now.Sub(en.at) < endedTTL && r.endedQ.Len() < maxEnded {
			break
		}
		r.endedQ.Remove(f)
		delete(r.ended, en.h)
	}
	if old, ok := r.ended[h]; ok {
		r.endedQ.Remove(old)
	}
	r.ended[h] = r.endedQ.PushBack(&endedEntry{h: h, at: now})
}

type endedEntry struct {
	h  resumeHash
	at time.Time
}

// EndAll ends every session (server shutdown: in-memory state does not survive).
func (r *SessionRegistry) EndAll() {
	r.mu.Lock()
	all := make([]*Session, 0, len(r.byID))
	for _, s := range r.byID {
		all = append(all, s)
	}
	r.mu.Unlock()
	for _, s := range all {
		r.End(s)
	}
}

// ---- dedupe cache (02 section 3.5) ----

// ClaimResult is the outcome of DedupeCache.Claim.
type ClaimResult int

// Outcomes of Claim.
const (
	// Claimed: the id was new and is now pending; the caller owns the message and must settle
	// it with Remember or give it up with Forget.
	Claimed ClaimResult = iota
	// ClaimSeen: the id is known (settled, or pending in another execution).
	ClaimSeen
	// ClaimFull: the id is new but DedupeMaxPending requests of the session are in flight;
	// nothing was claimed.
	ClaimFull
)

// DedupeCache remembers the last DedupeMaxEntries request ids of a session for
// DedupeWindow, mapping an id to the cached terminal response bytes (requests) or to
// nil (events). It is safe for concurrent use.
//
// An id is taken with Claim, which is atomic: of two readers (the old and the new connection
// of a session after a resume) that claim the same id at the same time, one wins. A claimed id
// is pending until Remember settles it (the response, or nil for an event). Pending ids are
// kept apart from the settled LRU, so that neither can push the other out: a request still
// running never looks new because of size eviction (a large cached room.joined, a burst of
// events), and the pending set has its own bound, DedupeMaxPending. A pending id that is
// never settled leaves with the window like the others (swept when the bound is reached).
type DedupeCache struct {
	clock room.Clock
	mu    sync.Mutex
	ll    *list.List // settled ids, front = most recent
	m     map[string]*list.Element
	bytes int
	pend  map[string]time.Time // claimed, not yet settled: id -> claim time
}

type dedupeEntry struct {
	id   string
	resp []byte
	at   time.Time
}

// NewDedupeCache builds an empty cache.
func NewDedupeCache(clock room.Clock) *DedupeCache {
	return &DedupeCache{clock: clock, ll: list.New(), m: make(map[string]*list.Element), pend: make(map[string]time.Time)}
}

// pendingLocked reports whether id is pending, dropping it when it is older than the window.
func (d *DedupeCache) pendingLocked(id string, now time.Time) bool {
	at, ok := d.pend[id]
	if ok && now.Sub(at) >= DedupeWindow {
		delete(d.pend, id)
		return false
	}
	return ok
}

// Lookup reports whether id was seen within the window and returns the cached
// response (nil for an event or a request still in flight).
func (d *DedupeCache) Lookup(id string) (resp []byte, seen bool) {
	now := d.clock.Now()
	d.mu.Lock()
	defer d.mu.Unlock()
	d.expireLocked(now)
	if d.pendingLocked(id, now) {
		return nil, true
	}
	e, ok := d.m[id]
	if !ok {
		return nil, false
	}
	return e.Value.(*dedupeEntry).resp, true
}

// Claim atomically takes id (see ClaimResult). For ClaimSeen, resp is what Lookup would
// return: the cached response, or nil while the first execution is in flight.
func (d *DedupeCache) Claim(id string) (resp []byte, r ClaimResult) {
	now := d.clock.Now()
	d.mu.Lock()
	defer d.mu.Unlock()
	d.expireLocked(now)
	if d.pendingLocked(id, now) {
		return nil, ClaimSeen
	}
	if e, ok := d.m[id]; ok {
		return e.Value.(*dedupeEntry).resp, ClaimSeen
	}
	if len(d.pend) >= DedupeMaxPending {
		for k, at := range d.pend { // at most DedupeMaxPending entries, and only when the bound is hit
			if now.Sub(at) >= DedupeWindow {
				delete(d.pend, k)
			}
		}
		if len(d.pend) >= DedupeMaxPending {
			return nil, ClaimFull
		}
	}
	d.pend[id] = now
	return nil, Claimed
}

// Remember records id (and the response to replay, possibly nil) and settles it. Remembering
// an id again replaces its response. A response larger than DedupeMaxBytes is not kept (the
// id is, with a nil response).
func (d *DedupeCache) Remember(id string, resp []byte) {
	now := d.clock.Now()
	if len(resp) > DedupeMaxBytes {
		resp = nil
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.expireLocked(now)
	delete(d.pend, id)
	if e, ok := d.m[id]; ok {
		en := e.Value.(*dedupeEntry)
		d.bytes += len(resp) - len(en.resp)
		en.resp, en.at = resp, now
		d.ll.MoveToFront(e)
	} else {
		d.m[id] = d.ll.PushFront(&dedupeEntry{id: id, resp: resp, at: now})
		d.bytes += len(resp)
	}
	for d.ll.Len() > DedupeMaxEntries || d.bytes > DedupeMaxBytes {
		d.removeLocked(d.ll.Back())
	}
}

// Forget drops id, settled or pending (and its cached response): used when a message that was
// claimed turned out not to have been accepted, so that its retry runs instead of being
// answered from the cache or taken for a request still in flight.
func (d *DedupeCache) Forget(id string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.pend, id)
	if e, ok := d.m[id]; ok {
		d.removeLocked(e)
	}
}

// Len is the number of remembered ids, pending ones included.
func (d *DedupeCache) Len() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.ll.Len() + len(d.pend)
}

func (d *DedupeCache) expireLocked(now time.Time) {
	for {
		b := d.ll.Back()
		if b == nil || now.Sub(b.Value.(*dedupeEntry).at) < DedupeWindow {
			return
		}
		d.removeLocked(b)
	}
}

func (d *DedupeCache) removeLocked(e *list.Element) {
	en := d.ll.Remove(e).(*dedupeEntry)
	delete(d.m, en.id)
	d.bytes -= len(en.resp)
}
