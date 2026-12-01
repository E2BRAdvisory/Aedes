package ai

import (
	"fmt"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// t06aiClock is a manually advanced RateClock.
type t06aiClock struct {
	mu sync.Mutex
	t  time.Time
}

// t06aiStart is aligned to a minute boundary plus 20 s, so that the budget expiry arithmetic is exact.
var t06aiStart = time.Date(2026, 1, 1, 12, 0, 20, 0, time.UTC)

func t06aiNewClock() *t06aiClock { return &t06aiClock{t: t06aiStart} }

func (c *t06aiClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *t06aiClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

// t06aiSettings starts from the shipped defaults and lets the test change them. The per-IP
// bucket is made so large that it only matters in the tests that are about it.
func t06aiSettings(mut func(*RateSettings)) RateSettings {
	s := RateSettingsFromConfig(&config.Default().AI)
	s.PerIP = config.Bucket{Rate: 6000, Burst: 1000}
	if mut != nil {
		mut(&s)
	}
	return s
}

func t06aiLimiter(t *testing.T, s RateSettings, opts ...RateOption) (*RateLimiter, *t06aiClock) {
	t.Helper()
	clk := t06aiNewClock()
	return NewRateLimiter(s, append([]RateOption{WithRateClock(clk)}, opts...)...), clk
}

func t06aiChat(ip, room, peer string) RateRequest {
	return RateRequest{Capability: config.AICapChat, IP: ip, RoomID: room, PeerID: peer}
}

func TestAIRateLimitSettingsFollowConfig(t *testing.T) {
	d := config.Default().AI
	s := RateSettingsFromConfig(&d)
	cases := []struct {
		name      string
		got, want any
		src       string
	}{
		{"per_peer", s.PerPeer, config.Bucket{Rate: 6, Burst: 3, ConcurrentStreams: 2}, "[03] 2.2 = [02] ai.request 6/min burst 3 (R11)"},
		{"per_room", s.PerRoom, config.Bucket{Rate: 60, Burst: 10, ConcurrentStreams: 4, MaxOutputTokensPerHour: 200000}, "[03] 2.2"},
		{"per_ip", s.PerIP, config.Bucket{Rate: 30, Burst: 10}, "[03] 2.2"},
		{"test", s.Test, config.Bucket{Rate: 5, Burst: 2}, "[03] 2.2"},
		{"translate", s.TranslatePerMinute, 20, "[03] 2.2"},
		{"transcribe", s.TranscribePerMinute, 40, "[03] 2.2"},
		{"summarize", s.SummarizePer10Min, 3, "[03] 2.2"},
	}
	for _, tc := range cases {
		if tc.got != tc.want {
			t.Errorf("%s = %#v, want %#v (%s)", tc.name, tc.got, tc.want, tc.src)
		}
	}
	if got := RateSettingsFromConfig(nil); got != (RateSettings{}) {
		t.Errorf("nil config gave %#v, want the zero settings", got)
	}
}

func TestAIRateLimitChatBurstAndRefill(t *testing.T) {
	l, clk := t06aiLimiter(t, t06aiSettings(nil))
	q := t06aiChat("203.0.113.7", "room-a", "peer-1")
	for i := range 3 { // 6/min burst 3 (R11)
		if d := l.Allow(q); !d.Allowed {
			t.Fatalf("request %d refused: %+v", i+1, d)
		}
	}
	d := l.Allow(q)
	if d.Allowed || d.Scope != RateScopePeer || d.Code != protocol.CodeRateLimited {
		t.Fatalf("4th request: %+v, want a refusal by the peer bucket with rate.limited", d)
	}
	if d.RetryAfter != 10*time.Second || d.RetryAfterMs() != 10000 || d.RetryAfterSeconds() != 10 {
		t.Errorf("retry after = %v / %d ms / %d s, want 10 s (6/min)", d.RetryAfter, d.RetryAfterMs(), d.RetryAfterSeconds())
	}
	clk.Advance(9 * time.Second)
	if l.Allow(q).Allowed {
		t.Error("allowed 1 s before the token is back")
	}
	clk.Advance(time.Second)
	if !l.Allow(q).Allowed {
		t.Error("refused after the 10 s refill")
	}
	if l.Allow(q).Allowed {
		t.Error("a single token came back, yet two requests passed")
	}
	// Another peer in the same room has its own bucket.
	if !l.Allow(t06aiChat("203.0.113.7", "room-a", "peer-2")).Allowed {
		t.Error("peer-2 shares the bucket of peer-1")
	}
}

func TestAIRateLimitOrderIPRoomPeer(t *testing.T) {
	// Every bucket allows one request; the scope of the refusal names the first one in order.
	one := config.Bucket{Rate: 0.6, Burst: 1}
	huge := config.Bucket{Rate: 6000, Burst: 1000}
	cases := []struct {
		name       string
		ip, rm, pr config.Bucket
		want       RateScope
	}{
		{"all exhausted: IP is first", one, one, one, RateScopeIP},
		{"IP free: room is next", huge, one, one, RateScopeRoom},
		{"IP and room free: peer", huge, huge, one, RateScopePeer},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerIP, s.PerRoom, s.PerPeer = tc.ip, tc.rm, tc.pr }))
			q := t06aiChat("198.51.100.1", "r", "p")
			if !l.Allow(q).Allowed {
				t.Fatal("first request refused")
			}
			if d := l.Allow(q); d.Allowed || d.Scope != tc.want || d.Code != protocol.CodeRateLimited {
				t.Errorf("second request: %+v, want a refusal by %q", d, tc.want)
			}
		})
	}
}

