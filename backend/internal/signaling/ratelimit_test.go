package signaling

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

func TestWSRateLimitBucket(t *testing.T) {
	t0 := time.Unix(1_800_000_000, 0)
	at := func(ms int) time.Time { return t0.Add(time.Duration(ms) * time.Millisecond) }
	type step struct {
		ms    int
		n     float64
		ok    bool
		retry time.Duration
	}
	for _, tc := range []struct {
		name         string
		rate         float64
		burst        int
		steps        []step
		wantAfterAll float64 // tokens left, -1 = not checked
	}{
		{
			name: "burst then refusal then refill (the 10/s burst 3 of polls)", rate: 10, burst: 3,
			steps: []step{
				{0, 1, true, 0}, {0, 1, true, 0}, {0, 1, true, 0},
				{0, 1, false, 100 * time.Millisecond},
				{50, 1, false, 50 * time.Millisecond},
				{100, 1, true, 0},
				{100, 1, false, 100 * time.Millisecond},
			},
			wantAfterAll: -1,
		},
		{
			name: "refill is capped at the burst", rate: 10, burst: 3,
			steps: []step{{0, 1, true, 0}, {60_000, 3, true, 0}, {60_000, 1, false, 100 * time.Millisecond}},
		},
		{
			name: "slow rate: 1 per 5 s with burst 3", rate: 0.2, burst: 3,
			steps: []step{{0, 3, true, 0}, {0, 1, false, 5 * time.Second}, {2500, 1, false, 2500 * time.Millisecond}, {5000, 1, true, 0}},
		},
		{
			name: "once per connection never refills", rate: 0, burst: 1,
			steps: []step{{0, 1, true, 0}, {1, 1, false, 0}, {3_600_000, 1, false, 0}},
		},
		{
			name: "a request larger than the bucket is charged the whole bucket", rate: 1000, burst: 2000,
			steps: []step{{0, 5000, true, 0}, {0, 1, false, time.Millisecond}, {1000, 5000, false, time.Second}, {2000, 5000, true, 0}},
		},
		{
			name: "time going backwards changes nothing", rate: 1, burst: 2,
			steps: []step{{1000, 2, true, 0}, {0, 1, false, time.Second}},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := newBucket(tc.rate, tc.burst, t0)
			for i, s := range tc.steps {
				ok, retry := b.take(at(s.ms), s.n)
				if ok != s.ok || retry != s.retry {
					t.Fatalf("step %d (t=%dms n=%v): ok=%v retry=%v, want ok=%v retry=%v", i, s.ms, s.n, ok, retry, s.ok, s.retry)
				}
			}
		})
	}
}

func TestWSRateLimitRetryAfterMs(t *testing.T) {
	for _, tc := range []struct {
		d    time.Duration
		want int64
	}{{0, 0}, {-time.Second, 0}, {time.Nanosecond, 1}, {100 * time.Millisecond, 100}, {100*time.Millisecond + time.Nanosecond, 101}, {time.Minute, 60000}} {
		if got := retryAfterMs(tc.d); got != tc.want {
			t.Errorf("retryAfterMs(%v) = %d, want %d", tc.d, got, tc.want)
		}
	}
}

func TestWSRateLimitConfigDefaults(t *testing.T) {
	d := limitConfigOf(config.WSRateLimits{})
	if d.globalRate != 200 || d.globalBurst != 400 || d.bytesPerSecond != 512<<10 || d.burstBytes != 8<<20 || d.violationsMax != 100 || d.violationWindow != time.Minute {
		t.Fatalf("defaults %+v", d)
	}
	c := limitConfigOf(config.WSRateLimits{BytesPerSecond: 7, BurstBytes: 9, ViolationsMax: 3, ViolationWindow: config.Duration(time.Second)})
	if c.bytesPerSecond != 7 || c.burstBytes != 9 || c.violationsMax != 3 || c.violationWindow != time.Second || c.globalRate != 200 {
		t.Fatalf("configured %+v", c)
	}
}

