package auth

// hostusers.go turns the host accounts of the configuration (auth.host_users,
// 01 section 4.1) into the domain type and verifies logins against them. The
// compact and JSON textual forms are parsed by config.ParseHostUsers; this file
// converts the result: it applies the allowed_rooms default, hashes plaintext
// passwords and builds the constant-time lookup.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync/atomic"

	"golang.org/x/crypto/bcrypt"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// defaultAllowedRooms is applied to a host user with no allowed_rooms. It is
// applied here and not in Principal, where an empty Rooms must fail closed.
func defaultAllowedRooms() []string { return []string{"*"} }

// passwordHash is a bcrypt hash. It is not the password, but it is what an
// attacker needs for an offline attack, so it never reaches a log or a format
// verb.
//
//aedes:secret
type passwordHash []byte

// String implements fmt.Stringer.
func (passwordHash) String() string { return "[redacted]" }

// GoString implements fmt.GoStringer.
func (passwordHash) GoString() string { return "auth.passwordHash([redacted])" }

// LogValue implements slog.LogValuer.
func (passwordHash) LogValue() slog.Value { return slog.StringValue("[redacted]") }

// HostUser is one host account in the domain form: no plaintext password, only
// its bcrypt hash.
type HostUser struct {
	// Username is the login name as configured. Logins match it
	// case-insensitively (config refuses two names that differ only in case).
	Username string
	// DisplayName is the name shown in the room; empty means Username.
	DisplayName string
	// Rooms is the allow-list of room globs, never empty ("*" by default).
	Rooms []string

	hash passwordHash
}

// String implements fmt.Stringer: the username only.
func (u HostUser) String() string { return "HostUser(" + u.Username + ")" }

// LogValue implements slog.LogValuer.
func (u HostUser) LogValue() slog.Value { return slog.StringValue(u.String()) }

// PasswordOption configures the hashing done while parsing host users.
type PasswordOption func(*passwordConfig)

type passwordConfig struct{ cost int }

// WithHashCost sets the bcrypt cost used to hash plaintext host passwords and the
// dummy hash of unknown users (default DefaultBcryptCost); tests use bcrypt.MinCost.
func WithHashCost(cost int) PasswordOption { return func(c *passwordConfig) { c.cost = cost } }

func newPasswordConfig(opts []PasswordOption) passwordConfig {
	c := passwordConfig{cost: DefaultBcryptCost}
	for _, o := range opts {
		o(&c)
	}
	return c
}

// foldUsername is the canonical form used to match usernames.
func foldUsername(s string) string { return strings.ToLower(s) }

// ParseHostUsers converts the configured host users into the domain type.
//
//   - allowed_rooms empty -> ["*"]; an empty entry in a non-empty list is an
//     error (it is not silently widened to the default);
//   - a password that is a bcrypt hash ("$2a$", "$2b$", "$2y$", well formed,
//     cost at most 16) is kept; any other value is plaintext and is hashed now,
//     so the plaintext lives no longer than this call. A plaintext longer than
//     MaxPasswordBytes is refused with an error wrapping ErrPasswordTooLong;
//   - an empty username or password, a duplicate username (case-insensitive) and
//     the default pair username/password are errors.
//
// Errors name the entry by index and never contain a password.
func ParseHostUsers(cfg config.HostUsers, opts ...PasswordOption) ([]HostUser, error) {
	pc := newPasswordConfig(opts)
	users := make([]HostUser, 0, len(cfg))
	seen := make(map[string]struct{}, len(cfg))
	for i, c := range cfg {
		where := fmt.Sprintf("host user %d", i+1)
		if strings.TrimSpace(c.Username) == "" {
			return nil, fmt.Errorf("%s: empty username", where)
		}
		key := foldUsername(c.Username)
		if _, dup := seen[key]; dup {
			return nil, fmt.Errorf("%s: duplicate username", where)
		}
		seen[key] = struct{}{}
		if !c.Password.IsSet() {
			return nil, fmt.Errorf("%s: empty password", where)
		}
		if c.Username == "username" && c.Password.Equal("password") {
			return nil, fmt.Errorf("%s: default credentials are refused", where)
		}
		hash, err := hostPasswordHash(c.Password, pc.cost)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", where, err)
		}
		rooms := defaultAllowedRooms()
		if len(c.AllowedRooms) > 0 {
			rooms = make([]string, 0, len(c.AllowedRooms))
			for _, r := range c.AllowedRooms {
				if strings.TrimSpace(r) == "" {
					return nil, fmt.Errorf("%s: empty allowed_rooms entry", where)
				}
				rooms = append(rooms, r)
			}
		}
		users = append(users, HostUser{Username: c.Username, DisplayName: c.DisplayName, Rooms: rooms, hash: hash})
	}
	return users, nil
}

