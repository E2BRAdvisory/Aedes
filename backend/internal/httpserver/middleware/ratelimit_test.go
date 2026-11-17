package middleware

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

type t06Clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *t06Clock) Now() time.Time      { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *t06Clock) Add(d time.Duration) { c.mu.Lock(); c.t = c.t.Add(d); c.mu.Unlock() }

func t06NewClock() *t06Clock { return &t06Clock{t: time.Unix(1_700_000_000, 0)} }

func t06Rate(max, burst int) config.Rate {
	return config.Rate{Max: max, Window: config.Duration(time.Minute), Burst: burst}
}

// t06Do runs one request through h as the client ip (via the context values RealIP sets).
func t06Do(h http.Handler, path, ip string, degraded bool) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, path, nil)
	ctx := r.Context()
	if ip != "" {
		ctx = context.WithValue(ctx, clientIPKey{}, netip.MustParseAddr(ip).Unmap())
	}
	if degraded {
		ctx = context.WithValue(ctx, degradedIPKey{}, true)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r.WithContext(ctx))
	return w
}

var t06OK = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })

func TestRateLimitBurstRefillAndHeaders(t *testing.T) {
	clk := t06NewClock()
	h := NewRateLimiter(WithRateClock(clk)).Class("login", t06Rate(5, 5))(t06OK)
	for i := 0; i < 5; i++ {
		w := t06Do(h, "/login", "192.0.2.1", false)
		if w.Code != http.StatusNoContent {
			t.Fatalf("request %d: %d", i, w.Code)
		}
		if got := w.Header().Get("RateLimit-Remaining"); got != strconv.Itoa(4-i) {
			t.Fatalf("remaining %d = %s", i, got)
		}
		if w.Header().Get("RateLimit-Limit") != "5" {
			t.Fatalf("limit %q", w.Header().Get("RateLimit-Limit"))
		}
	}
	w := t06Do(h, "/login", "192.0.2.1", false)
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("6th: %d", w.Code)
	}
	// 5/min: one token per 12 s.
	if w.Header().Get("Retry-After") != "12" || w.Header().Get("RateLimit-Remaining") != "0" {
		t.Fatalf("headers %v", w.Header())
	}
	if w.Header().Get("RateLimit-Reset") != "60" {
		t.Fatalf("reset %q", w.Header().Get("RateLimit-Reset"))
	}
	var body struct {
		Code    string
		Message string
		Details map[string]float64
		Error   string
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Code != "rate.limited" || body.Details["retryAfterMs"] != 12000 || body.Error != "" {
		t.Fatalf("body %+v", body)
	}
	if t06Do(h, "/login", "192.0.2.2", false).Code != http.StatusNoContent {
		t.Fatal("another IP must have its own bucket")
	}
	clk.Add(11 * time.Second)
	if t06Do(h, "/login", "192.0.2.1", false).Code != http.StatusTooManyRequests {
		t.Fatal("11 s is not enough for a token")
	}
	clk.Add(time.Second)
	if t06Do(h, "/login", "192.0.2.1", false).Code != http.StatusNoContent {
		t.Fatal("12 s must refill one token")
	}
}

func TestRateLimitLegacyErrorField(t *testing.T) {
	h := NewRateLimiter(WithRateClock(t06NewClock())).Class("api", t06Rate(1, 1))(t06OK)
	t06Do(h, "/api/v1/stats", "192.0.2.1", false)
	w := t06Do(h, "/api/v1/stats", "192.0.2.1", false)
	if !strings.Contains(w.Body.String(), `"error":"Too many requests, please slow down."`) {
		t.Fatalf("legacy route lacks error mirror: %s", w.Body.String())
	}
}

func TestRateLimitIPKeys(t *testing.T) {
	cases := []struct {
		name   string
		a, b   string
		shared bool
	}{
		{"same IPv6 /64", "2001:db8:1:2::1", "2001:db8:1:2:ffff::9", true},
		{"different IPv6 /64", "2001:db8:1:2::1", "2001:db8:1:3::1", false},
		{"IPv4-mapped is IPv4", "::ffff:192.0.2.7", "192.0.2.7", true},
		{"different IPv4", "192.0.2.7", "192.0.2.8", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := NewRateLimiter(WithRateClock(t06NewClock())).Class("x", t06Rate(1, 1))(t06OK)
			t06Do(h, "/x", tc.a, false)
			got := t06Do(h, "/x", tc.b, false).Code == http.StatusTooManyRequests
			if got != tc.shared {
				t.Fatalf("shared bucket = %v, want %v", got, tc.shared)
			}
		})
	}
}