func TestAIRateLimitRefundsEarlierBucketsWhenALaterOneRefuses(t *testing.T) {
	// IP and room hold 3 tokens, each peer 1. If a refusal by the peer bucket kept what the IP and
	// room buckets had given, peer A's repeated attempts would drain them and B and C would fail.
	l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) {
		s.PerIP = config.Bucket{Rate: 0.6, Burst: 3}
		s.PerRoom = config.Bucket{Rate: 0.6, Burst: 3}
		s.PerPeer = config.Bucket{Rate: 0.6, Burst: 1}
	}))
	const ip, room = "192.0.2.9", "r"
	d := l.Allow(t06aiChat(ip, room, "A"))
	if !d.Allowed {
		t.Fatalf("A first request: %+v, want allowed", d)
	}
	for i := range 10 {
		if d := l.Allow(t06aiChat(ip, room, "A")); d.Allowed || d.Scope != RateScopePeer {
			t.Fatalf("A attempt %d: %+v, want a refusal by the peer bucket", i+2, d)
		}
	}
	if d := l.Allow(t06aiChat(ip, room, "B")); !d.Allowed {
		t.Fatalf("B: %+v, want allowed (the refused attempts were refunded)", d)
	}
	if d := l.Allow(t06aiChat(ip, room, "C")); !d.Allowed {
		t.Fatalf("C: %+v, want allowed", d)
	}
	if d := l.Allow(t06aiChat(ip, room, "D")); d.Allowed || d.Scope != RateScopeIP {
		t.Fatalf("D: %+v, want a refusal by the IP bucket (3 spent, none leaked)", d)
	}
}

func TestAIRateLimitRefundsWhenTheCapabilityBucketRefuses(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) {
		s.PerIP = config.Bucket{Rate: 0.6, Burst: 3}
		s.SummarizePer10Min = 1
	}))
	sum := func(room string) RateDecision {
		return l.Allow(RateRequest{Capability: config.AICapSummarize, IP: "192.0.2.9", RoomID: room})
	}
	if !sum("r1").Allowed {
		t.Fatal("first summarize refused")
	}
	for range 5 {
		if d := sum("r1"); d.Allowed || d.Scope != RateScopeSummarize {
			t.Fatalf("repeat: %+v, want a refusal by the summarize bucket", d)
		}
	}
	if !sum("r2").Allowed || !sum("r3").Allowed {
		t.Error("the IP bucket lost tokens to refused summarize requests")
	}
	if d := sum("r4"); d.Allowed || d.Scope != RateScopeIP {
		t.Errorf("r4: %+v, want the IP bucket to be the one that is empty", d)
	}
}

func TestAIRateLimitCapabilityBuckets(t *testing.T) {
	cases := []struct {
		name      string
		capab     string
		burst     int           // requests that pass for one peer (or one room for summarize)
		scope     RateScope     // the refusing bucket
		retry     time.Duration // retry after the burst is used
		otherPeer bool          // a second peer in the room has its own bucket
	}{
		{"translate 20/min", config.AICapTranslate, 20, RateScopeTranslate, 3 * time.Second, true},
		{"transcribe 40/min", config.AICapTranscribe, 40, RateScopeTranscribe, 1500 * time.Millisecond, true},
		{"summarize 3 per room per 10 min", config.AICapSummarize, 3, RateScopeSummarize, 200 * time.Second, false},
		{"test 5/min burst 2", RateCapTest, 2, RateScopeTest, 12 * time.Second, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			l, clk := t06aiLimiter(t, t06aiSettings(nil))
			req := func(peer string) RateRequest {
				return RateRequest{Capability: tc.capab, IP: "192.0.2.1", RoomID: "r", PeerID: peer}
			}
			for i := range tc.burst {
				if d := l.Allow(req("p1")); !d.Allowed {
					t.Fatalf("request %d of %d refused: %+v", i+1, tc.burst, d)
				}
			}
			d := l.Allow(req("p1"))
			if d.Allowed || d.Scope != tc.scope || d.Code != protocol.CodeRateLimited || d.RetryAfter != tc.retry {
				t.Fatalf("after the burst: %+v, want %q refusing with retry %v", d, tc.scope, tc.retry)
			}
			if got := l.Allow(req("p2")).Allowed; got != tc.otherPeer {
				t.Errorf("a second peer allowed = %v, want %v", got, tc.otherPeer)
			}
			clk.Advance(tc.retry)
			if !l.Allow(req("p1")).Allowed {
				t.Error("refused after the retry delay")
			}
		})
	}
}

func TestAIRateLimitCapabilitiesDoNotSpendTheChatBuckets(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(nil))
	for range 20 {
		if !l.Allow(RateRequest{Capability: config.AICapTranslate, IP: "192.0.2.1", RoomID: "r", PeerID: "p"}).Allowed {
			t.Fatal("translate refused within its 20/min")
		}
	}
	for i := range 3 {
		if !l.Allow(t06aiChat("192.0.2.1", "r", "p")).Allowed {
			t.Fatalf("chat %d refused after translate traffic: the buckets are shared", i+1)
		}
	}
	for range 2 {
		if !l.Allow(RateRequest{Capability: RateCapTest, IP: "192.0.2.1", RoomID: "r", PeerID: "p"}).Allowed {
			t.Fatal("test probe refused after chat traffic")
		}
	}
}

func TestAIRateLimitHeadersDescribeTheMostRestrictiveBucket(t *testing.T) {
	l, clk := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) {
		s.PerIP = config.Bucket{Rate: 60, Burst: 10}
		s.PerRoom = config.Bucket{Rate: 60, Burst: 10}
		s.PerPeer = config.Bucket{Rate: 6, Burst: 3}
	}))
	q := t06aiChat("192.0.2.1", "r", "p")
	d := l.Allow(q)
	if !d.Allowed || d.Limit != 3 || d.Remaining != 2 || d.ResetSeconds() != 10 || d.RetryAfterSeconds() != 0 {
		t.Fatalf("1st: %+v (reset %d s), want the peer bucket: limit 3, 2 left, full again in 10 s", d, d.ResetSeconds())
	}
	if d.ErrorBody() != nil || d.DetailsScope() != "" {
		t.Errorf("an allowed decision has an error body %+v / scope %q", d.ErrorBody(), d.DetailsScope())
	}
	l.Allow(q)
	l.Allow(q)
	d = l.Allow(q)
	if d.Allowed || d.Limit != 3 || d.Remaining != 0 || d.RetryAfterSeconds() != 10 || d.ResetSeconds() != 30 {
		t.Fatalf("refusal: %+v (retry %d s, reset %d s), want limit 3, 0 left, retry 10 s, full in 30 s", d, d.RetryAfterSeconds(), d.ResetSeconds())
	}
	body := d.ErrorBody()
	if body == nil || body.Code != protocol.CodeRateLimited || body.RetryAfterMs != 10000 || body.Message == "" || d.DetailsScope() != "peer" {
		t.Errorf("error body %+v / scope %q, want rate.limited with retryAfterMs 10000", body, d.DetailsScope())
	}
	// Retry-After rounds up and is never 0 for a refusal.
	clk.Advance(9500 * time.Millisecond)
	if d = l.Allow(q); d.Allowed || d.RetryAfterMs() != 500 || d.RetryAfterSeconds() != 1 {
		t.Errorf("after 9.5 s: %+v (%d ms, %d s), want a refusal that says 500 ms and 1 s", d, d.RetryAfterMs(), d.RetryAfterSeconds())
	}
}

