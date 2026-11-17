package auth

// password.go holds the password machinery shared by the host login, the static
// `password` access mode and the runtime room lock (01 sections 3.6, 4.1, 4.2,
// 4.5, R13): bcrypt hashing and verification, the worker pool that keeps bcrypt
// off the room hub goroutine, and the attempt limiter.

import (
	"bytes"
	"container/list"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"regexp"
	"runtime"
	"strconv"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
)

const (
	// MaxPasswordBytes is the longest password bcrypt takes into account. The
	// algorithm silently ignores every byte after the 72nd, so a longer password
	// is never hashed and never matched (see ErrPasswordTooLong, HashPassword).
	MaxPasswordBytes = 72

	// DefaultBcryptCost is the cost used to hash passwords that Aedes hashes
	// itself (plaintext host passwords at load, the runtime lock): the 2^12
	// rounds of the "$2a$12$" hash of the spec examples.
	DefaultBcryptCost = 12

	// maxAcceptedBcryptCost bounds the cost of an operator supplied hash: a cost
	// of 31 would let one login attempt occupy a CPU for hours.
	maxAcceptedBcryptCost = 16

	// DefaultPoolWorkers and DefaultPoolQueue size the bcrypt pool (01 section 3.6).
	DefaultPoolWorkers = 4
	DefaultPoolQueue   = 64
)

// ErrPasswordTooLong is returned when a password longer than MaxPasswordBytes
// would have to be hashed. bcrypt (golang.org/x/crypto/bcrypt) rejects such
// passwords, and Aedes deliberately does not pre-hash them: hashes in the
// configuration are produced by operators with standard tools, and a pre-hash
// would make them unverifiable. Callers (room lock at runtime, config load) turn
// it into a validation error.
//
// A candidate password longer than MaxPasswordBytes can match no hash: the
// verification functions answer false for it, after a bcrypt run of the same
// cost as a failed verification so that the length cannot be inferred from the
// response time.
var ErrPasswordTooLong = bcrypt.ErrPasswordTooLong

// HashPassword returns the bcrypt hash of pw at cost (DefaultBcryptCost when
// cost is outside bcrypt.MinCost..maxAcceptedBcryptCost). It returns
// ErrPasswordTooLong for a password longer than MaxPasswordBytes and an error
// for an empty one. It runs bcrypt on the calling goroutine: never call it from
// a hub, use BcryptWorkerPool.Hash.
func HashPassword(pw []byte, cost int) ([]byte, error) {
	if len(pw) == 0 {
		return nil, errors.New("hash password: empty password")
	}
	if len(pw) > MaxPasswordBytes {
		return nil, ErrPasswordTooLong
	}
	if cost < bcrypt.MinCost || cost > maxAcceptedBcryptCost {
		cost = DefaultBcryptCost
	}
	h, err := bcrypt.GenerateFromPassword(pw, cost)
	if err != nil {
		return nil, fmt.Errorf("hash password: %w", err)
	}
	return h, nil
}

// VerifyPassword reports whether pw matches the bcrypt hash. A malformed hash,
// an empty password and a password longer than MaxPasswordBytes never match; the
// last case still burns a bcrypt run (see ErrPasswordTooLong). It runs bcrypt on
// the calling goroutine: never call it from a hub, use BcryptWorkerPool.Verify.
func VerifyPassword(hash, pw []byte) bool {
	if len(pw) > MaxPasswordBytes {
		// bcrypt would hash only the first 72 bytes and could report a match
		// for a longer candidate: run it for the time cost, then refuse.
		_ = bcrypt.CompareHashAndPassword(hash, pw[:MaxPasswordBytes])
		return false
	}
	if len(pw) == 0 {
		return false
	}
	return bcrypt.CompareHashAndPassword(hash, pw) == nil
}

// minAcceptedBcryptCost is the lowest cost of an operator supplied hash; it is
// the minimum the config package applies to the password_hash of a room rule.
const minAcceptedBcryptCost = 10