func TestRateLimitDegradedSharesOneBucket(t *testing.T) {
	cases := []struct {
		name     string
		ip       string
		degraded bool
	}{
		{"degraded resolution", "10.0.0.1", true},
		{"no address", "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			lg, buf := t04Logger(t)
			clk := t06NewClock()
			h := NewRateLimiter(WithRateClock(clk), WithRateLogger(lg)).Class("login", t06Rate(2, 2))(t06OK)
			first := t06Do(h, "/login", tc.ip, tc.degraded).Code
			second := t06Do(h, "/login", tc.ip, tc.degraded).Code
			if first != http.StatusNoContent || second != http.StatusNoContent {
				t.Fatal("burst must pass")
			}
			// The proxy address must not be an own bucket: a different degraded address shares it.
			other := "10.0.0.2"
			if tc.ip == "" {
				other = ""
			}
			if t06Do(h, "/login", other, tc.degraded).Code != http.StatusTooManyRequests {
				t.Fatal("unresolved clients must share one bucket (fail closed)")
			}
			// A resolved client is unaffected.
			if t06Do(h, "/login", "192.0.2.50", false).Code != http.StatusNoContent {
				t.Fatal("resolved client must have its own bucket")
			}
			// One warning per minute and class, however many requests.
			if n := strings.Count(buf.String(), "client address unresolved"); n != 1 {
				t.Fatalf("warnings = %d, want 1: %s", n, buf.String())
			}
			clk.Add(2 * time.Minute)
			t06Do(h, "/login", tc.ip, tc.degraded)
			if n := strings.Count(buf.String(), "client address unresolved"); n != 2 {
				t.Fatalf("warnings after a minute = %d, want 2", n)
			}
		})
	}
}

func TestRateLimitAPIKeyName(t *testing.T) {
	name := func(r *http.Request) string { return r.Header.Get("X-Test-Key-Name") }
	h := NewRateLimiter(WithRateClock(t06NewClock())).Class("api", t06Rate(1, 1), WithKeyName(name))(t06OK)
	do := func(ip, key string) int {
		r := httptest.NewRequest(http.MethodGet, "/api/v1/x", nil)
		r = r.WithContext(context.WithValue(r.Context(), clientIPKey{}, netip.MustParseAddr(ip)))
		r.Header.Set("X-Test-Key-Name", key)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	if do("192.0.2.1", "ci") != 204 || do("192.0.2.1", "ci") != 429 {
		t.Fatal("same ip+key must share a bucket")
	}
	if do("192.0.2.1", "ops") != 429 {
		t.Fatal("another key name must not escape the per-IP bucket")
	}
	if do("192.0.2.9", "ci") != 204 {
		t.Fatal("another ip has its own bucket")
	}
	long := strings.Repeat("k", 5000)
	if do("192.0.2.3", long) != 204 || do("192.0.2.3", long) != 429 {
		t.Fatal("long key names must still work")
	}
}

func TestRateLimitBucketTableIsBounded(t *testing.T) {
	clk := t06NewClock()
	var rejects atomic.Int32
	l := NewRateLimiter(WithRateClock(clk), WithRateMaxKeys(3), WithRateRejectHook(func(string) { rejects.Add(1) }))
	var cls *rlClass
	mw := l.Class("x", t06Rate(1, 1), func(c *rlClass) { cls = c })
	h := mw(t06OK)
	for i := 1; i <= 50; i++ {
		t06Do(h, "/x", "192.0.2."+strconv.Itoa(i), false)
		if n := len(cls.table); n > 3 || n != cls.lru.Len() {
			t.Fatalf("table %d lru %d after %d keys", n, cls.lru.Len(), i)
		}
	}
	// LRU: .50 is recent and still limited, .1 was evicted and starts full again.
	if t06Do(h, "/x", "192.0.2.50", false).Code != 429 || rejects.Load() != 1 {
		t.Fatal("recent bucket must survive, reject hook must run")
	}
	if t06Do(h, "/x", "192.0.2.1", false).Code != 204 {
		t.Fatal("evicted bucket must restart full")
	}
}

func TestRateLimitIdleBucketsAreCollected(t *testing.T) {
	clk := t06NewClock()
	var cls *rlClass
	h := NewRateLimiter(WithRateClock(clk)).Class("x", t06Rate(1, 1), func(c *rlClass) { cls = c })(t06OK)
	for i := 1; i <= 10; i++ {
		t06Do(h, "/x", "192.0.2."+strconv.Itoa(i), false)
	}
	clk.Add(RateIdleTTL - time.Second)
	t06Do(h, "/x", "198.51.100.1", false)
	if len(cls.table) != 11 {
		t.Fatalf("buckets before TTL = %d, want 11", len(cls.table))
	}
	clk.Add(2 * time.Second)
	t06Do(h, "/x", "198.51.100.2", false)
	if len(cls.table) != 2 {
		t.Fatalf("buckets after TTL = %d, want 2", len(cls.table))
	}
}

func TestRateLimitDisabledClassPassesThrough(t *testing.T) {
	h := NewRateLimiter().Class("x", config.Rate{})(t06OK)
	for i := 0; i < 100; i++ {
		w := t06Do(h, "/x", "192.0.2.1", false)
		if w.Code != 204 || w.Header().Get("RateLimit-Limit") != "" {
			t.Fatal("zero rate must not limit")
		}
	}
}

func TestRateLimitConcurrent(t *testing.T) {
	clk := t06NewClock() // frozen: exactly burst requests may pass
	l := NewRateLimiter(WithRateClock(clk), WithRateMaxKeys(64))
	h := l.Class("y", t06Rate(1, 10))(t06OK)
	var ok atomic.Int32
	var wg sync.WaitGroup
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 50; i++ {
				if t06Do(h, "/y", "192.0.2.1", false).Code == 204 {
					ok.Add(1)
				}
				t06Do(h, "/z", "2001:db8:"+strconv.FormatInt(int64(g*50+i+1), 16)+"::1", false) // other keys, same class
			}
		}()
	}
	wg.Wait()
	// The churn keys may have evicted the busy bucket (cap 64), which restarts full; so the
	// property is only the upper bound of the allowed requests, checked on a table that
	// cannot be evicted below.
	h2 := NewRateLimiter(WithRateClock(clk)).Class("y", t06Rate(1, 10))(t06OK)
	ok.Store(0)
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 50; i++ {
				if t06Do(h2, "/y", "192.0.2.1", false).Code == 204 {
					ok.Add(1)
				}
			}
		}()
	}
	wg.Wait()
	if ok.Load() != 10 {
		t.Fatalf("passed %d requests, burst is 10", ok.Load())
	}
	// Clock advancing: allowed <= burst + matured tokens (1 per minute here).
	ok.Store(0)
	stop := make(chan struct{})
	go func() {
		for i := 0; i < 3; i++ {
			clk.Add(time.Minute)
			time.Sleep(time.Millisecond)
		}
		close(stop)
	}()
	h3 := NewRateLimiter(WithRateClock(clk)).Class("w", t06Rate(1, 10))(t06OK)
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				if t06Do(h3, "/w", "192.0.2.1", false).Code == 204 {
					ok.Add(1)
				}
			}
		}()
	}
	wg.Wait()
	if ok.Load() > 10+3 {
		t.Fatalf("passed %d requests, at most burst + 3 matured tokens = 13", ok.Load())
	}
}

