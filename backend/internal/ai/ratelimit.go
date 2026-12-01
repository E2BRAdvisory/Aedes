package ai

import (
	"math"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Rate limiting, concurrency and output-token budgets of the AI gateway ([03] section 3.10).
//
// One RateLimiter serves both transports: the REST handlers (P3-T11) and the WebSocket
// `ai.request` path (P3-T12). It exposes data, never responses: a RateDecision carries what
// the REST layer needs for `RateLimit-*` / `Retry-After` and what the WebSocket layer needs for
// the `rate.limited` ack (`retryAfterMs`); writing either is the caller's job.
//
// Design decisions:
//
//   - The token buckets are our own (a dozen lines) rather than golang.org/x/time/rate: the
//     specification requires that a rejection by a later bucket gives the tokens of the earlier
//     ones back exactly, and rate.Reservation.Cancel only restores them on a best-effort basis.
//     The own bucket also reads the injected RateClock, so every test is deterministic, and the
//     package gains no dependency.
//   - All state sits behind one mutex held for a few map operations at a time: there is no
//     goroutine, no timer and nothing to shut down. Garbage collection is amortised: a sweep
//     runs from the mutating calls at most once per minute, and at once when a table is full.
//   - A bucket that has refilled completely is indistinguishable from a new one, so it can be
//     dropped at any time without changing behaviour; a bucket idle for ten minutes is dropped
//     whatever its level ([03] 3.10). Dropping a room's buckets when it closes (ForgetRoom) follows
//     the same rule. The hourly budget is deliberately kept across ForgetRoom (see there).
//   - Keys hold IPs, room ids and peer ids. They never leave this file: neither a RateDecision
//     nor Stats exposes one, and nothing here logs.

// RateCapTest is the capability name of the connection tester and of BYOK model probing, which
// are limited by ai.rate_limits.test. The other capabilities use the config.AICap* names; an
// empty or unknown capability is treated as chat.
const RateCapTest = "test"

// RateScope names the limit that refused a request. The values are stable: the handlers may put
// them in `details.scope`.
type RateScope string

const (
	RateScopeIP          RateScope = "ip"
	RateScopeRoom        RateScope = "room"
	RateScopePeer        RateScope = "peer"
	RateScopeTranslate   RateScope = "translate"
	RateScopeTranscribe  RateScope = "transcribe"
	RateScopeSummarize   RateScope = "summarize"
	RateScopeTest        RateScope = "test"
	RateScopeConcurrency RateScope = "concurrency" // a stream semaphore (per peer or per room)
	RateScopeBudget      RateScope = "budget"      // the hourly output-token budget of the room
	RateScopeCapacity    RateScope = "capacity"    // the limiter's own key table is full
	RateScopeCapability  RateScope = "capability"  // the request names a capability the limiter does not know
)

// Sizes and times with a fixed value.
const (
	rlEps             = 1e-9             // slack on a token count, against float rounding
	rlIdleTTL         = 10 * time.Minute // [03] 3.10: buckets are collected 10 minutes after the last use
	rlSweepEvery      = time.Minute      // how often a mutating call may trigger a sweep
	rlMaxKeys         = 100_000          // default cap on each table
	rlBudgetWindowMin = 60               // the budget window, in one-minute slots
	rlCapacityRetry   = time.Second      // hint when the key table is full
	rlForcedSweepGap  = time.Second      // at most one sweep per second forced by a full table
	rlDefaultReserve  = 2000             // tokens reserved when the caller gives no max_tokens (= summarize.max_tokens default)
	rlUnknown         = "unknown"        // key part used when the caller gave no IP, room or peer
	rlStreamRetry     = time.Second      // hint when a stream semaphore is busy
)

// RateClock is the time source of the limiter. It is injectable so that tests are deterministic.
type RateClock interface{ Now() time.Time }

// RateClockFunc adapts a function to RateClock.
type RateClockFunc func() time.Time

// Now implements RateClock.
func (f RateClockFunc) Now() time.Time { return f() }

type rlSystemClock struct{}

func (rlSystemClock) Now() time.Time { return time.Now() }

// RateSettings are the limits, as the configuration states them. A bucket with a non-positive
// rate or burst is not applied (Load rejects such values: V9). RateSettingsFromConfig builds it.
type RateSettings struct {
	PerPeer config.Bucket // chat: the `ai.request` bucket, 6/min burst 3 ([02], [05] R11); ConcurrentStreams per peer
	PerRoom config.Bucket // chat per room; ConcurrentStreams per room; MaxOutputTokensPerHour (<= 0: no budget)
	PerIP   config.Bucket // every capability
	Test    config.Bucket // RateCapTest
	// TranslatePerMinute and TranscribePerMinute are the per-peer buckets of the capability
	// (ai.capabilities.*.rate_per_minute); the burst is one minute's worth.
	TranslatePerMinute  int
	TranscribePerMinute int
	// SummarizePer10Min is the per-room summary bucket (ai.capabilities.summarize.rate_per_10_minutes).
	SummarizePer10Min int
}

// RateSettingsFromConfig reads the limits from the AI section. A nil section gives the zero
// RateSettings, that is no limit at all.
func RateSettingsFromConfig(c *config.AIConfig) RateSettings {
	if c == nil {
		return RateSettings{}
	}
	return RateSettings{
		PerPeer:             c.RateLimits.PerPeer,
		PerRoom:             c.RateLimits.PerRoom,
		PerIP:               c.RateLimits.PerIP,
		Test:                c.RateLimits.Test,
		TranslatePerMinute:  c.Capabilities.Translate.RatePerMinute,
		TranscribePerMinute: c.Capabilities.Transcribe.RatePerMinute,
		SummarizePer10Min:   c.Capabilities.Summarize.RatePer10Minutes,
	}
}

// RateOption customises NewRateLimiter.
type RateOption func(*RateLimiter)

// WithRateClock sets the time source (default: the system clock).
func WithRateClock(c RateClock) RateOption {
	return func(r *RateLimiter) {
		if c != nil {
			r.clock = c
		}
	}
}

// WithRateMaxKeys caps the number of live buckets, of budget records, and separately of busy
// semaphore keys (default 100000). At the cap a request that would need a new key is refused with
// RateScopeCapacity after a sweep has made room.
func WithRateMaxKeys(n int) RateOption {
	return func(r *RateLimiter) {
		if n > 0 {
			r.maxKeys = n
		}
	}
}

// WithRateIdleTTL sets how long an unused bucket lives (default 10 minutes, [03] 3.10).
func WithRateIdleTTL(d time.Duration) RateOption {
	return func(r *RateLimiter) {
		if d > 0 {
			r.idleTTL = d
		}
	}
}

// limiterIPKey is the bucket key of a client address, the same reduction as auth.LimiterIPKey (ai does not
// import auth): an IPv4 address as is (unmapped first), an IPv6 address reduced to its /64 prefix. It is applied
// by the limiter itself, so that every caller (REST, WebSocket broadcast, translate, transcribe) lands in the same
// "ip:" bucket whatever form it passes; a value that is not a bare address (an already grouped "2001:db8::/64",
// "peer:<id>", "invalid", empty) is used as is, which makes the function idempotent.
func limiterIPKey(s string) string {
	a, err := netip.ParseAddr(s)
	if err != nil {
		return s
	}
	a = a.Unmap().WithZone("")
	if a.Is4() {
		return a.String()
	}
	p, err := a.Prefix(64)
	if err != nil {
		return a.String()
	}
	return p.String()
}

// RateRequest identifies one AI request to the limiter. The IP is the client address as the
// server's real-IP resolution gives it: the limiter groups an IPv6 address by /64 itself (one subscriber must
// not get a bucket per address), so a caller may pass the raw address or the grouped key. The room and peer come from
// the verified API token (REST) or from the connection (WebSocket). A field that is empty where
// its bucket applies does not skip the bucket: it falls into a shared sentinel bucket
// ("unknown"), so that a caller bug stays limited instead of unlimited.
//
// Bucket matrix (capability: buckets that must pass, in order):
//
//	chat (or empty): ip, room, peer          (the `ai.request` limits, [05] R11)
//	summarize:       ip, summarize (per room)
//	test, models:    ip, test (per peer)     (models = BYOK model probing)
//	translate:       translate (per peer)    no ip bucket
//	transcribe:      transcribe (per peer)   no ip bucket
//
// translate and transcribe skip the general ip bucket because they are continuous background
// traffic: with 3 s segments one peer sends 20 requests/min, two peers behind one NAT 40/min,
// which per_ip (30/min, burst 10) would refuse; their own per-peer bucket is the limit. Any other
// capability string is refused (RateScopeCapability).
type RateRequest struct {
	// Capability is config.AICapChat (or empty), AICapTranslate, AICapTranscribe, AICapSummarize,
	// AICapModels or RateCapTest.
	Capability string
	// NoCapabilityLimit applies only the ip bucket, whatever Capability says: for listing the
	// models of a server provider, which has no capability bucket.
	NoCapabilityLimit bool
	IP                string
	RoomID            string
	PeerID            string
}

// RateDecision is the outcome of a limiter call. The zero value is not meaningful: read Allowed.
type RateDecision struct {
	// Allowed is true when the request may proceed (Scope and Code are then empty).
	Allowed bool
	// Scope is the limit that refused the request.
	Scope RateScope
	// Code is the registry code to answer with: rate.limited for the buckets,
	// ai.quota_exceeded for the semaphores, ai.budget_exceeded for the budget.
	Code protocol.ErrorCode
	// RetryAfter is when to try again; zero when it does not apply.
	RetryAfter time.Duration
	// Limit, Remaining and Reset describe the most restrictive bucket that the request met, for
	// the RateLimit-Limit, RateLimit-Remaining and RateLimit-Reset headers (IETF draft; Reset in
	// seconds, see ResetSeconds). All three are zero when no bucket applied and on every refusal
	// by a semaphore, by the budget or by the capacity/capability guards: only a bucket refusal
	// and an allowed request carry RateLimit-* values.
	Limit     int
	Remaining int
	Reset     time.Duration
}

// RetryAfterMs is the `retryAfterMs` of the `rate.limited` ack, rounded up; 0 when it does not apply.
func (d RateDecision) RetryAfterMs() int64 {
	if d.RetryAfter <= 0 {
		return 0
	}
	return (d.RetryAfter.Nanoseconds() + int64(time.Millisecond) - 1) / int64(time.Millisecond)
}

// RetryAfterSeconds is the value of the Retry-After header: whole seconds, rounded up, at
// least 1 for a refusal and 0 for an allowed request.
func (d RateDecision) RetryAfterSeconds() int {
	if d.Allowed {
		return 0
	}
	return max(1, ceilSeconds(d.RetryAfter))
}

// ResetSeconds is the value of the RateLimit-Reset header: the seconds until the most
// restrictive bucket is full again, rounded up.
func (d RateDecision) ResetSeconds() int { return ceilSeconds(d.Reset) }

// ErrorBody is the error object for the `rate.limited` / `ai.quota_exceeded` /
// `ai.budget_exceeded` ack or the REST error body; nil for an allowed request. The message is
// a fixed English sentence that names no key.
func (d RateDecision) ErrorBody() *protocol.ErrorBody {
	if d.Allowed {
		return nil
	}
	msg := "AI request rate exceeded"
	switch d.Code {
	case protocol.CodeAIQuotaExceeded:
		msg = "too many AI streams in progress"
	case protocol.CodeAIBudgetExceeded:
		msg = "the room's hourly AI output budget is used up"
	}
	return &protocol.ErrorBody{Code: d.Code, Message: msg, RetryAfterMs: d.RetryAfterMs()}
}

// DetailsScope is the `details.scope` value of the error ("concurrency" for the semaphores,
// where [03] 3.10 prescribes it; the scope name otherwise); empty for an allowed request.
func (d RateDecision) DetailsScope() string { return string(d.Scope) }

func ceilSeconds(d time.Duration) int {
	if d <= 0 {
		return 0
	}
	return int((d + time.Second - 1) / time.Second)
}

// RateStats are the sizes of the limiter's tables, for metrics and tests; they contain no key.
type RateStats struct {
	Buckets int // live token buckets
	Budgets int // rooms with a budget record
	Streams int // semaphore keys that have a stream in progress
}

// OutputUsage is what a finished (or abandoned) request produced.
type OutputUsage struct {
	// CompletionTokens is `usage.completion_tokens` from the upstream; <= 0 means it was not reported.
	CompletionTokens int
	// OutputChars is the number of characters (runes) streamed to the client. It is used, as
	// ceil(OutputChars/4), only when CompletionTokens was not reported.
	OutputChars int
}

// EstimateOutputTokens is the stand-in for a missing `usage`: ceil(chars/4), at least 0.
func EstimateOutputTokens(chars int) int {
	if chars <= 0 {
		return 0
	}
	return (chars + 3) / 4
}

// Tokens is the amount to charge: the reported completion tokens or the estimate.
func (u OutputUsage) Tokens() int {
	if u.CompletionTokens > 0 {
		return u.CompletionTokens
	}
	return EstimateOutputTokens(u.OutputChars)
}

// rlBucket is a token bucket with exact refunds.
type rlBucket struct {
	tokens float64
	last   time.Time // time of the last refill
	used   time.Time // time of the last take, for the idle TTL
	room   string    // owner room, for ForgetRoom; empty for IP buckets
	rate   float64   // tokens per second
	burst  float64
}

// rlParams is the shape of one bucket.
type rlParams struct {
	rate  float64 // per second
	burst float64
}

func (p rlParams) valid() bool { return p.rate > 0 && p.burst > 0 }

func perMinute(b config.Bucket) rlParams {
	return rlParams{rate: b.Rate / 60, burst: float64(b.Burst)}
}

// refill brings the bucket to now and adopts p (a hot-reloaded configuration changes the shape
// of existing buckets; the level is clamped to the new burst).
func (b *rlBucket) refill(now time.Time, p rlParams) {
	b.rate, b.burst = p.rate, p.burst
	if el := now.Sub(b.last); el > 0 {
		b.tokens = math.Min(b.burst, b.tokens+el.Seconds()*b.rate)
		b.last = now
	} else {
		b.tokens = math.Min(b.burst, b.tokens)
	}
}

func (b *rlBucket) full(now time.Time) bool {
	return b.tokens+math.Max(0, now.Sub(b.last).Seconds())*b.rate >= b.burst
}

// untilTokens is the time until n tokens are available (0 if they already are).
func (b *rlBucket) untilTokens(n float64) time.Duration {
	if b.tokens >= n-rlEps {
		return 0
	}
	return secondsToDuration((n - b.tokens) / b.rate)
}

func (b *rlBucket) untilFull() time.Duration {
	if b.tokens >= b.burst {
		return 0
	}
	return secondsToDuration((b.burst - b.tokens) / b.rate)
}

func secondsToDuration(s float64) time.Duration {
	if s <= 0 {
		return 0
	}
	if s > 1e6 {
		s = 1e6
	}
	// Microsecond resolution: float division (1/(20/60)) is not exact to the nanosecond.
	return max(time.Microsecond, time.Duration(math.Round(s*1e6))*time.Microsecond)
}

// rlBudget is the sliding window of one room's output tokens: one counter per minute over the
// last rlBudgetWindowMin minutes. A charge is forgotten at the start of the minute 60 minutes
// after the one it was made in, that is between 59 and 60 minutes after it was made.
type rlBudget struct {
	slots   [rlBudgetWindowMin]int64
	mins    [rlBudgetWindowMin]int64 // the minute index each slot holds
	held    int64                    // tokens reserved by requests in flight; a record with held > 0 is never collected or evicted
	touched time.Time
}

func minuteIndex(t time.Time) int64 { return t.Unix() / 60 }

func (b *rlBudget) total(nowMin int64) (sum int64) {
	for i := range b.slots {
		if b.mins[i] > nowMin-rlBudgetWindowMin {
			sum += b.slots[i]
		}
	}
	return sum
}

func (b *rlBudget) add(nowMin, n int64) {
	i := int(((nowMin % rlBudgetWindowMin) + rlBudgetWindowMin) % rlBudgetWindowMin)
	if b.mins[i] != nowMin {
		b.mins[i], b.slots[i] = nowMin, 0
	}
	b.slots[i] += n
}

func (b *rlBudget) empty(nowMin int64) bool { return b.held == 0 && b.total(nowMin) == 0 }

// retryAfter is when enough of the window has expired for used+held to drop below limit.
func (b *rlBudget) retryAfter(now time.Time, limit int64) time.Duration {
	nowMin := minuteIndex(now)
	need := b.total(nowMin) + b.held - limit + 1
	var freed int64
	for m := nowMin - rlBudgetWindowMin + 1; m <= nowMin; m++ {
		i := int(((m % rlBudgetWindowMin) + rlBudgetWindowMin) % rlBudgetWindowMin)
		if b.mins[i] != m {
			continue
		}
		freed += b.slots[i]
		if freed >= need {
			expiry := time.Unix((m+rlBudgetWindowMin)*60, 0)
			return max(time.Second, expiry.Sub(now))
		}
	}
	// The window alone cannot free enough: the rest is held by requests in flight.
	return rlStreamRetry
}

// rlSem counts the streams of one peer or one room.
type rlSem struct{ n int }

// RateLimiter applies the limits of [03] section 3.10. It is safe for concurrent use; the zero
// value is not usable, call NewRateLimiter.
type RateLimiter struct {
	clock   RateClock
	maxKeys int
	idleTTL time.Duration

	mu         sync.Mutex
	set        RateSettings
	buckets    map[string]*rlBucket
	budgets    map[string]*rlBudget
	peerStream map[string]*rlSem
	roomStream map[string]*rlSem
	lastSweep  time.Time
	lastForced time.Time // last sweep forced by a full table
}

// NewRateLimiter returns a limiter with the given settings. Reconfigure applies a reloaded
// configuration.
func NewRateLimiter(s RateSettings, opts ...RateOption) *RateLimiter {
	r := &RateLimiter{
		clock:      rlSystemClock{},
		maxKeys:    rlMaxKeys,
		idleTTL:    rlIdleTTL,
		set:        s,
		buckets:    map[string]*rlBucket{},
		budgets:    map[string]*rlBudget{},
		peerStream: map[string]*rlSem{},
		roomStream: map[string]*rlSem{},
	}
	for _, o := range opts {
		o(r)
	}
	r.lastSweep = r.clock.Now()
	return r
}

// Reconfigure replaces the limits (a hot-reloaded configuration). Existing buckets adopt the new
// rate and burst at their next use, keeping their level up to the new burst; semaphores already
// held are unaffected.
func (r *RateLimiter) Reconfigure(s RateSettings) {
	r.mu.Lock()
	r.set = s
	r.mu.Unlock()
}

// Stats reports the table sizes.
func (r *RateLimiter) Stats() RateStats {
	r.mu.Lock()
	defer r.mu.Unlock()
	return RateStats{Buckets: len(r.buckets), Budgets: len(r.budgets), Streams: len(r.peerStream) + len(r.roomStream)}
}

// rlStep is one bucket a request has to pass.
type rlStep struct {
	key    string
	room   string
	params rlParams
	scope  RateScope
}

func (r *RateLimiter) plan(q RateRequest) ([]rlStep, bool) {
	s := r.set
	ip, room, peer := limiterIPKey(q.IP), q.RoomID, q.PeerID
	if ip == "" {
		ip = rlUnknown
	}
	if room == "" {
		room = rlUnknown
	}
	if peer == "" {
		peer = rlUnknown
	}
	peerKey := room + "/" + peer
	var steps []rlStep
	add := func(prefix, id, owner string, p rlParams, scope RateScope) {
		steps = append(steps, rlStep{key: prefix + id, room: owner, params: p, scope: scope})
	}
	ipStep := func() { add("ip:", ip, "", perMinute(s.PerIP), RateScopeIP) }
	if q.NoCapabilityLimit {
		ipStep()
		return steps, true
	}
	switch q.Capability {
	case config.AICapTranslate:
		add("translate:", peerKey, q.RoomID, perMinute(config.Bucket{Rate: float64(s.TranslatePerMinute), Burst: s.TranslatePerMinute}), RateScopeTranslate)
	case config.AICapTranscribe:
		add("transcribe:", peerKey, q.RoomID, perMinute(config.Bucket{Rate: float64(s.TranscribePerMinute), Burst: s.TranscribePerMinute}), RateScopeTranscribe)
	case config.AICapSummarize:
		ipStep()
		n := float64(s.SummarizePer10Min)
		add("summarize:", room, q.RoomID, rlParams{rate: n / 600, burst: n}, RateScopeSummarize)
	case RateCapTest, config.AICapModels:
		ipStep()
		add("test:", peerKey, q.RoomID, perMinute(s.Test), RateScopeTest)
	case "", config.AICapChat:
		ipStep()
		add("room:", room, q.RoomID, perMinute(s.PerRoom), RateScopeRoom)
		add("peer:", peerKey, q.RoomID, perMinute(s.PerPeer), RateScopePeer)
	default:
		return nil, false
	}
	return steps, true
}

// Allow takes one token from every bucket that applies to q, in the order IP, room, peer (or
// the capability's own bucket). It either takes from all or from none: when a bucket refuses,
// what the earlier buckets gave is returned to them exactly. The bucket that refuses is named in
// the decision; an allowed decision describes the most restrictive bucket for the headers.
func (r *RateLimiter) Allow(q RateRequest) RateDecision {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.clock.Now()
	r.maybeSweep(now)

	var got []*rlBucket
	best := RateDecision{Allowed: true}
	haveBest := false
	steps, known := r.plan(q)
	if !known {
		return RateDecision{Scope: RateScopeCapability, Code: protocol.CodeRateLimited, RetryAfter: rlCapacityRetry}
	}
	for _, st := range steps {
		if !st.params.valid() {
			continue
		}
		b := r.bucketFor(now, st)
		if b == nil {
			r.refund(got)
			return RateDecision{Scope: RateScopeCapacity, Code: protocol.CodeRateLimited, RetryAfter: rlCapacityRetry}
		}
		b.refill(now, st.params)
		if b.tokens < 1-rlEps {
			r.refund(got)
			return RateDecision{
				Scope: st.scope, Code: protocol.CodeRateLimited, RetryAfter: b.untilTokens(1),
				Limit: int(b.burst), Remaining: 0, Reset: b.untilFull(),
			}
		}
		b.tokens = math.Max(0, b.tokens-1)
		b.used = now
		got = append(got, b)
		rem := int(math.Floor(b.tokens))
		if !haveBest || rem < best.Remaining || (rem == best.Remaining && b.untilFull() > best.Reset) {
			best.Limit, best.Remaining, best.Reset = int(b.burst), rem, b.untilFull()
			haveBest = true
		}
	}
	return best
}

// refund returns one token to each bucket; the levels were refilled to the same instant a moment
// ago, so the refund is exact up to the burst.
func (r *RateLimiter) refund(bs []*rlBucket) {
	for _, b := range bs {
		b.tokens = math.Min(b.burst, b.tokens+1)
	}
}

// bucketFor returns the bucket of st, creating it full; nil when the table is full even after a sweep.
func (r *RateLimiter) bucketFor(now time.Time, st rlStep) *rlBucket {
	if b, ok := r.buckets[st.key]; ok {
		return b
	}
	if len(r.buckets) >= r.maxKeys {
		r.forcedSweep(now)
		if len(r.buckets) >= r.maxKeys {
			return nil
		}
	}
	b := &rlBucket{tokens: st.params.burst, last: now, used: now, room: st.room, rate: st.params.rate, burst: st.params.burst}
	r.buckets[st.key] = b
	return b
}

// forcedSweep is the sweep a full bucket table asks for, at most once per rlForcedSweepGap so
// that a flood of new keys cannot make every request pay for a full scan.
func (r *RateLimiter) forcedSweep(now time.Time) {
	if now.Sub(r.lastForced) >= rlForcedSweepGap {
		r.lastForced = now
		r.sweep(now)
	}
}

// budgetFor returns the budget record of a room, creating it. At the cap it evicts the record
// touched longest ago that has no reservation in flight; nil when every record is in flight.
func (r *RateLimiter) budgetFor(now time.Time, room string) *rlBudget {
	b := r.budgets[room]
	if b == nil {
		if len(r.budgets) >= r.maxKeys {
			var oldest string
			var oldestAt time.Time
			for k, c := range r.budgets {
				if c.held == 0 && (oldest == "" || c.touched.Before(oldestAt)) {
					oldest, oldestAt = k, c.touched
				}
			}
			if oldest == "" {
				return nil
			}
			delete(r.budgets, oldest)
		}
		b = &rlBudget{}
		r.budgets[room] = b
	}
	b.touched = now
	return b
}

// maybeSweep runs the garbage collection at most once per rlSweepEvery.
func (r *RateLimiter) maybeSweep(now time.Time) {
	if now.Sub(r.lastSweep) >= rlSweepEvery {
		r.sweep(now)
	}
}

// sweep drops the buckets that are idle for the TTL or full again, and the empty budget records.
func (r *RateLimiter) sweep(now time.Time) {
	r.lastSweep = now
	for k, b := range r.buckets {
		if now.Sub(b.used) >= r.idleTTL || b.full(now) {
			delete(r.buckets, k)
		}
	}
	nowMin := minuteIndex(now)
	for k, b := range r.budgets {
		if b.empty(nowMin) {
			delete(r.budgets, k)
		}
	}
}

// ForgetRoom drops the buckets that belong to a room that has closed ([03] 3.10). It does not
// drop the output-token budget: closing and reopening a room must not reset it, and the record
// disappears by itself once its window is empty. Streams in progress keep their semaphores until
// they release them.
func (r *RateLimiter) ForgetRoom(roomID string) {
	if roomID == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for k, b := range r.buckets {
		if b.room == roomID {
			delete(r.buckets, k)
		}
	}
}

// AcquireStream takes one slot of the per-peer and of the per-room stream semaphore
// (ai.rate_limits.per_peer.concurrent_streams and per_room.concurrent_streams; 0 is no limit).
// It never blocks: it either takes both slots or refuses at once with ai.quota_exceeded and
// RateScopeConcurrency. The returned function releases the slots; it is idempotent and is never
// nil, so `defer release()` is always correct, on success, error and cancellation alike. An
// empty room or peer id skips the corresponding semaphore.
func (r *RateLimiter) AcquireStream(roomID, peerID string) (release func(), d RateDecision) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.maybeSweep(r.clock.Now())

	peerKey := ""
	if roomID != "" && peerID != "" {
		peerKey = roomID + "/" + peerID
	}
	refuse := RateDecision{Scope: RateScopeConcurrency, Code: protocol.CodeAIQuotaExceeded, RetryAfter: rlStreamRetry}
	peerCap, roomCap := r.set.PerPeer.ConcurrentStreams, r.set.PerRoom.ConcurrentStreams
	useRoom := roomID != "" && roomCap > 0
	usePeer := peerKey != "" && peerCap > 0
	if usePeer && r.semCount(r.peerStream, peerKey) >= peerCap {
		return func() {}, refuse
	}
	if useRoom && r.semCount(r.roomStream, roomID) >= roomCap {
		return func() {}, refuse
	}
	if (usePeer && r.peerStream[peerKey] == nil && len(r.peerStream) >= r.maxKeys) ||
		(useRoom && r.roomStream[roomID] == nil && len(r.roomStream) >= r.maxKeys) {
		return func() {}, RateDecision{Scope: RateScopeCapacity, Code: protocol.CodeRateLimited, RetryAfter: rlCapacityRetry}
	}
	if usePeer {
		r.semInc(r.peerStream, peerKey)
	}
	if useRoom {
		r.semInc(r.roomStream, roomID)
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			r.mu.Lock()
			defer r.mu.Unlock()
			if usePeer {
				r.semDec(r.peerStream, peerKey)
			}
			if useRoom {
				r.semDec(r.roomStream, roomID)
			}
		})
	}, RateDecision{Allowed: true}
}