// TestWSRateLimitGlobalAndByteBuckets: 200 msg/s burst 400, 512 KiB/s burst 8 MiB.
func TestWSRateLimitGlobalAndByteBuckets(t *testing.T) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	p := newConnPipe(clk, limitConfigOf(config.WSRateLimits{}))
	for i := range 400 {
		if ok, _ := p.admit(10); !ok {
			t.Fatalf("message %d of the burst refused", i)
		}
	}
	if ok, retry := p.admit(10); ok || retry != 5*time.Millisecond {
		t.Fatalf("message 401: ok=%v retry=%v, want a refusal that retries in 5ms", ok, retry)
	}
	clk.Advance(5 * time.Millisecond)
	if ok, _ := p.admit(10); !ok {
		t.Fatal("no token after 5 ms (200 msg/s)")
	}

	p = newConnPipe(clk, limitConfigOf(config.WSRateLimits{}))
	for i := range 8 { // eight 1 MiB frames are the burst
		if ok, _ := p.admit(1 << 20); !ok {
			t.Fatalf("1 MiB frame %d of the burst refused", i)
		}
	}
	if ok, retry := p.admit(1 << 20); ok || retry != 2*time.Second {
		t.Fatalf("frame 9: ok=%v retry=%v, want a refusal that retries in 2 s (512 KiB/s)", ok, retry)
	}
	clk.Advance(2 * time.Second)
	if ok, _ := p.admit(1 << 20); !ok {
		t.Fatal("no budget after 2 s")
	}
}

func TestWSRateLimitTargetBucketsAreBounded(t *testing.T) {
	clk := room.NewFakeClock(time.Unix(1_800_000_000, 0))
	p := newConnPipe(clk, limitConfigOf(config.WSRateLimits{}))
	spec, _ := protocol.Lookup(protocol.C2S, "webrtc.restart")
	for i := range 500 {
		p.allow(spec, fmt.Sprintf("peer-%d", i))
	}
	if len(p.targets) > maxTargetBuckets {
		t.Fatalf("%d per-target buckets, the bound is %d", len(p.targets), maxTargetBuckets)
	}
	// Past the bound a new target shares the bucket of the type, which is already spent by the
	// calls above: a flood of fresh targets cannot get more than the type's own burst.
	clk.Advance(time.Hour) // idle buckets are reclaimed
	if ok, _ := p.allow(spec, "fresh"); !ok {
		t.Fatal("a fresh target is refused although everything refilled")
	}
}

// TestWSRateLimitPerTypeBucket: the registry's bucket of the type is enforced per
// connection; the refusal carries retryAfterMs; the refill is on the injected clock.
func TestWSRateLimitPerTypeBucket(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	for range 3 {
		cl.recvAckOK(cl.vote())
	}
	id := cl.vote()
	body := cl.wantFailure(id, protocol.CodeRateLimited)
	if body.RetryAfterMs != 100 {
		t.Fatalf("retryAfterMs %d, want 100 (10 per second)", body.RetryAfterMs)
	}
	x.clk.Advance(99 * time.Millisecond)
	cl.wantFailure(cl.vote(), protocol.CodeRateLimited)
	x.clk.Advance(time.Millisecond)
	cl.recvAckOK(cl.vote())
	if x.disp.count() != 4 {
		t.Fatalf("dispatched %d, want 4", x.disp.count())
	}

	// Another connection has its own buckets.
	other := x.join()
	other.recvAckOK(other.vote())
}

// TestWSRateLimitSharedBuckets: poll.* types share one bucket and breakout.* another, which
// is MiroTalk's 100 ms throttle for polls and breakout actions; the two do not drain each other.
func TestWSRateLimitSharedBuckets(t *testing.T) {
	pollRef := func() any { return map[string]any{"pollId": logging.NewID()} }
	for _, tc := range []struct {
		name  string
		first []protocol.MessageType
		extra protocol.MessageType
		pay   func() any
		other protocol.MessageType // a type of the other bucket that must still be admitted
	}{
		{"poll", []protocol.MessageType{"poll.vote", "poll.close", "poll.delete"}, "poll.vote", pollRef, "breakout.state"},
		{"breakout", []protocol.MessageType{"breakout.state", "breakout.help", "breakout.return"}, "breakout.close", func() any { return map[string]any{} }, "poll.close"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			x := newT09(t)
			cl := x.join()
			payload := func(typ protocol.MessageType) any {
				if typ == "poll.vote" {
					return t09Vote()
				}
				if strings.HasPrefix(string(typ), "poll.") {
					return pollRef()
				}
				return map[string]any{}
			}
			for _, typ := range tc.first {
				cl.recvAckOK(cl.send(typ, t09Room, "", payload(typ)))
			}
			body := cl.wantFailure(cl.send(tc.extra, t09Room, "", tc.pay()), protocol.CodeRateLimited)
			if body.RetryAfterMs != 100 {
				t.Fatalf("retryAfterMs %d, want 100", body.RetryAfterMs)
			}
			cl.recvAckOK(cl.send(tc.other, t09Room, "", payload(tc.other)))
			x.clk.Advance(100 * time.Millisecond)
			cl.recvAckOK(cl.send(tc.extra, t09Room, "", payload(tc.extra)))
		})
	}
}