func TestAIRateLimitEmptyKeysShareASentinelBucket(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerIP = config.Bucket{Rate: 0.6, Burst: 1} }))
	// No IP: the sentinel ip:unknown bucket applies, it is not skipped.
	if !l.Allow(t06aiChat("", "r", "p")).Allowed {
		t.Fatal("first request refused")
	}
	if d := l.Allow(t06aiChat("", "r2", "p2")); d.Allowed || d.Scope != RateScopeIP {
		t.Errorf("a second request without IP: %+v, want the shared sentinel IP bucket to refuse", d)
	}
	// No room and no peer: shared room and peer sentinels.
	l2, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerPeer = config.Bucket{Rate: 0.6, Burst: 1} }))
	if !l2.Allow(t06aiChat("192.0.2.1", "", "")).Allowed {
		t.Fatal("first keyless request refused")
	}
	if d := l2.Allow(t06aiChat("192.0.2.2", "", "")); d.Allowed || d.Scope != RateScopePeer {
		t.Errorf("a second keyless request: %+v, want the sentinel peer bucket to refuse", d)
	}
	// Capability buckets too.
	l3, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.TranslatePerMinute = 1 }))
	tr := RateRequest{Capability: config.AICapTranslate, IP: "192.0.2.1"}
	first, second := l3.Allow(tr).Allowed, l3.Allow(tr).Allowed
	if !first || second {
		t.Error("translate without room and peer is not limited")
	}
	// A non-positive bucket is not applied.
	l4, _ := t06aiLimiter(t, RateSettings{})
	for range 100 {
		if !l4.Allow(t06aiChat("192.0.2.1", "r", "p")).Allowed {
			t.Fatal("the zero settings refuse a request")
		}
	}
}

func TestAIRateLimitCapabilityMatrix(t *testing.T) {
	// Two peers behind one NAT transcribe at 20 requests/min each (3 s segments) for 5 minutes:
	// 40/min from one IP against per_ip 30/min burst 10 must not be refused.
	l, clk := t06aiLimiter(t, RateSettingsFromConfig(&config.Default().AI))
	for i := range 100 {
		for _, p := range []string{"p1", "p2"} {
			for _, c := range []string{config.AICapTranscribe, config.AICapTranslate} {
				if c == config.AICapTranslate && i%7 != 0 {
					continue
				}
				if d := l.Allow(RateRequest{Capability: c, IP: "203.0.113.5", RoomID: "r", PeerID: p}); !d.Allowed {
					t.Fatalf("step %d %s %s refused: %+v", i, p, c, d)
				}
			}
		}
		clk.Advance(3 * time.Second)
	}
	// Unknown capabilities are refused, fail-closed.
	if d := l.Allow(RateRequest{Capability: "image", IP: "203.0.113.5", RoomID: "r", PeerID: "p"}); d.Allowed || d.Scope != RateScopeCapability || d.Code != protocol.CodeRateLimited {
		t.Errorf("unknown capability: %+v, want a refusal by scope capability", d)
	}
	// models uses the test bucket (2 burst), the server-provider listing only the IP bucket.
	m := RateRequest{Capability: config.AICapModels, IP: "203.0.113.6", RoomID: "r", PeerID: "q"}
	a1, a2 := l.Allow(m).Allowed, l.Allow(m).Allowed
	if !a1 || !a2 {
		t.Fatal("models probes refused within the test burst")
	}
	if d := l.Allow(m); d.Allowed || d.Scope != RateScopeTest {
		t.Errorf("3rd models probe: %+v, want the test bucket to refuse", d)
	}
	srv := RateRequest{Capability: config.AICapModels, NoCapabilityLimit: true, IP: "203.0.113.7", RoomID: "r", PeerID: "q"}
	for range 10 {
		if !l.Allow(srv).Allowed {
			t.Fatal("server model listing refused below the ip burst")
		}
	}
	if d := l.Allow(srv); d.Allowed || d.Scope != RateScopeIP {
		t.Errorf("11th listing: %+v, want the ip bucket to refuse", d)
	}
}

func TestAIRateLimitReconfigure(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(nil))
	q := t06aiChat("192.0.2.1", "r", "p")
	l.Allow(q)
	l.Reconfigure(t06aiSettings(func(s *RateSettings) { s.PerPeer = config.Bucket{Rate: 6, Burst: 1} }))
	// The level (2 tokens) is clamped to the new burst (1): one more passes, then the bucket is empty.
	if !l.Allow(q).Allowed {
		t.Fatal("refused right after the reload")
	}
	if d := l.Allow(q); d.Allowed || d.Limit != 1 {
		t.Errorf("after the reload: %+v, want the new burst 1 to apply", d)
	}
}