func (r *RateLimiter) semCount(m map[string]*rlSem, k string) int {
	if s := m[k]; s != nil {
		return s.n
	}
	return 0
}

func (r *RateLimiter) semInc(m map[string]*rlSem, k string) {
	s := m[k]
	if s == nil {
		s = &rlSem{}
		m[k] = s
	}
	s.n++
}

func (r *RateLimiter) semDec(m map[string]*rlSem, k string) {
	s := m[k]
	if s == nil {
		return
	}
	if s.n--; s.n <= 0 {
		delete(m, k)
	}
}

// OutputHold is a reservation against the room's hourly output-token budget, taken before the
// upstream call and settled when it ends. The zero value is not usable.
type OutputHold struct {
	r        *RateLimiter
	room     string
	reserved int64
	done     atomic.Bool
}

// ReserveOutput admits a request that may produce up to maxTokens output tokens: it is refused
// with ai.budget_exceeded when what the window has already charged plus what requests in flight
// may still produce has reached ai.rate_limits.per_room.max_output_tokens_per_hour. Counting the
// in-flight maxima bounds the overshoot: concurrent requests cannot all slip in on the same
// remaining tokens, and the budget is exceeded, if at all, by at most the last admitted request's
// maxTokens. A non-positive budget is no budget; the hold is still valid and Settle a no-op.
// The caller must end it with Settle (or Cancel), whatever the outcome.
func (r *RateLimiter) ReserveOutput(roomID string, maxTokens int) (*OutputHold, RateDecision) {
	if maxTokens <= 0 {
		maxTokens = rlDefaultReserve
	}
	h := &OutputHold{r: r, room: roomID, reserved: int64(maxTokens)}
	r.mu.Lock()
	defer r.mu.Unlock()
	limit := int64(r.set.PerRoom.MaxOutputTokensPerHour)
	if roomID == "" || limit <= 0 {
		h.done.Store(true)
		return h, RateDecision{Allowed: true}
	}
	now := r.clock.Now()
	r.maybeSweep(now)
	b := r.budgetFor(now, roomID)
	if b == nil {
		h.done.Store(true)
		return h, RateDecision{Scope: RateScopeCapacity, Code: protocol.CodeRateLimited, RetryAfter: rlCapacityRetry}
	}
	if b.total(minuteIndex(now))+b.held >= limit {
		h.done.Store(true)
		return h, RateDecision{Scope: RateScopeBudget, Code: protocol.CodeAIBudgetExceeded, RetryAfter: b.retryAfter(now, limit)}
	}
	b.held += h.reserved
	return h, RateDecision{Allowed: true}
}