// TestWSRateLimitBeforePayloadDecode: the bucket is charged before the payload is decoded: a
// message that is invalid AND over the limit is refused by the limit, and the limit also
// keeps a flood of invalid payloads from costing a decode each.
func TestWSRateLimitBeforePayloadDecode(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	bad := map[string]any{"pollId": "not-a-uuid", "option": 0}
	for range 3 {
		cl.wantFailure(cl.send("poll.vote", t09Room, "", bad), protocol.CodeProtocolInvalidPayload)
	}
	cl.wantFailure(cl.send("poll.vote", t09Room, "", bad), protocol.CodeRateLimited)
}

// TestWSRateLimitDroppable: over the limit a droppable type is dropped without an answer, and
// it is not a violation.
func TestWSRateLimitDroppable(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	ptr := map[string]any{"x": 1, "y": 2, "active": true}
	for range 60 { // wb.pointer: 40 per second, burst 40
		cl.send("wb.pointer", t09Room, "", ptr)
	}
	cl.requireQuiet()
	if n := x.disp.count("wb.pointer"); n != 40 {
		t.Fatalf("%d pointers reached the hub, want the burst of 40", n)
	}
	// A dropped message gives up its claim: only the 40 that ran are in the cache, so that a
	// stream of dropped ids can not pile up as requests "in flight" that nothing would ever settle.
	if n := cl.sess().Dedupe().Len(); n != 40 {
		t.Fatalf("the dedupe cache holds %d ids, want the 40 that ran", n)
	}
	x.clk.Advance(250 * time.Millisecond) // 10 tokens
	for range 15 {
		cl.send("wb.pointer", t09Room, "", ptr)
	}
	cl.requireQuiet()
	if n := x.disp.count("wb.pointer"); n != 50 {
		t.Fatalf("%d pointers reached the hub, want 50", n)
	}
}

// TestWSRateLimitWebRTCRestartPerTarget: webrtc.restart is limited per target (02 section
// 5.1 "per target"): one peer in trouble cannot use up the restarts of the others.
func TestWSRateLimitWebRTCRestartPerTarget(t *testing.T) {
	x := newT09(t)
	cl := x.join()
	a, b := logging.NewID(), logging.NewID()
	restart := map[string]any{"gen": 1, "reason": "resync"}
	for range 3 {
		cl.send("webrtc.restart", t09Room, a, restart)
	}
	cl.requireQuiet()
	id := cl.send("webrtc.restart", t09Room, a, restart)
	se := t09SessionError(t, cl.recv())
	if se.Code != protocol.CodeRateLimited || se.RefID != id || se.RetryAfterMs != 5000 {
		t.Fatalf("session.error %+v, want rate.limited retrying in 5 s", se.ErrorBody)
	}
	for range 3 {
		cl.send("webrtc.restart", t09Room, b, restart)
	}
	cl.requireQuiet()
	if n := x.disp.count("webrtc.restart"); n != 6 {
		t.Fatalf("%d restarts reached the hub, want 3 per target", n)
	}
}

// TestWSRateLimitGlobalBucketThroughTheHandler: the message bucket is charged on every frame
// before it is decoded; the refusal of an event is a coalesced session.error with the
// references of the frame.
func TestWSRateLimitGlobalBucketThroughTheHandler(t *testing.T) {
	x := newT09(t)
	x.h.tuneLimits = func(c *limitConfig) { c.globalBurst, c.globalRate = 6, 1 }
	cl := x.join() // one token went to the sentinel of dial
	ice := map[string]any{"gen": 1, "candidate": ""}
	peer := logging.NewID()
	for range 5 {
		cl.send("webrtc.ice", t09Room, peer, ice)
	}
	id := cl.send("webrtc.ice", t09Room, peer, ice)
	env := cl.recv()
	se := t09SessionError(t, env)
	if se.Code != protocol.CodeRateLimited || se.RefID != id || se.RefType != "webrtc.ice" || se.RetryAfterMs != 1000 {
		t.Fatalf("session.error %+v", se)
	}
	if n := x.disp.count(); n != 5 {
		t.Fatalf("%d events reached the hub, want 5", n)
	}
	x.clk.Advance(time.Second)
	cl.send("webrtc.ice", t09Room, peer, ice)
	x.disp.wait(t, 6)
}