func TestAIRateLimitGarbageCollection(t *testing.T) {
	t.Run("a refilled bucket is dropped, an empty one is not", func(t *testing.T) {
		// The peer bucket needs 100 s per token, the room bucket (60/min) refills in 10 s.
		l, clk := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerPeer = config.Bucket{Rate: 0.6, Burst: 1} }))
		l.Allow(t06aiChat("", "r", "p"))
		if st := l.Stats(); st.Buckets != 3 {
			t.Fatalf("buckets = %d, want ip:unknown, room and peer", st.Buckets)
		}
		clk.Advance(time.Minute)
		l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.50"}) // a mutating call past the sweep interval sweeps first
		if st := l.Stats(); st.Buckets != 2 {                           // the room bucket is gone, the peer's is not; plus the new IP one
			t.Errorf("buckets after 1 min = %d, want 2 (peer, ip)", st.Buckets)
		}
		clk.Advance(time.Minute) // the peer bucket is full again after 100 s
		l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.51"})
		if st := l.Stats(); st.Buckets != 1 {
			t.Errorf("buckets after 2 min = %d, want only the newest IP bucket", st.Buckets)
		}
	})
	t.Run("a bucket idle for 10 minutes is dropped whatever its level", func(t *testing.T) {
		// 1 token per 100 minutes: it will not have refilled after 10 minutes.
		l, clk := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerIP = config.Bucket{Rate: 0.01, Burst: 100} }))
		for range 100 {
			l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.1"})
		}
		if l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.1"}).Allowed {
			t.Fatal("bucket not empty")
		}
		clk.Advance(10*time.Minute - time.Second)
		l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.2"})
		if d := l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.1"}); d.Allowed {
			t.Fatal("the bucket was dropped before 10 minutes of idleness")
		}
		// Only a taken token counts as a use: a refused request does not keep the bucket alive.
		clk.Advance(time.Second + time.Minute) // past the sweep interval, beyond the TTL
		l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.3"})
		if st := l.Stats(); st.Buckets != 2 { // .2 (used 1:01 ago) and .3; .1 is gone
			t.Errorf("%d buckets alive, want 2 (the idle one dropped)", st.Buckets)
		}
		if !l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.1"}).Allowed {
			t.Error("a dropped bucket must start full")
		}
	})
	t.Run("ForgetRoom drops the room's buckets and no one else's", func(t *testing.T) {
		l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerPeer = config.Bucket{Rate: 0.6, Burst: 1} }))
		for _, r := range []string{"r1", "r2"} {
			l.Allow(t06aiChat("192.0.2.1", r, "p"))
			l.Allow(RateRequest{Capability: config.AICapSummarize, IP: "192.0.2.1", RoomID: r})
			l.Allow(RateRequest{Capability: config.AICapTranslate, IP: "192.0.2.1", RoomID: r, PeerID: "p"})
		}
		before := l.Stats().Buckets // 1 IP + 2 x (room, peer, summarize, translate)
		if before != 9 {
			t.Fatalf("buckets = %d, want 9", before)
		}
		l.ForgetRoom("r1")
		if got := l.Stats().Buckets; got != 5 {
			t.Errorf("buckets after ForgetRoom = %d, want 5 (IP + the 4 of r2)", got)
		}
		if !l.Allow(t06aiChat("192.0.2.1", "r1", "p")).Allowed {
			t.Error("the closed room's peer bucket survived ForgetRoom")
		}
		if l.Allow(t06aiChat("192.0.2.1", "r2", "p")).Allowed {
			t.Error("ForgetRoom emptied another room's bucket")
		}
		l.ForgetRoom("") // no-op
	})
	t.Run("the key table is capped", func(t *testing.T) {
		l, clk := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerIP = config.Bucket{Rate: 0.01, Burst: 5} }), WithRateMaxKeys(3))
		for i := range 3 {
			if !l.Allow(RateRequest{NoCapabilityLimit: true, IP: fmt.Sprintf("192.0.2.%d", i)}).Allowed {
				t.Fatalf("IP %d refused below the cap", i)
			}
		}
		d := l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.99"})
		if d.Allowed || d.Scope != RateScopeCapacity || d.Code != protocol.CodeRateLimited || d.RetryAfter <= 0 {
			t.Fatalf("at the cap: %+v, want a capacity refusal with a retry hint", d)
		}
		if got := l.Stats().Buckets; got != 3 {
			t.Errorf("buckets = %d, want the cap 3 to hold", got)
		}
		// Known keys keep working at the cap.
		if !l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.0"}).Allowed {
			t.Error("a known key was refused at the cap")
		}
		clk.Advance(rlIdleTTL)
		if !l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.99"}).Allowed {
			t.Error("still full after the idle TTL")
		}
		// A full table is swept at most once per second, however many requests arrive.
		l2, clk2 := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerIP = config.Bucket{Rate: 0.01, Burst: 5} }), WithRateMaxKeys(1))
		l2.Allow(RateRequest{NoCapabilityLimit: true, IP: "a"})
		for i := range 5 {
			l2.Allow(RateRequest{NoCapabilityLimit: true, IP: fmt.Sprintf("n%d", i)})
		}
		clk2.Advance(rlIdleTTL)
		if !l2.Allow(RateRequest{NoCapabilityLimit: true, IP: "b"}).Allowed {
			t.Error("the first forced sweep after a quiet period did not run")
		}
		l2.Allow(RateRequest{NoCapabilityLimit: true, IP: "c"}) // table full: one forced sweep
		sweptAt := l2.lastForced
		l2.Allow(RateRequest{NoCapabilityLimit: true, IP: "d"})
		if !l2.lastForced.Equal(sweptAt) {
			t.Error("a second sweep was forced within the same second")
		}
	})
	t.Run("a refusal for capacity gives back the earlier tokens", func(t *testing.T) {
		l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerIP = config.Bucket{Rate: 0.01, Burst: 5} }), WithRateMaxKeys(3))
		l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.1"}) // 1 key; IP bucket at 4
		d := l.Allow(t06aiChat("192.0.2.1", "r", "p"))
		if !d.Allowed { // room bucket created: 2 keys
			t.Fatalf("setup: %+v", d)
		}
		d = l.Allow(t06aiChat("192.0.2.1", "r", "q")) // peer q needs a third key
		if d.Allowed || d.Scope != RateScopeCapacity {
			t.Fatalf("%+v, want a capacity refusal", d)
		}
		if d := l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.1"}); !d.Allowed || d.Remaining != 2 {
			t.Errorf("IP bucket: %+v, want 2 left after 3 takes (the refused request was refunded)", d)
		}
	})
}

func TestAIRateLimitIsSafeUnderConcurrency(t *testing.T) {
	// The clock does not move, so exactly the burst can pass whatever the interleaving.
	l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) {
		s.PerIP = config.Bucket{Rate: 6000, Burst: 1000}
		s.PerRoom = config.Bucket{Rate: 6000, Burst: 1000}
		s.PerPeer = config.Bucket{Rate: 6, Burst: 3}
	}))
	var allowed atomic.Int64
	var wg sync.WaitGroup
	for g := range 64 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 20 {
				if l.Allow(t06aiChat("192.0.2.1", "r", "shared")).Allowed {
					allowed.Add(1)
				}
				l.Allow(t06aiChat("192.0.2.1", "r", fmt.Sprintf("own-%d", g)))
				l.Stats()
			}
		}()
	}
	wg.Wait()
	if allowed.Load() != 3 {
		t.Errorf("%d requests passed the shared peer bucket, want exactly the burst (3)", allowed.Load())
	}
}