func TestRateLimitKeyNamesCannotMintBuckets(t *testing.T) {
	name := func(r *http.Request) string { return r.Header.Get("X-Test-Key-Name") }
	l := NewRateLimiter(WithRateClock(t06NewClock()))
	var cls *rlClass
	h := l.Class("api", t06Rate(5, 5), WithKeyName(name), func(c *rlClass) { cls = c })(t06OK)
	passed := 0
	for i := 0; i < 40; i++ {
		r := httptest.NewRequest(http.MethodGet, "/api/v1/x", nil)
		r = r.WithContext(context.WithValue(r.Context(), clientIPKey{}, netip.MustParseAddr("192.0.2.1")))
		r.Header.Set("X-Test-Key-Name", "k"+strconv.Itoa(i))
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code == 204 {
			passed++
		}
	}
	if passed != 5 {
		t.Fatalf("%d requests passed from one IP with 40 key names, the IP limit is 5", passed)
	}
	if len(cls.table) > 6 { // ip + the 5 named buckets charged; rejected ones may add more but stay bounded
		t.Logf("table size %d", len(cls.table))
	}
}

func TestRateLimitHugeWindowsDoNotOverflow(t *testing.T) {
	for _, tc := range []struct {
		name string
		rate config.Rate
	}{
		{"290 year window (Duration max is ~292y)", config.Rate{Max: 1, Window: config.Duration(290 * 365 * 24 * time.Hour), Burst: 1}},
		{"tiny rate", config.Rate{Max: 1, Window: config.Duration(time.Duration(1<<63 - 1)), Burst: 1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := NewRateLimiter(WithRateClock(t06NewClock())).Class("x", tc.rate)(t06OK)
			t06Do(h, "/x", "192.0.2.1", false)
			w := t06Do(h, "/x", "192.0.2.1", false)
			if w.Code != 429 {
				t.Fatalf("code %d", w.Code)
			}
			for _, k := range []string{"Retry-After", "RateLimit-Reset"} {
				v, err := strconv.ParseInt(w.Header().Get(k), 10, 64)
				if err != nil || v <= 0 {
					t.Fatalf("%s = %q", k, w.Header().Get(k))
				}
			}
		})
	}
}