// TestWSRateLimitDuplicatesCostAMessageToken: a duplicate is answered from the cache without
// a token of its type, but it is still a message of the connection: a flood of duplicates meets
// the message bucket.
func TestWSRateLimitDuplicatesCostAMessageToken(t *testing.T) {
	x := newT09(t)
	x.h.tuneLimits = func(c *limitConfig) { c.globalBurst, c.globalRate = 4, 0.001 }
	cl := x.join() // one token to the sentinel
	id, frame := cl.frame("poll.vote", t09Room, "", t09Vote())
	cl.write(frame)
	cl.recvAckOK(id)
	cl.write(frame)
	cl.recvAckOK(id)
	cl.write(frame)
	cl.recvAckOK(id)
	cl.write(frame) // the fifth message of the connection
	cl.wantFailure(id, protocol.CodeRateLimited)
	if x.disp.count() != 1 {
		t.Fatalf("executed %d times", x.disp.count())
	}
}

// TestWSRateLimitByteBucket: the byte bucket counts the raw bytes of every inbound frame.
func TestWSRateLimitByteBucket(t *testing.T) {
	x := newT09(t, func(o *Options) { o.WSLimits = config.WSRateLimits{BytesPerSecond: 1000, BurstBytes: 3000} })
	cl := x.join()
	pad := strings.Repeat("a", 900)
	padded := func() (string, []byte) {
		return cl.frame("poll.vote", t09Room, "", map[string]any{"pollId": logging.NewID(), "option": 0, "pad": pad})
	}
	_, probe := padded()
	for range 2 {
		id, b := padded()
		cl.write(b)
		cl.recvAckOK(id)
	}
	id, b := padded()
	cl.write(b)
	body := cl.wantFailure(id, protocol.CodeRateLimited)
	if body.RetryAfterMs <= 0 || body.RetryAfterMs > int64(len(probe)) {
		t.Fatalf("retryAfterMs %d, want within (0, %d]", body.RetryAfterMs, len(probe))
	}
	x.clk.Advance(time.Duration(len(probe)) * time.Millisecond) // 1000 B/s
	cl.write(b)
	cl.recvAckOK(id)
}