func TestAIRateLimitStartsNoGoroutine(t *testing.T) {
	before := runtime.NumGoroutine()
	l, clk := t06aiLimiter(t, t06aiSettings(nil))
	for i := range 50 {
		l.Allow(t06aiChat("192.0.2.1", "r", fmt.Sprintf("p%d", i)))
		release, _ := l.AcquireStream("r", "p")
		release()
		h, _ := l.ReserveOutput("r", 10)
		h.Settle(OutputUsage{OutputChars: 8})
		clk.Advance(time.Minute)
	}
	l.ForgetRoom("r")
	if after := runtime.NumGoroutine(); after > before {
		t.Errorf("goroutines: %d before, %d after; the limiter must not start any", before, after)
	}
}

// ---------------------------------------------------------------------------------------------
// Semaphores

func TestSemaphoreAcquireIsImmediateAndRefusesWhenBusy(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(nil)) // 2 per peer, 4 per room
	var rel []func()
	for i := range 2 {
		r, d := l.AcquireStream("r", "p1")
		if !d.Allowed {
			t.Fatalf("stream %d refused: %+v", i+1, d)
		}
		rel = append(rel, r)
	}
	r, d := l.AcquireStream("r", "p1")
	if d.Allowed || d.Code != protocol.CodeAIQuotaExceeded || d.Scope != RateScopeConcurrency || d.DetailsScope() != "concurrency" {
		t.Fatalf("3rd stream of a peer: %+v, want ai.quota_exceeded with scope concurrency", d)
	}
	if body := d.ErrorBody(); body == nil || body.Code != protocol.CodeAIQuotaExceeded || body.RetryAfterMs <= 0 {
		t.Errorf("error body %+v", body)
	}
	if r == nil {
		t.Fatal("a refused acquire returns a nil release")
	}
	r() // must be harmless
	rel[0]()
	r2, d := l.AcquireStream("r", "p1")
	if !d.Allowed {
		t.Fatalf("refused after a release: %+v", d)
	}
	r2()
	rel[1]()
	if st := l.Stats(); st.Streams != 0 {
		t.Errorf("%d semaphore keys left after every release", st.Streams)
	}
}

func TestSemaphoreRoomCapAcrossPeersAndNoLeakOnRefusal(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(nil)) // 2 per peer, 4 per room
	var rel []func()
	for _, p := range []string{"a", "a", "b", "b"} {
		r, d := l.AcquireStream("r", p)
		if !d.Allowed {
			t.Fatalf("peer %s refused below the room cap: %+v", p, d)
		}
		rel = append(rel, r)
	}
	if _, d := l.AcquireStream("r", "c"); d.Allowed || d.Scope != RateScopeConcurrency {
		t.Fatalf("5th stream in the room: %+v, want the room semaphore to refuse", d)
	}
	// The refused attempt must not have taken a slot for peer c: free one room slot and c gets it,
	// then a second c stream fits too once another is freed.
	rel[0]()
	r1, d := l.AcquireStream("r", "c")
	if !d.Allowed {
		t.Fatalf("c refused with a free room slot: %+v", d)
	}
	rel[1]()
	r2, d := l.AcquireStream("r", "c")
	if !d.Allowed {
		t.Fatalf("c's second stream refused: its first refused attempt leaked a peer slot: %+v", d)
	}
	for _, r := range append(rel, r1, r2) {
		r()
	}
	// Another room is independent.
	if _, d := l.AcquireStream("other", "a"); !d.Allowed {
		t.Errorf("another room refused: %+v", d)
	}
}

func TestSemaphoreReleaseIsIdempotent(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(nil)) // 2 per peer
	r1, _ := l.AcquireStream("r", "p")
	_, _ = l.AcquireStream("r", "p")
	for range 5 {
		r1() // a repeated release must not free the other stream's slot
	}
	if _, d := l.AcquireStream("r", "p"); !d.Allowed {
		t.Fatalf("no slot after one release: %+v", d)
	}
	if _, d := l.AcquireStream("r", "p"); d.Allowed {
		t.Fatal("a repeated release freed more than one slot")
	}
}

func TestSemaphoreReleaseOnErrorAndCancellation(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(nil))
	run := func(fail func()) {
		release, d := l.AcquireStream("r", "p")
		if !d.Allowed {
			t.Fatalf("refused: %+v", d)
		}
		defer release()
		defer func() { _ = recover() }()
		fail()
	}
	run(func() {})                  // success
	run(func() { panic("boom") })   // error path
	ctxDone := make(chan struct{})  // cancellation: the stream goroutine exits when told to
	released := make(chan struct{}) //
	release, d := l.AcquireStream("r", "p")
	if !d.Allowed {
		t.Fatalf("refused: %+v", d)
	}
	go func() {
		defer close(released)
		defer release()
		<-ctxDone
	}()
	close(ctxDone)
	<-released
	if st := l.Stats(); st.Streams != 0 {
		t.Errorf("%d semaphore keys left", st.Streams)
	}
}

func TestSemaphoreSurvivesForgetRoomAndNeverGoesNegative(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(nil))
	r1, _ := l.AcquireStream("r", "p")
	r2, _ := l.AcquireStream("r", "p")
	l.ForgetRoom("r") // streams in progress keep their slots
	if _, d := l.AcquireStream("r", "p"); d.Allowed {
		t.Error("ForgetRoom released slots that are still held")
	}
	r1()
	r2()
	r1()
	r2()
	for i := range 2 {
		if _, d := l.AcquireStream("r", "p"); !d.Allowed {
			t.Fatalf("stream %d refused after releases: %+v", i+1, d)
		}
	}
	if _, d := l.AcquireStream("r", "p"); d.Allowed {
		t.Error("the counter went negative: a third stream was admitted")
	}
}