// ParseHostUsersString parses the compact ("user:pass[:name[:r1|r2]]") or JSON
// form with config.ParseHostUsers and converts the result with ParseHostUsers.
func ParseHostUsersString(s string, opts ...PasswordOption) ([]HostUser, error) {
	cfg, err := config.ParseHostUsers(s)
	if err != nil {
		return nil, fmt.Errorf("parse host users: %w", err)
	}
	return ParseHostUsers(cfg, opts...)
}

// looksLikeBcrypt mirrors the config package: the prefix of a bcrypt hash and its
// 59-byte minimum length.
func looksLikeBcrypt(s string) bool {
	return len(s) >= 59 && (strings.HasPrefix(s, "$2a$") || strings.HasPrefix(s, "$2b$") || strings.HasPrefix(s, "$2y$"))
}

func hostPasswordHash(pw config.Secret, cost int) (passwordHash, error) {
	raw := []byte(pw.Reveal())
	defer clear(raw)
	if looksLikeBcrypt(string(raw)) {
		if err := checkHashCost(raw); err != nil {
			return nil, err
		}
		return passwordHash(bytes.Clone(raw)), nil
	}
	h, err := HashPassword(raw, cost)
	if err != nil {
		return nil, err
	}
	return passwordHash(h), nil
}

// HostUsers verifies host logins. It is immutable after construction and safe for
// concurrent use.
//
// Two ways to verify, both with the same cost for every username:
//   - VerifyAsync runs the bcrypt comparisons in a BcryptPool, bounded by the
//     pool's workers and queue. The /login handler must use it (01 section 3:
//     /login belongs to the auth bcrypt pool, so that concurrent bcrypt work
//     stays bounded however many addresses log in);
//   - Verify runs them on the calling goroutine; it exists for tools and tests.
//
// Neither may be called from a hub goroutine.
type HostUsers struct {
	users    []HostUser
	digests  [][sha256.Size]byte // SHA-256 of the folded username, same order as users
	userCost []int               // bcrypt cost of each account hash
	costs    []int               // the distinct costs among users, ascending
	dummies  map[int]passwordHash
	verify   func(hash passwordHash, pw []byte) bool
}

// NewHostUsers builds the verifier from users returned by ParseHostUsers. A user
// without a hash is an error. The cost option is used only when there are no
// users (the dummy comparison of a login against an empty list).
//
// For each distinct bcrypt cost among the account hashes it keeps a dummy hash
// of that cost, never matching: a login performs one comparison per distinct
// cost (see Verify), so an unknown user costs exactly what a known one does even
// when the hashes have different costs.
func NewHostUsers(users []HostUser, opts ...PasswordOption) (*HostUsers, error) {
	pc := newPasswordConfig(opts)
	h := &HostUsers{
		users:    make([]HostUser, len(users)),
		digests:  make([][sha256.Size]byte, len(users)),
		userCost: make([]int, len(users)),
		dummies:  make(map[int]passwordHash),
		verify:   func(hash passwordHash, pw []byte) bool { return VerifyPassword(hash, pw) },
	}
	for i, u := range users {
		if len(u.hash) == 0 {
			return nil, fmt.Errorf("host user %d: no password hash (use ParseHostUsers)", i+1)
		}
		c, err := bcrypt.Cost(u.hash)
		if err != nil {
			return nil, fmt.Errorf("host user %d: malformed bcrypt hash", i+1)
		}
		h.userCost[i] = c
		if _, ok := h.dummies[c]; !ok {
			h.dummies[c] = nil
			h.costs = append(h.costs, c)
		}
		u.Rooms = append([]string(nil), u.Rooms...)
		if len(u.Rooms) == 0 {
			u.Rooms = defaultAllowedRooms()
		}
		h.users[i] = u
		h.digests[i] = sha256.Sum256([]byte(foldUsername(u.Username)))
	}
	if len(h.costs) == 0 {
		h.costs = []int{max(pc.cost, bcrypt.MinCost)}
		h.dummies[h.costs[0]] = nil
	}
	slices.Sort(h.costs)
	for _, c := range h.costs {
		pw := make([]byte, 32)
		if _, err := rand.Read(pw); err != nil {
			return nil, fmt.Errorf("host users: dummy hash: %w", err)
		}
		d, err := HashPassword(pw, c)
		if err != nil {
			return nil, fmt.Errorf("host users: dummy hash: %w", err)
		}
		h.dummies[c] = d
	}
	return h, nil
}