// bcryptHashRe is the shape config applies to room password hashes
// (internal/config validate.go, checkBcryptHash): $2a$/$2b$/$2y$, a two-digit
// cost, 22 salt and 31 hash characters. TestHostUsersBcryptHashShapeMatchesConfig pins the
// two together.
var bcryptHashRe = regexp.MustCompile(`^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{53}$`)

// checkHashCost validates a bcrypt hash supplied by an operator: well-formed,
// with a cost from minAcceptedBcryptCost to maxAcceptedBcryptCost. The error never
// contains the hash.
func checkHashCost(hash []byte) error {
	m := bcryptHashRe.FindSubmatch(hash)
	if m == nil {
		return errors.New("malformed bcrypt hash")
	}
	cost, _ := strconv.Atoi(string(m[1]))
	if cost < minAcceptedBcryptCost || cost > maxAcceptedBcryptCost {
		return fmt.Errorf("bcrypt cost must be between %d and %d", minAcceptedBcryptCost, maxAcceptedBcryptCost)
	}
	return nil
}

// BcryptPool verifies passwords off the caller's goroutine (R13). The room hub
// uses it for parked joins: it submits the job and keeps serving commands; the
// result re-enters the hub as a command.
type BcryptPool interface {
	// Verify queues the check of pw against hash and returns true when the job
	// was accepted. It never blocks: when the queue is full, or the pool is
	// closed, it returns false and done is NOT called (the caller answers
	// server.busy). When it returns true, done is called exactly once, from a
	// pool goroutine and never from the caller's: with the result of the
	// comparison, or with false when ctx was cancelled before the job started or
	// the pool was closed with the job still queued. hash and pw are copied; the
	// pool's copy of pw is wiped after use.
	//
	// done runs on a pool worker: it must not block (a blocked done holds a
	// worker). Callers re-enter their own loop with a non-blocking send or one
	// with a timeout, as the hub does for its commands. It may call the pool's
	// Close; it must not wait for anything that needs the same worker.
	Verify(ctx context.Context, hash, pw []byte, done func(ok bool)) bool
}

// PasswordHasher hashes passwords off the caller's goroutine (runtime room lock).
// Its submit and done contract, including "done must not block", is the one of
// BcryptPool.Verify.
type PasswordHasher interface {
	Hash(ctx context.Context, pw []byte, done func(hash []byte, err error)) bool
}

// PoolOption configures a BcryptWorkerPool.
type PoolOption func(*poolConfig)

type poolConfig struct {
	workers, queue, cost int
}

// WithPoolWorkers sets the number of workers (default DefaultPoolWorkers).
func WithPoolWorkers(n int) PoolOption { return func(c *poolConfig) { c.workers = n } }

// WithPoolQueue sets the queue capacity (default DefaultPoolQueue).
func WithPoolQueue(n int) PoolOption { return func(c *poolConfig) { c.queue = n } }

// WithPoolCost sets the bcrypt cost of Hash for this pool (default
// DefaultBcryptCost, 12). The cost is a per-pool setting: the runtime room lock
// passes 10 (P2-T11), tests use bcrypt.MinCost to stay fast. Verify takes the cost
// from the hash it is given.
func WithPoolCost(cost int) PoolOption { return func(c *poolConfig) { c.cost = cost } }

type poolJob struct {
	ctx   context.Context
	run   func()
	abort func() // calls done with the "not executed" answer
}

// BcryptWorkerPool is the BcryptPool and PasswordHasher of the server: a fixed
// set of worker goroutines fed by a bounded queue.
//
// Lifecycle: NewBcryptWorkerPool starts the workers; they stop, after the job
// they are running, when Close is called or the context given to the constructor
// is cancelled. Jobs still queued at that moment are drained and their done is
// called with the "not executed" answer. Close waits for the workers: when it
// returns no goroutine of the pool is left.
type BcryptWorkerPool struct {
	cost    int
	queue   chan poolJob
	ctx     context.Context
	cancel  context.CancelFunc
	wg      sync.WaitGroup
	workers sync.Map // goroutine id -> struct{}: the pool's own worker goroutines

	mu      sync.RWMutex // guards closed, stopCtx and the send on (and close of) queue
	closed  bool
	stopCtx func() bool // detaches the parent-context watcher
}