func TestSemaphoreZeroMeansNoLimitAndEmptyKeysAreSkipped(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerPeer.ConcurrentStreams, s.PerRoom.ConcurrentStreams = 0, 0 }))
	for range 50 {
		if _, d := l.AcquireStream("r", "p"); !d.Allowed {
			t.Fatalf("refused with no limit: %+v", d)
		}
	}
	if st := l.Stats(); st.Streams != 0 {
		t.Errorf("an unlimited semaphore keeps state (%d keys)", st.Streams)
	}
	l2, _ := t06aiLimiter(t, t06aiSettings(nil))
	for range 10 {
		if _, d := l2.AcquireStream("", ""); !d.Allowed {
			t.Fatal("empty room and peer ids must skip the semaphores")
		}
	}
}

func TestSemaphoreIsSafeUnderConcurrency(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerPeer.ConcurrentStreams, s.PerRoom.ConcurrentStreams = 3, 5 }))
	var inFlight, peak, refused atomic.Int64
	var wg sync.WaitGroup
	for g := range 64 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			peer := fmt.Sprintf("p%d", g%8)
			for range 50 {
				release, d := l.AcquireStream("r", peer)
				if !d.Allowed {
					refused.Add(1)
					continue
				}
				n := inFlight.Add(1)
				for {
					p := peak.Load()
					if n <= p || peak.CompareAndSwap(p, n) {
						break
					}
				}
				runtime.Gosched()
				inFlight.Add(-1)
				release()
				release()
			}
		}()
	}
	wg.Wait()
	if peak.Load() > 5 {
		t.Errorf("%d streams ran at once in a room capped at 5", peak.Load())
	}
	if refused.Load() == 0 {
		t.Log("no acquire was ever refused: the test did not exercise contention")
	}
	if st := l.Stats(); st.Streams != 0 {
		t.Errorf("%d semaphore keys left after every release", st.Streams)
	}
}

func TestSemaphoreCapacity(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(nil), WithRateMaxKeys(2))
	r1, d1 := l.AcquireStream("r", "a")
	_, d2 := l.AcquireStream("r", "b")
	if !d1.Allowed || !d2.Allowed {
		t.Fatal("setup")
	}
	_, d := l.AcquireStream("r", "c")
	if d.Allowed || d.Scope != RateScopeCapacity {
		t.Errorf("%+v, want a capacity refusal at the cap", d)
	}
	r1()
	if _, d := l.AcquireStream("r", "c"); !d.Allowed {
		t.Errorf("refused after a key was freed: %+v", d)
	}
}

// ---------------------------------------------------------------------------------------------
// Budget

func TestBudgetEstimateWhenUsageIsMissing(t *testing.T) {
	cases := []struct {
		chars, completion, want int
	}{
		{0, 0, 0}, {1, 0, 1}, {3, 0, 1}, {4, 0, 1}, {5, 0, 2}, {8, 0, 2}, {9, 0, 3}, {-5, 0, 0},
		{400, 0, 100}, {401, 0, 101},
		{400, 7, 7},    // the reported usage wins
		{400, -1, 100}, // a negative figure means "not reported"
	}
	for _, tc := range cases {
		u := OutputUsage{CompletionTokens: tc.completion, OutputChars: tc.chars}
		if got := u.Tokens(); got != tc.want {
			t.Errorf("Tokens(completion=%d, chars=%d) = %d, want %d", tc.completion, tc.chars, got, tc.want)
		}
	}
	if EstimateOutputTokens(10) != 3 {
		t.Error("EstimateOutputTokens(10) != ceil(10/4)")
	}
}

func TestBudgetSettleChargesReportedUsageOrTheEstimate(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(nil))
	h, d := l.ReserveOutput("r", 1000)
	if !d.Allowed {
		t.Fatalf("refused: %+v", d)
	}
	if got := h.Settle(OutputUsage{CompletionTokens: 120, OutputChars: 9999}); got != 120 {
		t.Errorf("charged %d, want the reported 120", got)
	}
	h2, _ := l.ReserveOutput("r", 1000)
	if got := h2.Settle(OutputUsage{OutputChars: 41}); got != 11 {
		t.Errorf("charged %d, want ceil(41/4) = 11", got)
	}
	if got := l.BudgetUsed("r"); got != 131 {
		t.Errorf("room used %d, want 131", got)
	}
	// A charge without a reservation.
	if got := l.Charge("r", OutputUsage{CompletionTokens: 9}); got != 9 || l.BudgetUsed("r") != 140 {
		t.Errorf("Charge gave %d, used %d", got, l.BudgetUsed("r"))
	}
	// Only the first Settle counts.
	if got := h.Settle(OutputUsage{CompletionTokens: 500}); got != 0 || l.BudgetUsed("r") != 140 {
		t.Errorf("a second Settle charged %d (used %d)", got, l.BudgetUsed("r"))
	}
	var nilHold *OutputHold
	if nilHold.Settle(OutputUsage{CompletionTokens: 1}) != 0 {
		t.Error("a nil hold charged something")
	}
}

func TestBudgetOverBudgetRefusesUntilTheWindowFrees(t *testing.T) {
	l, clk := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerRoom.MaxOutputTokensPerHour = 1000 }))
	h, _ := l.ReserveOutput("r", 100)
	h.Settle(OutputUsage{CompletionTokens: 1000}) // charged at minute m, at 12:00:20
	_, d := l.ReserveOutput("r", 100)
	if d.Allowed || d.Code != protocol.CodeAIBudgetExceeded || d.Scope != RateScopeBudget {
		t.Fatalf("at the budget: %+v, want ai.budget_exceeded", d)
	}
	// The charge's minute expires at 13:00:00, that is 59 min 40 s after it was made.
	if want := 59*time.Minute + 40*time.Second; d.RetryAfter != want {
		t.Errorf("retry after %v, want %v", d.RetryAfter, want)
	}
	if body := d.ErrorBody(); body == nil || body.Code != protocol.CodeAIBudgetExceeded || body.RetryAfterMs != d.RetryAfter.Milliseconds() {
		t.Errorf("error body %+v", body)
	}
	if other, d := l.ReserveOutput("other", 100); !d.Allowed {
		t.Errorf("another room refused: %+v", d)
	} else {
		other.Cancel()
	}
	clk.Advance(59*time.Minute + 39*time.Second)
	if _, d := l.ReserveOutput("r", 100); d.Allowed {
		t.Error("the window freed 1 s early")
	}
	clk.Advance(time.Second)
	h2, d := l.ReserveOutput("r", 100)
	if !d.Allowed {
		t.Fatalf("still refused after the window: %+v", d)
	}
	h2.Cancel()
	if l.BudgetUsed("r") != 0 {
		t.Errorf("used = %d after the window", l.BudgetUsed("r"))
	}
}

