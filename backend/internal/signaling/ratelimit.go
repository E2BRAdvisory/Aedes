package signaling

import (
	"context"
	"math"
	"sync"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Per-connection limits of 02 sections 1.5, 2.8 (stages 8 and 9) and 5.1.
//
// A connPipe is the state the reader goroutine keeps for one connection after the
// handshake: the message and byte buckets, the buckets of the types, the count of
// consecutive undecodable frames, the violation window that ends in the 4009 close and
// the coalescer of session.error pushes. The handler creates it and hands it to the
// router through the context (see pipeFrom): the Router interface stays what the
// handler tests already implement. Time comes from the injected Clock only, so every
// limit is testable without sleeping.

// Defaults of the limits that the specification fixes and the configuration does not carry.
const (
	// GlobalRate and GlobalBurst are the per-connection message bucket (200 msg/s, burst 400).
	GlobalRate  = 200
	GlobalBurst = 400
	// DefaultBytesPerSecond and DefaultBurstBytes are the per-connection byte bucket (512 KiB/s, burst 8 MiB).
	DefaultBytesPerSecond = 512 << 10
	DefaultBurstBytes     = 8 << 20
	// DefaultViolationsMax and DefaultViolationWindow: more than 100 violations in 60 s close with 4009.
	DefaultViolationsMax   = 100
	DefaultViolationWindow = 60 * time.Second
	// SessionErrorCoalesce is the minimum gap between two session.error pushes with the same (code, type).
	SessionErrorCoalesce = time.Second

	// violationSlices is the number of slices the violation window is cut into; the counters are
	// one more, the current slice and violationSlices before it (see violation).
	violationSlices = 60
	violationSlots  = violationSlices + 1
	// DroppableRefusalsPerViolation: of the droppable frames that a bucket refuses, one in this many
	// counts as a violation (see Handler.refuse).
	DroppableRefusalsPerViolation = 8
	// maxTargetBuckets bounds the per-target buckets of webrtc.restart of one connection.
	maxTargetBuckets = 64
	// maxCoalesceKeys bounds the (code, type) table of the session.error coalescer.
	maxCoalesceKeys = 256
)

// limitConfig is the resolved limits of one connection.
type limitConfig struct {
	globalRate      float64
	globalBurst     int
	bytesPerSecond  float64
	burstBytes      int
	violationsMax   int
	violationWindow time.Duration
}

// limitConfigOf fills the zero fields of the configuration with the defaults of 02.
func limitConfigOf(w config.WSRateLimits) limitConfig {
	c := limitConfig{
		globalRate: GlobalRate, globalBurst: GlobalBurst,
		bytesPerSecond: float64(w.BytesPerSecond), burstBytes: w.BurstBytes,
		violationsMax: w.ViolationsMax, violationWindow: w.ViolationWindow.Std(),
	}
	if c.bytesPerSecond <= 0 {
		c.bytesPerSecond = DefaultBytesPerSecond
	}
	if c.burstBytes <= 0 {
		c.burstBytes = DefaultBurstBytes
	}
	if c.violationsMax <= 0 {
		c.violationsMax = DefaultViolationsMax
	}
	if c.violationWindow <= 0 {
		c.violationWindow = DefaultViolationWindow
	}
	return c
}

// bucket is a token bucket driven by explicit instants (no timer, no goroutine). A bucket
// with rate 0 never refills: with burst 1 it admits one event per connection.
type bucket struct {
	tokens float64
	burst  float64
	rate   float64 // tokens per second
	last   time.Time
}

func newBucket(rate float64, burst int, now time.Time) *bucket {
	b := float64(max(burst, 1))
	return &bucket{tokens: b, burst: b, rate: rate, last: now}
}

// take removes n tokens when they are there. When they are not it removes nothing and
// returns the wait until n tokens exist (0 when the bucket never refills or n exceeds
// its capacity: there is no point in retrying).
func (b *bucket) take(now time.Time, n float64) (ok bool, retry time.Duration) {
	if now.After(b.last) {
		if b.rate > 0 {
			b.tokens = math.Min(b.burst, b.tokens+now.Sub(b.last).Seconds()*b.rate)
		}
		b.last = now
	}
	if n > b.burst {
		n = b.burst // a frame larger than the bucket is charged the whole bucket, never refused for good
	}
	if b.tokens >= n {
		b.tokens -= n
		return true, 0
	}
	if b.rate <= 0 {
		return false, 0
	}
	return false, time.Duration(math.Ceil((n - b.tokens) / b.rate * float64(time.Second)))
}

// full reports whether the bucket has refilled completely (an idle bucket).
func (b *bucket) full(now time.Time) bool {
	if b.rate <= 0 {
		return b.tokens >= b.burst
	}
	return b.tokens+now.Sub(b.last).Seconds()*b.rate >= b.burst
}

// retryAfterMs is the wait of a refusal in milliseconds, at least 1 (0 when retrying is pointless).
func retryAfterMs(d time.Duration) int64 {
	if d <= 0 {
		return 0
	}
	return int64((d + time.Millisecond - 1) / time.Millisecond)
}

type coalesceKey struct {
	code protocol.ErrorCode
	typ  protocol.MessageType
}

// connPipe is the per-connection pipeline state (see the file comment).
type connPipe struct {
	clock room.Clock
	cfg   limitConfig
	// fatal sends session.error{fatal} and schedules the close; set by the handler.
	fatal func(c room.PeerConn, code protocol.ErrorCode, msg string, cc protocol.CloseCode)

	mu        sync.Mutex
	global    *bucket
	bytes     *bucket
	types     map[string]*bucket
	targets   map[string]*bucket
	slotEpoch [violationSlots]int64 // the slice of the window that each counter belongs to
	slotCount [violationSlots]int
	bad       int // consecutive frames that were not an envelope
	// refusedDroppable counts the droppable frames that a bucket refused (see droppableRefused).
	refusedDroppable uint64
	lastErr          map[coalesceKey]time.Time
}

func newConnPipe(clock room.Clock, cfg limitConfig) *connPipe {
	now := clock.Now()
	return &connPipe{
		clock: clock, cfg: cfg,
		global:  newBucket(cfg.globalRate, cfg.globalBurst, now),
		bytes:   newBucket(cfg.bytesPerSecond, cfg.burstBytes, now),
		types:   make(map[string]*bucket),
		targets: make(map[string]*bucket),
		lastErr: make(map[coalesceKey]time.Time),
	}
}

type pipeKey struct{}

// withPipe attaches the connection state to ctx for Router.Route.
func withPipe(ctx context.Context, p *connPipe) context.Context {
	return context.WithValue(ctx, pipeKey{}, p)
}

// pipeFrom returns the connection state the handler attached. A Route call that has none
// (a router driven directly, as the tests of other packages do) gets a fresh one with the
// default limits, so that nothing in the pipeline depends on the handler.
func pipeFrom(ctx context.Context, clock room.Clock) *connPipe {
	if p, ok := ctx.Value(pipeKey{}).(*connPipe); ok && p != nil {
		return p
	}
	return newConnPipe(clock, limitConfigOf(config.WSRateLimits{}))
}

// admit charges one frame of n raw bytes to the message bucket and the byte bucket, before
// the frame is decoded (02 section 1.5: the byte budget counts raw inbound bytes). retry is
// the wait of the bucket that refused.
func (p *connPipe) admit(n int) (ok bool, retry time.Duration) {
	now := p.clock.Now()
	p.mu.Lock()
	defer p.mu.Unlock()
	if ok, retry = p.global.take(now, 1); !ok {
		return false, retry
	}
	return p.bytes.take(now, float64(n))
}

// allow charges one message of the type to its bucket (stage 8). Types that share a
// bucket in the registry share it here; webrtc.restart also has a bucket per target.
func (p *connPipe) allow(spec protocol.Spec, target string) (ok bool, retry time.Duration) {
	now := p.clock.Now()
	key := "t:" + string(spec.Type)
	if spec.Bucket != "" {
		key = "b:" + spec.Bucket
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if spec.Type == "webrtc.restart" && target != "" {
		if b := p.targetBucketLocked(spec, target, now); b != nil {
			return b.take(now, 1)
		}
	}
	b := p.types[key]
	if b == nil {
		b = newBucket(spec.Rate, spec.Burst, now)
		p.types[key] = b
	}
	return b.take(now, 1)
}

// targetBucketLocked returns the bucket of (type, target). The table is bounded: past
// maxTargetBuckets the idle buckets are dropped, and when none is idle the caller falls
// back to the bucket of the type (nil), which only makes the limit stricter.
func (p *connPipe) targetBucketLocked(spec protocol.Spec, target string, now time.Time) *bucket {
	key := string(spec.Type) + "/" + target
	if b := p.targets[key]; b != nil {
		return b
	}
	if len(p.targets) >= maxTargetBuckets {
		for k, b := range p.targets {
			if b.full(now) {
				delete(p.targets, k)
			}
		}
		if len(p.targets) >= maxTargetBuckets {
			return nil
		}
	}
	b := newBucket(spec.Rate, spec.Burst, now)
	p.targets[key] = b
	return b
}

// violation records a stage 1/2/3/7/8 violation and reports whether the connection
// has now had more than violationsMax of them within the window (stage 9).
//
// The window is kept as violationSlots counters, one per slice of window/violationSlices, so
// that the memory is constant whatever violations_max is (a ring of timestamps would grow with
// it). A violation is counted in the slice it falls in; the sum covers the current slice and the
// violationSlices before it, that is between 60 and 61 slices of time: a violation that is
// younger than the window always counts, and one that is up to a slice older may still count (never
// the other way round). A counter whose slice is older than that is reset when its slot is
// reused, so a long quiet period leaves nothing behind.
func (p *connPipe) violation() (abuse bool) {
	now := p.clock.Now()
	slice := max(p.cfg.violationWindow/violationSlices, 1)
	epoch := now.UnixNano() / int64(slice)
	p.mu.Lock()
	defer p.mu.Unlock()
	i := int(((epoch % violationSlots) + violationSlots) % violationSlots)
	if p.slotEpoch[i] != epoch {
		p.slotEpoch[i], p.slotCount[i] = epoch, 0
	}
	p.slotCount[i]++
	total := 0
	for j := range violationSlots {
		if age := epoch - p.slotEpoch[j]; p.slotCount[j] > 0 && age >= 0 && age <= violationSlices {
			total += p.slotCount[j]
		}
	}
	return total > p.cfg.violationsMax
}

// droppableRefused counts a droppable frame that a bucket refused and reports whether this
// one is to count as a violation (every DroppableRefusalsPerViolation-th).
func (p *connPipe) droppableRefused() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.refusedDroppable++
	return p.refusedDroppable%DroppableRefusalsPerViolation == 0
}

// undecodable counts a frame that was not an envelope (bad JSON, bad envelope) and returns
// the number of consecutive ones; decoded resets it.
func (p *connPipe) undecodable() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.bad++
	return p.bad
}