// Settle ends the reservation and charges what the request actually produced
// (usage.completion_tokens, or ceil(chars/4) when the upstream reported none); it returns the
// tokens charged. Only the first call has an effect, so it is safe to call from a deferred
// cleanup after an explicit settle.
func (h *OutputHold) Settle(u OutputUsage) int {
	if h == nil || h.done.Swap(true) {
		return 0
	}
	n := u.Tokens()
	h.r.mu.Lock()
	defer h.r.mu.Unlock()
	if h.room == "" || h.r.set.PerRoom.MaxOutputTokensPerHour <= 0 {
		return 0
	}
	now := h.r.clock.Now()
	if b := h.r.budgetFor(now, h.room); b != nil { // recreated if it is missing (limit changed, eviction)
		b.held = max(0, b.held-h.reserved)
		b.add(minuteIndex(now), int64(n))
	}
	return n
}

// Cancel ends the reservation without charging anything (the request produced no output).
func (h *OutputHold) Cancel() { h.Settle(OutputUsage{}) }

// Charge adds output tokens to a room's window directly, for a response that was not
// reserved. A non-positive budget or room is ignored. It returns the tokens charged.
func (r *RateLimiter) Charge(roomID string, u OutputUsage) int {
	n := u.Tokens()
	r.mu.Lock()
	defer r.mu.Unlock()
	if roomID == "" || r.set.PerRoom.MaxOutputTokensPerHour <= 0 || n <= 0 {
		return 0
	}
	now := r.clock.Now()
	b := r.budgetFor(now, roomID)
	if b == nil {
		return 0
	}
	b.add(minuteIndex(now), int64(n))
	return n
}

// BudgetUsed is the output tokens charged to the room within the window (for tests and metrics).
func (r *RateLimiter) BudgetUsed(roomID string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	if b := r.budgets[roomID]; b != nil {
		return int(b.total(minuteIndex(r.clock.Now())))
	}
	return 0
}