func TestBudgetWindowSlides(t *testing.T) {
	l, clk := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerRoom.MaxOutputTokensPerHour = 1000 }))
	l.Charge("r", OutputUsage{CompletionTokens: 600}) // 12:00:20
	clk.Advance(30 * time.Minute)
	l.Charge("r", OutputUsage{CompletionTokens: 300}) // 12:30:20
	if got := l.BudgetUsed("r"); got != 900 {
		t.Fatalf("used %d, want 900", got)
	}
	clk.Advance(30 * time.Minute) // 13:00:20: the first charge is gone, the second stays
	if got := l.BudgetUsed("r"); got != 300 {
		t.Errorf("used %d, want only the later 300", got)
	}
	clk.Advance(30 * time.Minute)
	if got := l.BudgetUsed("r"); got != 0 {
		t.Errorf("used %d after the whole window", got)
	}
	// Retry-after counts what has to expire, not simply the oldest charge.
	l.Charge("r", OutputUsage{CompletionTokens: 100}) // 13:30:20
	clk.Advance(10 * time.Minute)
	l.Charge("r", OutputUsage{CompletionTokens: 900}) // 13:40:20; used 1000
	_, d := l.ReserveOutput("r", 1)
	if d.Allowed {
		t.Fatal("not refused at the budget")
	}
	// 1 token must free: the 100 made at 13:30 expires at 14:30:00, 49 min 40 s from now.
	if want := 49*time.Minute + 40*time.Second; d.RetryAfter != want {
		t.Errorf("retry after %v, want %v", d.RetryAfter, want)
	}
}

func TestBudgetInFlightReservationsBoundTheOvershoot(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerRoom.MaxOutputTokensPerHour = 1000 }))
	var holds []*OutputHold
	for i := range 2 {
		h, d := l.ReserveOutput("r", 600)
		if !d.Allowed {
			t.Fatalf("hold %d refused: %+v", i+1, d)
		}
		holds = append(holds, h)
	}
	// 1200 may be on its way: nothing more is admitted, although nothing has been charged yet.
	if _, d := l.ReserveOutput("r", 600); d.Allowed || d.Code != protocol.CodeAIBudgetExceeded {
		t.Fatalf("a 3rd request was admitted on top of 1200 reserved tokens: %+v", d)
	}
	// An abandoned request frees its reservation without charging.
	holds[0].Cancel()
	if l.BudgetUsed("r") != 0 {
		t.Errorf("Cancel charged %d", l.BudgetUsed("r"))
	}
	h3, d := l.ReserveOutput("r", 600)
	if !d.Allowed {
		t.Fatalf("refused after a Cancel: %+v", d)
	}
	h3.Settle(OutputUsage{CompletionTokens: 50})
	holds[1].Settle(OutputUsage{CompletionTokens: 600})
	if got := l.BudgetUsed("r"); got != 650 {
		t.Errorf("used %d, want 650", got)
	}
}

func TestBudgetConcurrentReservationsNeverExceedTheTolerance(t *testing.T) {
	const limit, per = 1000, 100
	l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerRoom.MaxOutputTokensPerHour = limit }))
	var admitted atomic.Int64
	var wg sync.WaitGroup
	for range 100 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			h, d := l.ReserveOutput("r", per)
			if !d.Allowed {
				return
			}
			admitted.Add(1)
			h.Settle(OutputUsage{CompletionTokens: per})
		}()
	}
	wg.Wait()
	// All 100 started "at once" with the same remaining budget: the reservations admit exactly
	// limit/per of them. (Requests that start after others have settled see the charge instead,
	// which is the same total.)
	if got := admitted.Load(); got != limit/per {
		t.Errorf("%d requests admitted, want %d", got, limit/per)
	}
	if used := l.BudgetUsed("r"); used != limit {
		t.Errorf("used %d, want exactly %d (no charge lost, none beyond the tolerance)", used, limit)
	}
}

func TestBudgetConcurrentChargesAreNotLost(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(nil))
	var wg sync.WaitGroup
	for range 50 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 20 {
				l.Charge("r", OutputUsage{CompletionTokens: 3})
			}
		}()
	}
	wg.Wait()
	if got := l.BudgetUsed("r"); got != 3000 {
		t.Errorf("used %d, want 3000", got)
	}
}

func TestBudgetDisabledAndKeylessCases(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerRoom.MaxOutputTokensPerHour = 0 }))
	h, d := l.ReserveOutput("r", 1_000_000)
	if !d.Allowed || h == nil {
		t.Fatalf("no budget configured: %+v", d)
	}
	if h.Settle(OutputUsage{CompletionTokens: 5}) != 0 || l.BudgetUsed("r") != 0 {
		t.Error("a room without a budget accumulates charges")
	}
	if l.Charge("r", OutputUsage{CompletionTokens: 5}) != 0 || l.Stats().Budgets != 0 {
		t.Error("Charge recorded something without a budget")
	}
	l2, _ := t06aiLimiter(t, t06aiSettings(nil))
	if _, d := l2.ReserveOutput("", 10); !d.Allowed {
		t.Errorf("an empty room id is refused: %+v", d)
	}
}

func TestBudgetSurvivesForgetRoomAndIsCollectedWhenEmpty(t *testing.T) {
	l, clk := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerRoom.MaxOutputTokensPerHour = 1000 }))
	l.Charge("r", OutputUsage{CompletionTokens: 1000})
	l.ForgetRoom("r") // closing and reopening must not hand out a fresh budget
	if _, d := l.ReserveOutput("r", 10); d.Allowed {
		t.Error("ForgetRoom reset the budget")
	}
	if got := l.Stats().Budgets; got != 1 {
		t.Fatalf("budgets = %d, want 1", got)
	}
	clk.Advance(61 * time.Minute)
	l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.1"}) // a mutating call past the sweep interval
	if got := l.Stats().Budgets; got != 0 {
		t.Errorf("budgets = %d after the window emptied, want 0", got)
	}
	// A reservation in flight keeps its record alive.
	h, _ := l.ReserveOutput("r2", 10)
	clk.Advance(2 * time.Minute)
	l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.1"})
	if got := l.Stats().Budgets; got != 1 {
		t.Errorf("budgets = %d with a hold in flight, want 1", got)
	}
	h.Settle(OutputUsage{CompletionTokens: 1})
	if got := l.BudgetUsed("r2"); got != 1 {
		t.Errorf("settling after a sweep lost the charge: used %d", got)
	}
}