var (
	_ BcryptPool     = (*BcryptWorkerPool)(nil)
	_ PasswordHasher = (*BcryptWorkerPool)(nil)
)

// NewBcryptWorkerPool starts a pool owned by ctx (cancelling it closes the pool).
func NewBcryptWorkerPool(ctx context.Context, opts ...PoolOption) *BcryptWorkerPool {
	cfg := poolConfig{workers: DefaultPoolWorkers, queue: DefaultPoolQueue, cost: DefaultBcryptCost}
	for _, o := range opts {
		o(&cfg)
	}
	if cfg.workers < 1 {
		cfg.workers = DefaultPoolWorkers
	}
	if cfg.queue < 1 {
		cfg.queue = DefaultPoolQueue
	}
	pctx, cancel := context.WithCancel(ctx)
	p := &BcryptWorkerPool{cost: cfg.cost, queue: make(chan poolJob, cfg.queue), ctx: pctx, cancel: cancel}
	p.wg.Add(cfg.workers)
	for range cfg.workers {
		go p.worker()
	}
	// AfterFunc may run Close at once (ctx already cancelled): the field is only
	// touched under mu, and a Close that came first is detected here.
	stop := context.AfterFunc(ctx, p.Close)
	p.mu.Lock()
	p.stopCtx = stop
	closed := p.closed
	p.mu.Unlock()
	if closed {
		stop()
	}
	return p
}

func (p *BcryptWorkerPool) worker() {
	defer p.wg.Done()
	id := goroutineID()
	p.workers.Store(id, struct{}{})
	defer p.workers.Delete(id)
	for j := range p.queue {
		if p.ctx.Err() != nil || j.ctx.Err() != nil {
			guard(j.abort)
			continue
		}
		guard(j.run)
	}
}

// guard keeps a panicking done callback from killing a worker (and, unrecovered,
// the whole process). The panic value is not logged: it may carry a password.
func guard(fn func()) {
	defer func() {
		if recover() != nil {
			slog.Error("auth: bcrypt pool callback panicked")
		}
	}()
	fn()
}

// Close stops the pool and waits for the workers. It is idempotent and safe for
// concurrent use. Verify and Hash return false afterwards.
//
// Close may be called from inside a done callback: it then does not wait for
// the worker that is running the callback (that would wait for itself); the
// worker exits as soon as the callback returns.
func (p *BcryptWorkerPool) Close() {
	p.mu.Lock()
	if !p.closed {
		p.closed = true
		p.cancel() // before close(queue): the workers drain without running
		close(p.queue)
	}
	stop := p.stopCtx
	p.mu.Unlock()
	if stop != nil {
		stop()
	}
	if _, onWorker := p.workers.Load(goroutineID()); onWorker {
		return
	}
	p.wg.Wait()
}

// goroutineID returns the id of the calling goroutine, parsed from the first line
// of its stack ("goroutine 123 [running]:"). It is used only to recognise the
// pool's own workers in Close; 0 means "unknown", which no worker has.
func goroutineID() uint64 {
	var buf [64]byte
	b := buf[:runtime.Stack(buf[:], false)]
	b = bytes.TrimPrefix(b, []byte("goroutine "))
	if i := bytes.IndexByte(b, ' '); i > 0 {
		if id, err := strconv.ParseUint(string(b[:i]), 10, 64); err == nil {
			return id
		}
	}
	return 0
}

// QueueLen reports how many jobs wait for a worker (for metrics).
func (p *BcryptWorkerPool) QueueLen() int { return len(p.queue) }

func (p *BcryptWorkerPool) submit(j poolJob) bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	if p.closed {
		return false
	}
	select {
	case p.queue <- j:
		return true
	default:
		return false
	}
}

// Verify implements BcryptPool.
func (p *BcryptWorkerPool) Verify(ctx context.Context, hash, pw []byte, done func(ok bool)) bool {
	if ctx == nil || done == nil {
		return false
	}
	h, w := bytes.Clone(hash), bytes.Clone(pw)
	return p.submit(poolJob{
		ctx:   ctx,
		run:   func() { ok := VerifyPassword(h, w); clear(w); done(ok) },
		abort: func() { clear(w); done(false) },
	})
}

