package auth

// session.go implements the host/OIDC session cookie (01 section 4.3, R14):
// `__Host-aedes_sess`, an AES-256-GCM sealed value, Secure, HttpOnly,
// SameSite=Lax, Path=/, no Domain, 12 hours sliding.
//
// The session is the unit of authentication: the "host is authenticated" fact
// lives in the sealed value the browser sends back, never in a process-global
// flag and never keyed by IP address (Fix 6). The cookie is stateless except for
// a small in-memory revocation list, so that a logout invalidates a copy of the
// cookie that was kept elsewhere. The list is bounded, needs no goroutine (it is
// swept on every call) and is lost on restart: after a restart a revoked copy of
// the cookie is valid again until its own expiry, at most the sliding TTL.
// Rotating auth.secret
// invalidates every cookie at once (the key changes, Open fails: anonymous).

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"
)

// SessionCookieName is the name of the session cookie. The __Host- prefix makes
// browsers require Secure, Path=/ and no Domain.
const SessionCookieName = "__Host-aedes_sess"

const (
	// DefaultSessionTTL is the sliding lifetime of a session (R14, 12 h).
	DefaultSessionTTL = 12 * time.Hour
	// DefaultSessionAbsoluteMax caps the life of a session however often it
	// slides (a stolen cookie cannot be kept alive for ever). Not in the spec.
	DefaultSessionAbsoluteMax = 7 * 24 * time.Hour
	// DefaultSessionRenewAfter: a cookie is re-issued (slid) when it is older than this.
	DefaultSessionRenewAfter = 5 * time.Minute
	// DefaultMaxRevoked bounds the revocation list.
	DefaultMaxRevoked = 100_000

	// maxSessionCookieBytes bounds the cookie value that is even tried.
	maxSessionCookieBytes = 4096
	sessionIDBytes        = 16
	sessionAAD            = "aedes/v1/session-cookie"
)

// ErrSessionConfig: NewSessionManager was given an unusable configuration.
var ErrSessionConfig = errors.New("auth: invalid session configuration")

// ErrSessionTooLarge: the sealed cookie would not fit in the 4096 bytes browsers
// keep for name plus value (typically a principal with very many allowed rooms),
// so it would be dropped silently. No cookie is produced.
var ErrSessionTooLarge = errors.New("auth: session cookie too large")

// Session is an opened session cookie.
type Session struct {
	// ID is the random session id, rotated at every login.
	ID string
	// Principal is the identity bound to the session.
	Principal Principal
	// Born is when the session was created (login); it never slides.
	Born time.Time
	// IssuedAt is when this copy of the cookie was sealed.
	IssuedAt time.Time
	// ExpiresAt is the end of this copy (IssuedAt + TTL).
	ExpiresAt time.Time
}

// sessionWire is the plaintext of the sealed value. CreateRooms is deliberately
// absent: only the connect-token mint may fill it.
type sessionWire struct {
	Type      string   `json:"typ"`
	ID        string   `json:"sid"`
	Subject   string   `json:"sub"`
	Name      string   `json:"name,omitempty"`
	Email     string   `json:"email,omitempty"`
	Presenter bool     `json:"presenter,omitempty"`
	Rooms     []string `json:"rooms"`
	Source    string   `json:"src"`
	LockName  bool     `json:"lock,omitempty"`
	Born      int64    `json:"born"`
	Issued    int64    `json:"iat"`
	Expires   int64    `json:"exp"`
}

// SessionOption configures a SessionManager.
type SessionOption func(*SessionManager)

// WithSessionClock injects the time source (tests).
func WithSessionClock(now func() time.Time) SessionOption {
	return func(m *SessionManager) {
		if now != nil {
			m.now = now
		}
	}
}

// WithSessionTTL sets the sliding lifetime (default DefaultSessionTTL).
func WithSessionTTL(d time.Duration) SessionOption {
	return func(m *SessionManager) {
		if d > 0 {
			m.ttl = d
		}
	}
}

// WithSessionAbsoluteMax sets the absolute lifetime (default DefaultSessionAbsoluteMax).
func WithSessionAbsoluteMax(d time.Duration) SessionOption {
	return func(m *SessionManager) {
		if d > 0 {
			m.absMax = d
		}
	}
}

// WithSessionRenewAfter sets the age after which Renew re-seals (default 5 min).
func WithSessionRenewAfter(d time.Duration) SessionOption {
	return func(m *SessionManager) {
		if d > 0 {
			m.renewAfter = d
		}
	}
}

// WithSessionMaxRevoked bounds the revocation list (default DefaultMaxRevoked).
func WithSessionMaxRevoked(n int) SessionOption {
	return func(m *SessionManager) {
		if n > 0 {
			m.maxRevoked = n
		}
	}
}

type revokedEntry struct {
	id    string
	until time.Time
}