func (p *connPipe) decoded() {
	p.mu.Lock()
	p.bad = 0
	p.mu.Unlock()
}

// emitError reports whether a non-fatal session.error with this (code, type) may be sent
// now: at most one per second (02 section 2.8), the others are dropped.
func (p *connPipe) emitError(code protocol.ErrorCode, typ protocol.MessageType) bool {
	now := p.clock.Now()
	k := coalesceKey{code, typ}
	p.mu.Lock()
	defer p.mu.Unlock()
	if last, ok := p.lastErr[k]; ok && now.Sub(last) < SessionErrorCoalesce {
		return false
	}
	if len(p.lastErr) >= maxCoalesceKeys {
		for key, at := range p.lastErr {
			if now.Sub(at) >= SessionErrorCoalesce {
				delete(p.lastErr, key)
			}
		}
		if len(p.lastErr) >= maxCoalesceKeys {
			return false // a client cycling through hundreds of error kinds in one second is not owed all of them
		}
	}
	p.lastErr[k] = now
	return true
}

// abuse closes the connection with 4009 (stage 9).
func (p *connPipe) abuse(c room.PeerConn) {
	if p.fatal != nil {
		p.fatal(c, protocol.CodeRateLimited, "too many protocol violations", protocol.CloseAbuse)
		return
	}
	c.Close(protocol.CloseAbuse, "abuse")
}