// Hash implements PasswordHasher. done receives ErrPasswordTooLong for a password
// over MaxPasswordBytes and ctx.Err() (or a pool-closed error) when the job was
// not executed.
func (p *BcryptWorkerPool) Hash(ctx context.Context, pw []byte, done func(hash []byte, err error)) bool {
	if ctx == nil || done == nil {
		return false
	}
	w := bytes.Clone(pw)
	return p.submit(poolJob{
		ctx: ctx,
		run: func() { h, err := HashPassword(w, p.cost); clear(w); done(h, err) },
		abort: func() {
			clear(w)
			err := ctx.Err()
			if err == nil {
				err = errPoolClosed
			}
			done(nil, err)
		},
	})
}

var errPoolClosed = errors.New("bcrypt pool closed")

// ---------------------------------------------------------------------------
// Attempt limiter

const (
	// DefaultMaxAttempts failures within DefaultAttemptWindow block the key for
	// DefaultAttemptBlock (01 section 4.5, parity MiroTalk roomPassword/login).
	DefaultMaxAttempts   = 5
	DefaultAttemptWindow = 15 * time.Minute
	DefaultAttemptBlock  = 15 * time.Minute
	// DefaultLimiterMaxKeys caps the memory of the limiter.
	DefaultLimiterMaxKeys = 10000

	// maxLimiterKeyBytes: longer keys (a hostile username) are replaced by their
	// SHA-256 so that an entry has bounded size.
	maxLimiterKeyBytes = 256
)

// LimiterClock is the time source of the limiter; the room Clock satisfies it.
type LimiterClock interface{ Now() time.Time }

type realLimiterClock struct{}

func (realLimiterClock) Now() time.Time { return time.Now() }

// LimiterOption configures an AttemptLimiter.
type LimiterOption func(*AttemptLimiter)

// WithLimiterClock injects the time source (tests).
func WithLimiterClock(c LimiterClock) LimiterOption { return func(l *AttemptLimiter) { l.clock = c } }

// WithLimiterPolicy sets the failures allowed per window and the block duration.
// Non-positive values keep the defaults.
func WithLimiterPolicy(maxAttempts int, window, block time.Duration) LimiterOption {
	return func(l *AttemptLimiter) {
		if maxAttempts > 0 {
			l.maxAttempts = maxAttempts
		}
		if window > 0 {
			l.window = window
		}
		if block > 0 {
			l.block = block
		}
	}
}

// WithLimiterMaxKeys caps the number of tracked keys (default DefaultLimiterMaxKeys).
func WithLimiterMaxKeys(n int) LimiterOption {
	return func(l *AttemptLimiter) {
		if n > 0 {
			l.maxKeys = n
		}
	}
}

type attemptEntry struct {
	key          string
	fails        []time.Time // charged attempts inside the window, oldest first
	blockedUntil time.Time   // zero when not blocked
	expiresAt    time.Time   // when the entry may be forgotten; monotone along its list
	elem         *list.Element
	inBlocked    bool // which list elem belongs to
}

// AttemptLimiter blocks a key after too many failed password attempts: 5 within
// 15 minutes block it for 15 minutes (defaults). Keys are built with RoomKey
// (room passwords) and UserKey (host login).
//
// The model is "charge first": Attempt counts the attempt BEFORE the password is
// checked and Reset forgets the key when the check succeeds. A check-after-the-
// fact model (look, verify, record the failure) would let any number of
// concurrent guesses through before the first failure was recorded.
//
// Memory is bounded without a goroutine. Entries live in two lists, unblocked
// and blocked, each ordered by expiry (every update extends the expiry, so the
// order is the update order); expired ones are dropped from the fronts on every
// call. When the cap is reached the oldest UNBLOCKED entry is evicted; a blocked
// entry is evicted only when no unblocked one exists, and each such eviction
// is counted (BlockedEvictions, for a metric), because it lets a blocked key
// try again. Safe for concurrent use.
type AttemptLimiter struct {
	clock       LimiterClock
	maxAttempts int
	window      time.Duration
	block       time.Duration
	maxKeys     int

	mu             sync.Mutex
	entries        map[string]*attemptEntry
	order          *list.List // unblocked *attemptEntry, front = oldest expiry
	blocked        *list.List // blocked *attemptEntry, front = oldest expiry
	blockedEvicted uint64
}