func TestBudgetCapacity(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(nil), WithRateMaxKeys(2))
	var holds []*OutputHold
	for _, room := range []string{"a", "b"} {
		h, d := l.ReserveOutput(room, 10)
		if !d.Allowed {
			t.Fatalf("room %s refused: %+v", room, d)
		}
		holds = append(holds, h)
	}
	if _, d := l.ReserveOutput("c", 10); d.Allowed || d.Scope != RateScopeCapacity {
		t.Errorf("%+v, want a capacity refusal", d)
	}
	if l.Charge("c", OutputUsage{CompletionTokens: 5}) != 0 {
		t.Error("Charge exceeded the cap")
	}
	for _, h := range holds {
		h.Cancel()
	}
}

func TestBudgetZeroMaxTokensReservesTheDefaultAndKeepsTheRecord(t *testing.T) {
	l, clk := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerRoom.MaxOutputTokensPerHour = 5000 }))
	h, d := l.ReserveOutput("fresh", 0)
	if !d.Allowed {
		t.Fatalf("refused: %+v", d)
	}
	// A long stream: sweeps run while it is in flight and must not collect the record.
	for range 5 {
		clk.Advance(2 * time.Minute)
		l.Allow(RateRequest{NoCapabilityLimit: true, IP: "192.0.2.1"})
	}
	if l.Stats().Budgets != 1 {
		t.Fatalf("budgets = %d, the record of a room with a stream in flight was collected", l.Stats().Budgets)
	}
	// The default reservation counts against the budget: 2000 held + 2000 held = 4000 < 5000, a third is admitted (6000 >= 5000 only after it).
	h2, _ := l.ReserveOutput("fresh", 0)
	h3, d3 := l.ReserveOutput("fresh", 0)
	if !d3.Allowed {
		t.Fatalf("third: %+v", d3)
	}
	if _, d4 := l.ReserveOutput("fresh", 0); d4.Allowed {
		t.Error("in-flight reservations of maxTokens=0 do not bound the overshoot")
	}
	h2.Cancel()
	h3.Cancel()
	if got := h.Settle(OutputUsage{CompletionTokens: 321}); got != 321 || l.BudgetUsed("fresh") != 321 {
		t.Errorf("settled %d, used %d, want 321", got, l.BudgetUsed("fresh"))
	}
}

func TestBudgetSettleRecreatesAMissingRecord(t *testing.T) {
	l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerRoom.MaxOutputTokensPerHour = 5000 }))
	h, _ := l.ReserveOutput("r", 100)
	l.mu.Lock()
	delete(l.budgets, "r")
	l.mu.Unlock()
	h.Settle(OutputUsage{CompletionTokens: 40})
	if got := l.BudgetUsed("r"); got != 40 {
		t.Errorf("used %d, want 40: the charge was lost with the record", got)
	}
}

func TestBudgetFullTableEvictsTheOldestRecordWithoutReservations(t *testing.T) {
	l, clk := t06aiLimiter(t, t06aiSettings(nil), WithRateMaxKeys(2))
	l.Charge("old", OutputUsage{CompletionTokens: 5})
	clk.Advance(time.Second)
	hold, _ := l.ReserveOutput("busy", 10)
	clk.Advance(time.Second)
	h, d := l.ReserveOutput("new", 10) // evicts "old", not "busy"
	if !d.Allowed {
		t.Fatalf("a new room is refused at the cap although a record could be evicted: %+v", d)
	}
	if l.BudgetUsed("old") != 0 || l.Stats().Budgets != 2 {
		t.Errorf("old used %d, budgets %d, want old evicted and 2 records", l.BudgetUsed("old"), l.Stats().Budgets)
	}
	// Both records have a reservation in flight: nothing can be evicted.
	if _, d := l.ReserveOutput("third", 10); d.Allowed || d.Scope != RateScopeCapacity {
		t.Errorf("%+v, want a capacity refusal when every record is in flight", d)
	}
	hold.Cancel()
	h.Cancel()
}

// The limiter reduces an IPv6 address to its /64 itself: a raw address, another address of the same /64 and the
// grouped key that REST passes all draw from one ip: bucket (R-W14c).
func TestAIRateLimitIPKeyGroupsIPv6(t *testing.T) {
	cases := []struct {
		name, a, b string
		same       bool
	}{
		{"raw v6 and its /64 key", "2001:db8:1:2::1", "2001:db8:1:2::/64", true},
		{"two addresses of one /64", "2001:db8:1:2::1", "2001:db8:1:2:ffff::9", true},
		{"zone is dropped", "fe80::1%eth0", "fe80::2", true},
		{"other /64", "2001:db8:1:2::1", "2001:db8:1:3::1", false},
		{"v4 as is", "192.0.2.7", "192.0.2.7", true},
		{"v4 and another v4", "192.0.2.7", "192.0.2.8", false},
		{"v4-mapped v6 is the v4", "::ffff:192.0.2.7", "192.0.2.7", true},
		{"unknown peer key stays apart", "peer:p1", "peer:p2", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			l, _ := t06aiLimiter(t, t06aiSettings(func(s *RateSettings) { s.PerIP = config.Bucket{Rate: 0.6, Burst: 1} }))
			if d := l.Allow(t06aiChat(tc.a, "r1", "p1")); !d.Allowed {
				t.Fatalf("first request refused: %+v", d)
			}
			d := l.Allow(t06aiChat(tc.b, "r2", "p2"))
			if tc.same && (d.Allowed || d.Scope != RateScopeIP) {
				t.Errorf("%q and %q must share the ip bucket: %+v", tc.a, tc.b, d)
			}
			if !tc.same && !d.Allowed {
				t.Errorf("%q and %q must not share the ip bucket: %+v", tc.a, tc.b, d)
			}
		})
	}
}