// SessionManager seals, opens, slides and revokes session cookies. Safe for
// concurrent use.
type SessionManager struct {
	aead       cipher.AEAD
	now        func() time.Time
	ttl        time.Duration
	absMax     time.Duration
	renewAfter time.Duration
	maxRevoked int

	mu      sync.Mutex
	revoked map[string]struct{}
	// notBefore: sessions born at or before it are revoked (raised when the list
	// overflows, see Revoke).
	notBefore  time.Time
	epochRaise int
	queue      []revokedEntry // ordered by until (now+ttl is monotone)
}

// NewSessionManager builds the manager with the session-cookie subkey of kr.
func NewSessionManager(kr *Keyring, opts ...SessionOption) (*SessionManager, error) {
	if kr == nil {
		return nil, fmt.Errorf("%w: no keyring", ErrSessionConfig)
	}
	key := kr.Key(PurposeSessionCookie)
	defer clear(key)
	aead, err := newAEAD(key)
	if err != nil {
		return nil, err
	}
	m := &SessionManager{
		aead: aead, now: time.Now, ttl: DefaultSessionTTL, absMax: DefaultSessionAbsoluteMax,
		renewAfter: DefaultSessionRenewAfter, maxRevoked: DefaultMaxRevoked, revoked: make(map[string]struct{}),
	}
	for _, o := range opts {
		o(m)
	}
	return m, nil
}

// TTL returns the sliding lifetime.
func (m *SessionManager) TTL() time.Duration { return m.ttl }

// New creates a session for p with a fresh random id (so a login never reuses
// an id that existed before: no session fixation) and returns it with the sealed
// cookie value. p must not be anonymous.
//
//aedes:secret-result
func (m *SessionManager) New(p Principal) (Session, string, error) {
	if p.IsAnonymous() || p.Subject == "" || !p.Source.Valid() {
		return Session{}, "", fmt.Errorf("%w: anonymous principal", ErrSessionConfig)
	}
	id := make([]byte, sessionIDBytes)
	if _, err := io.ReadFull(rand.Reader, id); err != nil {
		return Session{}, "", fmt.Errorf("auth: session id: %w", err)
	}
	now := m.now().UTC().Truncate(time.Second)
	cp := p.Clone()
	cp.CreateRooms = nil
	s := Session{ID: base64.RawURLEncoding.EncodeToString(id), Principal: cp, Born: now}
	v, err := m.seal(&s, now)
	if err != nil {
		return Session{}, "", err
	}
	return s, v, nil
}

func (m *SessionManager) seal(s *Session, now time.Time) (string, error) {
	s.IssuedAt = now
	s.ExpiresAt = now.Add(m.ttl)
	if limit := s.Born.Add(m.absMax); s.ExpiresAt.After(limit) {
		s.ExpiresAt = limit
	}
	p := s.Principal
	rooms := p.Rooms
	if rooms == nil {
		rooms = []string{}
	}
	raw, err := json.Marshal(sessionWire{
		Type: PurposeSessionCookie.TokenType(), ID: s.ID, Subject: p.Subject, Name: p.Name, Email: p.Email,
		Presenter: p.Presenter, Rooms: rooms, Source: string(p.Source), LockName: p.LockName,
		Born: s.Born.Unix(), Issued: s.IssuedAt.Unix(), Expires: s.ExpiresAt.Unix(),
	})
	if err != nil {
		return "", fmt.Errorf("auth: seal session: %w", err)
	}
	defer clear(raw)
	nonce := make([]byte, m.aead.NonceSize(), m.aead.NonceSize()+len(raw)+m.aead.Overhead())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", fmt.Errorf("auth: session nonce: %w", err)
	}
	out := m.aead.Seal(nonce, nonce, raw, []byte(sessionAAD))
	enc := base64.RawURLEncoding.EncodeToString(out)
	if len(enc) > maxSessionCookieBytes-len(SessionCookieName)-1 {
		return "", ErrSessionTooLarge
	}
	return enc, nil
}