// NewAttemptLimiter builds a limiter with the spec defaults.
func NewAttemptLimiter(opts ...LimiterOption) *AttemptLimiter {
	l := &AttemptLimiter{
		clock:       realLimiterClock{},
		maxAttempts: DefaultMaxAttempts,
		window:      DefaultAttemptWindow,
		block:       DefaultAttemptBlock,
		maxKeys:     DefaultLimiterMaxKeys,
		entries:     make(map[string]*attemptEntry),
		order:       list.New(),
		blocked:     list.New(),
	}
	for _, o := range opts {
		o(l)
	}
	return l
}

// LimiterIPKey is the address part of a limiter key: an IPv4 address as is (an
// IPv4-mapped IPv6 address is unmapped first), an IPv6 address reduced to its /64
// prefix ("2001:db8::/64"), because one subscriber owns a whole /64 and a
// per-address key would give an attacker 2^64 fresh budgets. The zero Addr maps
// to "invalid". Pass the client address in the canonical form the realip
// middleware produces.
func LimiterIPKey(ip netip.Addr) string {
	if !ip.IsValid() {
		return "invalid"
	}
	ip = ip.Unmap().WithZone("")
	if ip.Is4() {
		return ip.String()
	}
	p, err := ip.Prefix(64)
	if err != nil {
		return ip.String()
	}
	return p.String()
}

// limiterIPKeyString is LimiterIPKey for a textual address; text that does not
// parse is used as is.
func limiterIPKeyString(ip string) string {
	if a, err := netip.ParseAddr(ip); err == nil {
		return LimiterIPKey(a)
	}
	return ip
}

// RoomKey is the limiter key of a room password attempt: the pair ip|room, with
// the address reduced by LimiterIPKey (the address must be in the canonical form
// of realip; IPv6 is grouped by /64). Room and user keys carry a distinguishing
// prefix, so that a room and a user with the same name never share a counter even
// in one limiter.
func RoomKey(ip netip.Addr, roomID string) string { return limiterKey("R|", LimiterIPKey(ip), roomID) }

// UserKey is the limiter key of a host login: the pair ip|user, with the address
// reduced like RoomKey. The username is folded to lower case, like HostUsers
// matches it, so changing the case does not buy fresh attempts.
func UserKey(ip netip.Addr, username string) string {
	return limiterKey("U|", LimiterIPKey(ip), foldUsername(username))
}

// RoomKeyString is RoomKey for an address held as text.
func RoomKeyString(ip, roomID string) string { return limiterKey("R|", limiterIPKeyString(ip), roomID) }

// UserKeyString is UserKey for an address held as text.
func UserKeyString(ip, username string) string {
	return limiterKey("U|", limiterIPKeyString(ip), foldUsername(username))
}

func limiterKey(kind, ip, subject string) string {
	k := kind + ip + "|" + subject
	if len(k) > maxLimiterKeyBytes {
		sum := sha256.Sum256([]byte(k))
		return "h:" + hex.EncodeToString(sum[:])
	}
	return k
}

// Attempt charges one attempt on key. It returns ok=false, and the time left in
// retryAfter, when the key is blocked (the attempt is then not charged and the
// block is not extended). Otherwise it returns ok=true: the caller verifies the
// password and calls Reset on success; on failure it does nothing. The attempt
// that brings the count to the maximum is allowed, and the key is blocked for the
// next ones.
func (l *AttemptLimiter) Attempt(key string) (retryAfter time.Duration, ok bool) {
	now := l.clock.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sweep(now)
	e := l.entries[key]
	if e == nil {
		e = l.insert(key)
	}
	if !e.blockedUntil.IsZero() {
		if now.Before(e.blockedUntil) {
			return e.blockedUntil.Sub(now), false
		}
		e.blockedUntil = time.Time{}
		e.fails = e.fails[:0]
	}
	e.fails = pruneBefore(e.fails, now.Add(-l.window))
	e.fails = append(e.fails, now)
	if len(e.fails) >= l.maxAttempts {
		e.blockedUntil = now.Add(l.block)
	}
	l.touch(e, now)
	return 0, true
}