// TestWSRateLimitByteBucketRefusals: a frame refused by the byte bucket, whatever its size, has
// its envelope (not its payload) read, so that a droppable type is dropped without an answer or a
// violation and a request gets its terminal ack with retryAfterMs.
func TestWSRateLimitByteBucketRefusals(t *testing.T) {
	t.Run("small droppable frame is dropped silently", func(t *testing.T) {
		// The bucket holds the sentinel of dial, three pointers, the next sentinel and a little more.
		sizer := &t09Client{t: t}
		_, one := sizer.frame("wb.pointer", t09Room, "", map[string]any{"x": 1, "y": 2, "active": true})
		_, probe := sizer.frame("zz.sync1", "", "", nil)
		burst := 2*len(probe) + 3*len(one) + 20
		x := newT09(t, func(o *Options) { o.WSLimits = config.WSRateLimits{BytesPerSecond: 1000, BurstBytes: burst} })
		cl := x.join()
		for range 6 {
			_, b := cl.frame("wb.pointer", t09Room, "", map[string]any{"x": 1, "y": 2, "active": true}) // a fresh id each: a repeated one would be deduped
			cl.write(b)
		}
		cl.requireQuiet() // the three that did not fit were dropped without an answer
		if n := x.disp.count("wb.pointer"); n != 3 {
			t.Fatalf("%d pointers reached the hub, want the 3 that the bucket held", n)
		}
	})

	// A frame larger than the bucket is charged all of it (the bucket is 2000 bytes, the frames
	// 5000): it passes only when the bucket is full, and the sentinel of dial has emptied it a little.
	large := func(t *testing.T) (*t09, *t09Client, string) {
		x := newT09(t, func(o *Options) { o.WSLimits = config.WSRateLimits{BytesPerSecond: 1000, BurstBytes: 2000} })
		return x, x.join(), strings.Repeat("a", 5000)
	}

	t.Run("a large request refused is answered with its ack", func(t *testing.T) {
		x, cl, pad := large(t)
		id, b := cl.frame("poll.vote", t09Room, "", map[string]any{"pollId": logging.NewID(), "option": 0, "pad": pad})
		cl.write(b)
		body := cl.wantFailure(id, protocol.CodeRateLimited)
		if body.RetryAfterMs <= 0 {
			t.Fatalf("retryAfterMs %d: the client needs the wait", body.RetryAfterMs)
		}
		x.clk.Advance(time.Second) // the bucket is full again
		cl.write(b)
		cl.recvAckOK(id)
		if x.disp.count() != 1 {
			t.Fatalf("dispatched %d, want 1: the refused attempt was not remembered", x.disp.count())
		}
	})

	t.Run("a large event refused is a session.error with its references", func(t *testing.T) {
		_, cl, pad := large(t)
		id := cl.send("peer.status", t09Room, "", map[string]any{"media": map[string]any{"audio": true}, "pad": pad})
		se := t09SessionError(t, cl.recv())
		if se.Code != protocol.CodeRateLimited || se.RefID != id || se.RefType != "peer.status" || se.RetryAfterMs <= 0 {
			t.Fatalf("session.error %+v", se)
		}
	})

	t.Run("a large droppable frame within its limit is dropped silently, a few violations only", func(t *testing.T) {
		x, cl, pad := large(t)
		for range 150 { // more than the 100 violations that would close the connection
			cl.send("wb.pointer", t09Room, "", map[string]any{"x": 1, "y": 2, "active": true, "pad": pad})
		}
		cl.requireQuiet() // refused frames take nothing from the bucket: the sentinel is admitted
		if n := x.disp.count("wb.pointer"); n != 0 {
			t.Fatalf("%d refused pointers reached the hub", n)
		}
	})

	t.Run("a large frame that is not an envelope has no references", func(t *testing.T) {
		_, cl, pad := large(t)
		cl.write([]byte(`{"nonsense":"` + pad + `"}`))
		se := t09SessionError(t, cl.recv())
		if se.Code != protocol.CodeRateLimited || se.RefID != "" || se.RefType != "" {
			t.Fatalf("session.error %+v", se)
		}
	})

	t.Run("large refused requests are violations", func(t *testing.T) {
		_, cl, pad := large(t)
		for range 101 {
			cl.send("poll.vote", t09Room, "", map[string]any{"pollId": logging.NewID(), "option": 0, "pad": pad})
		}
		if _, code := cl.readUntilClose(); code != int(protocol.CloseAbuse) {
			t.Fatalf("close %d, want 4009", code)
		}
	})
}

// TestWSRateLimit is the whole of 02 section 5.1 and 2.8 stages 8 and 9 on one connection:
// per-type and per-class buckets with a retry hint for a request and for an event, and the
// escalation of a client that keeps going to the 4009 close.
func TestWSRateLimit(t *testing.T) {
	x := newT09(t)
	cl := x.join()

	// Requests: the poll bucket (shared by the poll types) admits a burst of three.
	for range 3 {
		cl.recvAckOK(cl.vote())
	}
	if body := cl.wantFailure(cl.vote(), protocol.CodeRateLimited); body.RetryAfterMs != 100 {
		t.Fatalf("retryAfterMs %d, want 100", body.RetryAfterMs)
	}
	// Events: another class has its own bucket and its refusal is a session.error.
	peer := logging.NewID()
	restart := map[string]any{"gen": 1, "reason": "resync"}
	for range 3 {
		cl.send("webrtc.restart", t09Room, peer, restart)
	}
	id := cl.send("webrtc.restart", t09Room, peer, restart)
	if se := t09SessionError(t, cl.recv()); se.Code != protocol.CodeRateLimited || se.RefID != id {
		t.Fatalf("session.error %+v", se)
	}
	// Droppable traffic over its limit vanishes.
	for range 60 {
		cl.send("wb.pointer", t09Room, "", map[string]any{"x": 1, "y": 2, "active": true})
	}
	cl.sync()

	// Escalation: a client that ignores the refusals is cut off. The refusals so far were
	// violations 1 and 2; 99 more make 101.
	for range 99 {
		cl.vote()
	}
	frames, code := cl.readUntilClose()
	if code != int(protocol.CloseAbuse) {
		t.Fatalf("close %d, want 4009 (frames %d)", code, len(frames))
	}
}