// LoadHostUsers is ParseHostUsers followed by NewHostUsers.
func LoadHostUsers(cfg config.HostUsers, opts ...PasswordOption) (*HostUsers, error) {
	users, err := ParseHostUsers(cfg, opts...)
	if err != nil {
		return nil, err
	}
	return NewHostUsers(users, opts...)
}

// Len returns the number of accounts.
func (h *HostUsers) Len() int { return len(h.users) }

type verifyStep struct {
	hash passwordHash
	real bool // the account's own hash; false for a dummy
}

// plan lists the bcrypt comparisons of one login: one per distinct cost, the
// account hash at its own cost and a dummy at every other, all dummies for an
// unknown user. Every username digest is compared (constant time, no early exit,
// on SHA-256 digests so that neither the content nor the length of the names is
// compared directly). The set of costs run is the same for every username.
func (h *HostUsers) plan(username string) (steps []verifyStep, idx int, found bool) {
	d := sha256.Sum256([]byte(foldUsername(username)))
	f := 0
	for i := range h.digests {
		eq := subtle.ConstantTimeCompare(h.digests[i][:], d[:])
		idx = subtle.ConstantTimeSelect(eq, i, idx)
		f |= eq
	}
	found = f == 1
	steps = make([]verifyStep, 0, len(h.costs))
	for _, c := range h.costs {
		if found && h.userCost[idx] == c {
			steps = append(steps, verifyStep{hash: h.users[idx].hash, real: true})
		} else {
			steps = append(steps, verifyStep{hash: h.dummies[c]})
		}
	}
	return steps, idx, found
}

// Verify checks a login on the calling goroutine. On success it returns the
// Principal of the account (Source host_user, Subject "host:<username>", Name the
// display name or the username, LockName set, Rooms the allow-list) and true.
// Presenter stays false: the access policy grants presenter rights to a host user
// from the Source and Rooms, not from a flag here.
//
// The work does not depend on the username: one bcrypt comparison per distinct
// cost among the accounts, the real hash at its cost and dummies at the others.
// A password longer than MaxPasswordBytes never matches (see ErrPasswordTooLong).
// The login handler must use VerifyAsync instead.
func (h *HostUsers) Verify(username, password string) (Principal, bool) {
	steps, idx, found := h.plan(username)
	pw := []byte(password)
	defer clear(pw)
	ok := false
	for _, s := range steps {
		r := h.verify(s.hash, pw)
		if s.real {
			ok = r
		}
	}
	if !ok || !found {
		return Principal{}, false
	}
	return h.users[idx].principal(), true
}

// VerifyAsync is Verify with the bcrypt comparisons (the dummy ones too) run by
// pool. It never blocks: when the pool refuses a comparison (queue full or
// closed) it returns false and done is NOT called, and the caller answers
// server.busy. When it returns true, done is called exactly once, from a pool
// goroutine, with the Principal and true on success and the zero Principal and
// false otherwise (wrong credentials, ctx cancelled before the comparisons ran,
// pool closed meanwhile). done must not block, see BcryptPool. If the pool
// refuses part-way, the comparisons already queued still run and their results
// are discarded.
func (h *HostUsers) VerifyAsync(ctx context.Context, pool BcryptPool, username, password string, done func(p Principal, ok bool)) bool {
	if ctx == nil || pool == nil || done == nil {
		return false
	}
	steps, idx, found := h.plan(username)
	pw := []byte(password)
	defer clear(pw)
	var remaining atomic.Int32
	remaining.Store(int32(len(steps))) // #nosec G115 -- one step per distinct cost, a handful
	var matched atomic.Bool
	for _, s := range steps {
		real := s.real
		cb := func(ok bool) {
			if real && ok {
				matched.Store(true)
			}
			if remaining.Add(-1) == 0 {
				if found && matched.Load() {
					done(h.users[idx].principal(), true)
					return
				}
				done(Principal{}, false)
			}
		}
		if !pool.Verify(ctx, s.hash, pw, cb) {
			return false // remaining never reaches 0: done stays uncalled
		}
	}
	return true
}

func (u HostUser) principal() Principal {
	name := u.DisplayName
	if name == "" {
		name = u.Username
	}
	return Principal{
		Subject:  "host:" + u.Username,
		Name:     name,
		Rooms:    append([]string(nil), u.Rooms...),
		Source:   SourceHostUser,
		LockName: true,
	}
}
