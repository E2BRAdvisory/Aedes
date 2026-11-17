package middleware

import (
	"container/list"
	"log/slog"
	"math"
	"net/http"
	"net/netip"
	"strconv"
	"sync"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// HTTP rate limiting by route class ([01] 4.5, [04], [05] P1-T06).
//
// Design decisions:
//
//   - The token bucket is our own (a few lines) instead of golang.org/x/time/rate, like
//     internal/ai/ratelimit.go: it reads an injectable clock (deterministic tests), it
//     can report the remaining tokens and the time to refill for the RateLimit-* headers
//     (rate.Limiter cannot), and the module gains no dependency. Deviation from the
//     wording of [05] P1-T06, declared in the task report.
//   - Memory is bounded. Each class owns an LRU table of at most RateMaxKeys buckets.
//     A bucket idle for RateIdleTTL (10 minutes) is dropped when it reaches the cold end
//     of the list; when the table is full the least recently used bucket is evicted. Both
//     are O(1) amortised on the request path: there is no goroutine, no timer and nothing
//     to shut down. A dropped bucket restarts full, so eviction can only make the limiter
//     more lenient, and only for an attacker who controls RateMaxKeys distinct keys.
//   - The key is the client address from ClientIP, reduced like auth.LimiterIPKey (IPv4
//     as is, IPv6 to its /64, IPv4-mapped IPv6 as IPv4). The `api` class adds the API key
//     name; the key itself is never seen here.
//   - Degraded or missing client address (ClientIPDegraded: the resolved address is a
//     trusted proxy; no address at all: unix socket): the request does NOT get a bucket
//     named after the proxy, which would look like a per-client limit. DECISION (the
//     specification is silent): fail closed. All of them share
//     one per-class bucket whose key is the fixed text "shared-unresolved"; that bucket is
//     the same size as a client's, so a misconfigured proxy fails closed (it throttles the
//     whole class) instead of letting everybody through, and a warning (at most one per
//     minute and class) tells the operator to fix server.trusted_proxies or the proxy
//     headers.
//   - Static assets are not limited: do not wrap them.

// Sizes and times with a fixed value.
const (
	// RateIdleTTL is how long an unused bucket is kept ([05] P1-T06).
	RateIdleTTL = 10 * time.Minute
	// RateMaxKeys is the default cap on the buckets of one class.
	RateMaxKeys = 100_000

	rlMessage       = "Too many requests, please slow down."
	rlSharedKey     = "shared-unresolved"
	rlMaxKeyNameLen = 128
	rlMaxWait       = 100 * 365 * 24 * time.Hour // cap on Retry-After / RateLimit-Reset
	rlWarnEvery     = time.Minute
)

// RateClock is the time source of the limiter. Injectable for deterministic tests.
type RateClock interface{ Now() time.Time }

// RateClockFunc adapts a function to RateClock.
type RateClockFunc func() time.Time

// Now implements RateClock.
func (f RateClockFunc) Now() time.Time { return f() }

type rlSystemClock struct{}

func (rlSystemClock) Now() time.Time { return time.Now() }

// RateLimiter hands out per-class middleware that share a clock, a logger and a reject hook.
// It is safe for concurrent use.
type RateLimiter struct {
	clock    RateClock
	logger   *slog.Logger
	maxKeys  int
	onReject func(class string)
}

// RateOption customises NewRateLimiter.
type RateOption func(*RateLimiter)

// WithRateClock sets the time source (tests).
func WithRateClock(c RateClock) RateOption {
	return func(l *RateLimiter) {
		if c != nil {
			l.clock = c
		}
	}
}

// WithRateLogger sets the logger of the degraded-address warning. Nil: no log.
func WithRateLogger(lg *slog.Logger) RateOption { return func(l *RateLimiter) { l.logger = lg } }

// WithRateMaxKeys caps the buckets of each class (default RateMaxKeys). Values below 1 are ignored.
func WithRateMaxKeys(n int) RateOption {
	return func(l *RateLimiter) {
		if n > 0 {
			l.maxKeys = n
		}
	}
}

// WithRateRejectHook registers a callback run on every 429 (metric
// aedes_ratelimit_rejections_total{scope="http",class}). It must not block and must not
// keep the class name beyond the call. Nil: none.
func WithRateRejectHook(f func(class string)) RateOption {
	return func(l *RateLimiter) { l.onReject = f }
}

// NewRateLimiter builds a limiter.
func NewRateLimiter(opts ...RateOption) *RateLimiter {
	l := &RateLimiter{clock: rlSystemClock{}, maxKeys: RateMaxKeys}
	for _, o := range opts {
		o(l)
	}
	return l
}

// ClassOption customises one class.
type ClassOption func(*rlClass)

// WithKeyName adds a second bucket, ip|name, next to the one of the address alone ([01] 4.5:
// `api` is limited per key and IP). Both have the class limit and a request must pass both;
// the headers report the most restrictive. f must return only the NAME of an API key that
// has already been verified, and "" otherwise (anonymous, unknown or wrong key): an
// unverified name would let a client change it on every request. The name is truncated to
// 128 bytes. It must be the name, never the key itself.
func WithKeyName(f func(*http.Request) string) ClassOption {
	return func(c *rlClass) { c.keyName = f }
}

// Class returns the middleware of a route class. name is a stable label (`login`,
// `connect_token`, `service_tokens`, `api`, `gif`, `is_room_active`, `test`, `ws_upgrade`)
// for the reject hook. A rate with a non-positive Max or Window gives a pass-through.
// Every call makes an independent table: wrap all the routes of a class with one
// returned middleware.
func (l *RateLimiter) Class(name string, rate config.Rate, opts ...ClassOption) func(http.Handler) http.Handler {
	win := rate.Window.Std()
	if rate.Max <= 0 || win <= 0 {
		return func(next http.Handler) http.Handler { return next }
	}
	burst := rate.Burst
	if burst <= 0 {
		burst = rate.Max
	}
	c := &rlClass{
		l: l, name: name, limit: rate.Max,
		perSec: float64(rate.Max) / win.Seconds(), burst: float64(burst),
		table: make(map[string]*list.Element), lru: list.New(),
	}
	for _, o := range opts {
		o(c)
	}
	return c.middleware
}

type rlEntry struct {
	key    string
	tokens float64
	last   time.Time // last refill and last use
}

type rlClass struct {
	l       *RateLimiter
	name    string
	limit   int     // Max, for RateLimit-Limit
	perSec  float64 // refill rate
	burst   float64
	keyName func(*http.Request) string

	mu       sync.Mutex
	table    map[string]*list.Element
	lru      *list.List // front = most recently used
	lastWarn time.Time
}

// decision is the outcome of one take.
type rlDecision struct {
	allowed   bool
	remaining int
	retry     time.Duration // until one token is available (rejected only)
	reset     time.Duration // until the bucket is full again
}

// take charges one token from every bucket in keys, or from none: if any bucket is empty
// the request is refused and nothing is charged (the buckets are only inspected until all
// agree, so there is nothing to refund). The decision reports the most restrictive bucket.
func (c *rlClass) take(keys []string, now time.Time) rlDecision {
	c.mu.Lock()
	defer c.mu.Unlock()

	// Drop buckets idle for RateIdleTTL, from the cold end.
	for e := c.lru.Back(); e != nil; e = c.lru.Back() {
		if now.Sub(e.Value.(*rlEntry).last) < RateIdleTTL {
			break
		}
		c.remove(e)
	}

	ents := make([]*rlEntry, len(keys))
	allowed := true
	for i, k := range keys {
		ents[i] = c.entry(k, now)
		if ents[i].tokens < 1-1e-9 {
			allowed = false
		}
	}
	d := rlDecision{allowed: allowed, remaining: math.MaxInt}
	for _, ent := range ents {
		if allowed {
			ent.tokens--
		} else if ent.tokens < 1-1e-9 {
			d.retry = max(d.retry, secondsToDuration((1-ent.tokens)/c.perSec))
		}
		d.remaining = min(d.remaining, int(math.Floor(ent.tokens+1e-9)))
		d.reset = max(d.reset, secondsToDuration((c.burst-ent.tokens)/c.perSec))
	}
	return d
}

// entry returns the refilled bucket of key, creating it full when absent. mu must be held.
func (c *rlClass) entry(key string, now time.Time) *rlEntry {
	if el, ok := c.table[key]; ok {
		ent := el.Value.(*rlEntry)
		if dt := now.Sub(ent.last); dt > 0 {
			ent.tokens = math.Min(c.burst, ent.tokens+dt.Seconds()*c.perSec)
			ent.last = now
		}
		c.lru.MoveToFront(el)
		return ent
	}
	for len(c.table) >= c.l.maxKeys {
		c.remove(c.lru.Back())
	}
	ent := &rlEntry{key: key, tokens: c.burst, last: now}
	c.table[key] = c.lru.PushFront(ent)
	return ent
}

func (c *rlClass) remove(e *list.Element) {
	delete(c.table, e.Value.(*rlEntry).key)
	c.lru.Remove(e)
}

func secondsToDuration(s float64) time.Duration {
	if s <= 0 || math.IsNaN(s) {
		return 0
	}
	if s >= rlMaxWait.Seconds() { // also +Inf: never overflow int64 nanoseconds
		return rlMaxWait
	}
	return time.Duration(math.Ceil(s * float64(time.Second)))
}

func (c *rlClass) warnDegraded(r *http.Request, now time.Time, noAddr bool) {
	if c.l.logger == nil {
		return
	}
	c.mu.Lock()
	due := now.Sub(c.lastWarn) >= rlWarnEvery
	if due {
		c.lastWarn = now
	}
	c.mu.Unlock()
	if due {
		c.l.logger.WarnContext(r.Context(), "rate limit: client address unresolved, requests share one bucket; check server.trusted_proxies and the proxy forwarding headers (X-Forwarded-For)",
			slog.String("class", c.name), slog.Bool("no_address", noAddr))
	}
}

// keys returns the buckets a request is charged to: always the one of the client address
// alone, and with WithKeyName and a non-empty name also ip|name. Charging the address-only
// bucket always is what stops a client from minting a fresh bucket by changing the name.
func (c *rlClass) keys(r *http.Request, now time.Time) []string {
	addr, ok := ClientIP(r.Context())
	degraded := ClientIPDegraded(r.Context())
	var k string
	if !ok || !addr.IsValid() || degraded {
		c.warnDegraded(r, now, !ok || !addr.IsValid())
		k = rlSharedKey
	} else {
		k = rlIPKey(addr)
	}
	if c.keyName != nil {
		if n := c.keyName(r); n != "" {
			if len(n) > rlMaxKeyNameLen {
				n = n[:rlMaxKeyNameLen]
			}
			return []string{k, k + "|" + n}
		}
	}
	return []string{k}
}

// rlIPKey reduces an address like auth.LimiterIPKey: IPv4 as is, IPv6 to its /64.
// (httpserver may not import auth, so the rule is repeated; a test pins the two together
// for the cases that matter.)
func rlIPKey(ip netip.Addr) string {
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

func (c *rlClass) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		now := c.l.clock.Now()
		d := c.take(c.keys(r, now), now)
		h := w.Header()
		h.Set("RateLimit-Limit", strconv.Itoa(c.limit))
		h.Set("RateLimit-Remaining", strconv.Itoa(d.remaining))
		h.Set("RateLimit-Reset", strconv.FormatInt(ceilSeconds(d.reset), 10))
		if d.allowed {
			next.ServeHTTP(w, r)
			return
		}
		if c.l.onReject != nil {
			c.l.onReject(c.name)
		}
		writeRateLimited(w, r, d.retry)
	})
}

func ceilSeconds(d time.Duration) int64 {
	return (int64(d) + int64(time.Second) - 1) / int64(time.Second)
}

func writeRateLimited(w http.ResponseWriter, r *http.Request, retry time.Duration) {
	WriteError(w, r, http.StatusTooManyRequests, protocol.CodeRateLimited, rlMessage, WithRetryAfter(retry))
}