// Blocked reports, without charging anything, whether key is blocked and for how
// long.
func (l *AttemptLimiter) Blocked(key string) (retryAfter time.Duration, blocked bool) {
	now := l.clock.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sweep(now)
	e := l.entries[key]
	if e == nil || e.blockedUntil.IsZero() || !now.Before(e.blockedUntil) {
		return 0, false
	}
	return e.blockedUntil.Sub(now), true
}

// Reset forgets key: call it when the password was right.
func (l *AttemptLimiter) Reset(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if e := l.entries[key]; e != nil {
		l.remove(e)
	}
}

// Refund gives back the last charged attempt of key: use it when the check never
// ran (the bcrypt pool was full, server.busy), so that an overloaded server does
// not burn the user's attempts. A block caused by that attempt is lifted.
func (l *AttemptLimiter) Refund(key string) {
	now := l.clock.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	e := l.entries[key]
	if e == nil || len(e.fails) == 0 {
		return
	}
	e.fails = e.fails[:len(e.fails)-1]
	if len(e.fails) < l.maxAttempts {
		e.blockedUntil = time.Time{}
	}
	if len(e.fails) == 0 && e.blockedUntil.IsZero() {
		l.remove(e)
		return
	}
	l.touch(e, now)
}

// Len returns the number of tracked keys (after dropping the expired ones).
func (l *AttemptLimiter) Len() int {
	now := l.clock.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sweep(now)
	return len(l.entries)
}

// BlockedEvictions counts the blocked entries evicted to make room (see the type
// documentation). A non-zero value means the key space is under flood.
func (l *AttemptLimiter) BlockedEvictions() uint64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.blockedEvicted
}

// insert adds an empty entry, evicting when the cap is reached. The caller holds
// mu and has swept.
func (l *AttemptLimiter) insert(key string) *attemptEntry {
	for len(l.entries) >= l.maxKeys {
		if front := l.order.Front(); front != nil {
			l.remove(front.Value.(*attemptEntry))
			continue
		}
		front := l.blocked.Front()
		if front == nil {
			break
		}
		l.remove(front.Value.(*attemptEntry))
		l.blockedEvicted++
	}
	e := &attemptEntry{key: key}
	e.elem = l.order.PushBack(e)
	l.entries[key] = e
	return e
}

// touch extends the expiry of e and moves it to the back of the list that matches
// its blocked state.
func (l *AttemptLimiter) touch(e *attemptEntry, now time.Time) {
	e.expiresAt = now.Add(max(l.window, l.block))
	isBlocked := !e.blockedUntil.IsZero()
	if isBlocked == e.inBlocked {
		if isBlocked {
			l.blocked.MoveToBack(e.elem)
		} else {
			l.order.MoveToBack(e.elem)
		}
		return
	}
	l.listOf(e).Remove(e.elem)
	e.inBlocked = isBlocked
	e.elem = l.listOf(e).PushBack(e)
}

func (l *AttemptLimiter) listOf(e *attemptEntry) *list.List {
	if e.inBlocked {
		return l.blocked
	}
	return l.order
}

func (l *AttemptLimiter) remove(e *attemptEntry) {
	l.listOf(e).Remove(e.elem)
	delete(l.entries, e.key)
}

// sweep drops expired entries from the front of both lists; it stops at the first
// live one of each, so a call costs the number of entries it removes.
func (l *AttemptLimiter) sweep(now time.Time) {
	for _, lst := range []*list.List{l.order, l.blocked} {
		for front := lst.Front(); front != nil; front = lst.Front() {
			e := front.Value.(*attemptEntry)
			if now.Before(e.expiresAt) {
				break
			}
			l.remove(e)
		}
	}
}

func pruneBefore(ts []time.Time, cutoff time.Time) []time.Time {
	i := 0
	for i < len(ts) && ts[i].Before(cutoff) {
		i++
	}
	return ts[:copy(ts, ts[i:])]
}