// Open authenticates a cookie value. Any problem (size, encoding, tamper, wrong
// key, wrong purpose, expired, revoked, malformed content) yields ok=false: the
// request is anonymous.
func (m *SessionManager) Open(value string) (Session, bool) {
	if value == "" || len(value) > maxSessionCookieBytes {
		return Session{}, false
	}
	// Strict: non-zero trailing bits are refused, and the canonical re-encoding must
	// equal the input, so exactly one string stands for a sealed value.
	raw, err := base64.RawURLEncoding.Strict().DecodeString(value)
	if err != nil || base64.RawURLEncoding.EncodeToString(raw) != value || len(raw) < m.aead.NonceSize()+m.aead.Overhead() {
		return Session{}, false
	}
	ns := m.aead.NonceSize()
	pt, err := m.aead.Open(nil, raw[:ns], raw[ns:], []byte(sessionAAD))
	if err != nil {
		return Session{}, false
	}
	defer clear(pt)
	var w sessionWire
	if err := json.Unmarshal(pt, &w); err != nil {
		return Session{}, false
	}
	if w.Type != PurposeSessionCookie.TokenType() || w.ID == "" || w.Subject == "" {
		return Session{}, false
	}
	src := PrincipalSource(w.Source)
	if !src.Valid() || src == SourceAnonymous {
		return Session{}, false
	}
	now := m.now()
	s := Session{
		ID: w.ID, Born: time.Unix(w.Born, 0).UTC(), IssuedAt: time.Unix(w.Issued, 0).UTC(), ExpiresAt: time.Unix(w.Expires, 0).UTC(),
		Principal: Principal{
			Subject: w.Subject, Name: w.Name, Email: w.Email, Presenter: w.Presenter,
			Rooms: append([]string(nil), w.Rooms...), Source: src, LockName: w.LockName,
		},
	}
	if !now.Before(s.ExpiresAt) || !now.Before(s.Born.Add(m.absMax)) || s.IssuedAt.After(now.Add(time.Minute)) {
		return Session{}, false
	}
	if m.isRevoked(s, now) {
		return Session{}, false
	}
	return s, true
}

// Renew slides the session: when the copy is older than the renew age it
// returns a freshly sealed value (same id, expiry pushed forward, never past the
// absolute limit) and true.
//
//aedes:secret-result
func (m *SessionManager) Renew(s Session) (Session, string, bool) {
	now := m.now().UTC().Truncate(time.Second)
	if now.Sub(s.IssuedAt) < m.renewAfter {
		return s, "", false
	}
	n := s
	n.Principal = s.Principal.Clone()
	v, err := m.seal(&n, now)
	if err != nil {
		return s, "", false
	}
	return n, v, true
}

// Revoke invalidates the session id on this server until any copy of the cookie
// would have expired anyway.
func (m *SessionManager) Revoke(s Session) {
	if s.ID == "" {
		return
	}
	now := m.now()
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sweepLocked(now)
	if _, dup := m.revoked[s.ID]; dup {
		return
	}
	if len(m.queue) >= m.maxRevoked {
		// Full: never drop a revocation that is still live. Raise the epoch
		// instead: every session born up to now is treated as revoked and the
		// list restarts empty. Effect: a mass forced logout, only reachable by
		// abusing logout at a rate of maxRevoked per session TTL.
		m.notBefore = now
		m.epochRaise++
		clear(m.revoked)
		m.queue = m.queue[:0]
		return
	}
	m.revoked[s.ID] = struct{}{}
	m.queue = append(m.queue, revokedEntry{id: s.ID, until: now.Add(m.ttl)})
}

// Revoked returns the number of ids on the revocation list (tests, metrics).
func (m *SessionManager) Revoked() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sweepLocked(m.now())
	return len(m.revoked)
}

func (m *SessionManager) isRevoked(s Session, now time.Time) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sweepLocked(now)
	if !m.notBefore.IsZero() && !s.Born.After(m.notBefore) {
		return true
	}
	_, ok := m.revoked[s.ID]
	return ok
}

// EpochRaises counts how many times a full revocation list forced the epoch up
// (each one logged out every session born before it).
func (m *SessionManager) EpochRaises() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.epochRaise
}

func (m *SessionManager) sweepLocked(now time.Time) {
	i := 0
	for i < len(m.queue) && !now.Before(m.queue[i].until) {
		delete(m.revoked, m.queue[i].id)
		i++
	}
	if i > 0 {
		m.queue = append(m.queue[:0], m.queue[i:]...)
	}
}

// FromRequest opens the session cookie of r.
func (m *SessionManager) FromRequest(r *http.Request) (Session, bool) {
	c, err := r.Cookie(SessionCookieName)
	if err != nil {
		return Session{}, false
	}
	return m.Open(c.Value)
}

// Cookie builds the Set-Cookie for a sealed value of s.
func (m *SessionManager) Cookie(value string, s Session) *http.Cookie {
	return &http.Cookie{
		Name: SessionCookieName, Value: value, Path: "/", Expires: s.ExpiresAt,
		MaxAge:   max(1, int(s.ExpiresAt.Sub(s.IssuedAt)/time.Second)),
		HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
	}
}

// ClearCookie builds the Set-Cookie that deletes the session cookie.
func ClearCookie() *http.Cookie {
	return &http.Cookie{
		Name: SessionCookieName, Value: "", Path: "/", MaxAge: -1, Expires: time.Unix(0, 0),
		HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
	}
}

func newAEAD(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("auth: session cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("auth: session cipher: %w", err)
	}
	return aead, nil
}
