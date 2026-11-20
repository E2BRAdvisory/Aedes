package geoip

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.uber.org/goleak"
)

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

// geoClock is a manual clock: the cache never reads the wall clock in these tests.
type geoClock struct {
	mu sync.Mutex
	t  time.Time
}

func newGeoClock() *geoClock { return &geoClock{t: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)} }
func (c *geoClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}
func (c *geoClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

type geoRoundTrip func(*http.Request) (*http.Response, error)

func (f geoRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// geoServer is a fake geo service; hits counts the requests it received.
type geoServer struct {
	srv  *httptest.Server
	hits atomic.Int64
	last atomic.Pointer[http.Request]
}

func newGeoServer(t *testing.T, h http.HandlerFunc) *geoServer {
	t.Helper()
	g := &geoServer{}
	g.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.hits.Add(1)
		g.last.Store(r)
		if h != nil {
			h(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"country":"Italy","city":"Milan","lat":45.46,"lon":9.19}`))
	}))
	t.Cleanup(g.srv.Close)
	return g
}

func newGeoResolver(t *testing.T, cfg Config) *Resolver {
	t.Helper()
	if cfg.Timeout == 0 {
		cfg.Timeout = 5 * time.Second
	}
	r, err := New(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(r.Close)
	return r
}

var (
	geoPub1 = netip.MustParseAddr("8.8.8.8")
	geoPub2 = netip.MustParseAddr("1.1.1.1")
	geoPub3 = netip.MustParseAddr("9.9.9.9")
)

func TestGeoIPLookupAndCache(t *testing.T) {
	clk := newGeoClock()
	srv := newGeoServer(t, nil)
	r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/json/{ip}", CacheTTL: time.Hour, Clock: clk})

	if _, ok := r.Peek(geoPub1); ok {
		t.Fatal("Peek answered before any lookup")
	}
	if srv.hits.Load() != 0 {
		t.Fatal("Peek did I/O")
	}
	geo, err := r.Lookup(context.Background(), geoPub1)
	if err != nil {
		t.Fatal(err)
	}
	if geo["country"] != "Italy" || geo["lat"] != 45.46 {
		t.Fatalf("answer: %v", geo)
	}
	if got := srv.last.Load().URL.Path; got != "/json/8.8.8.8" {
		t.Fatalf("path %q", got)
	}
	// A second lookup and a Peek come from the cache.
	if _, err := r.Lookup(context.Background(), geoPub1); err != nil {
		t.Fatal(err)
	}
	peek, ok := r.Peek(geoPub1)
	if !ok || peek["city"] != "Milan" {
		t.Fatalf("peek %v %v", peek, ok)
	}
	if srv.hits.Load() != 1 {
		t.Fatalf("service hit %d times, want 1", srv.hits.Load())
	}
	// The caller owns the copy.
	peek["city"] = "tampered"
	if again, _ := r.Peek(geoPub1); again["city"] != "Milan" {
		t.Fatal("the cache hands out its own map")
	}
	// TTL: still valid just before, gone at the deadline.
	clk.Advance(time.Hour - time.Second)
	if _, ok := r.Peek(geoPub1); !ok {
		t.Fatal("entry expired early")
	}
	clk.Advance(time.Second)
	if _, ok := r.Peek(geoPub1); ok {
		t.Fatal("entry outlived the TTL")
	}
	if _, err := r.Lookup(context.Background(), geoPub1); err != nil {
		t.Fatal(err)
	}
	if srv.hits.Load() != 2 {
		t.Fatalf("service hit %d times after expiry, want 2", srv.hits.Load())
	}
}

func TestGeoIPCacheDisabledWithZeroTTL(t *testing.T) {
	srv := newGeoServer(t, nil)
	r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/{ip}", CacheTTL: 0})
	for range 2 {
		if _, err := r.Lookup(context.Background(), geoPub1); err != nil {
			t.Fatal(err)
		}
	}
	if _, ok := r.Peek(geoPub1); ok || srv.hits.Load() != 2 {
		t.Fatalf("ttl 0 must not cache (hits=%d)", srv.hits.Load())
	}
}

func TestGeoIPLRUEvictsLeastRecentlyUsed(t *testing.T) {
	srv := newGeoServer(t, nil)
	r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/{ip}", CacheTTL: time.Hour, MaxEntries: 2})
	ctx := context.Background()
	for _, a := range []netip.Addr{geoPub1, geoPub2} {
		if _, err := r.Lookup(ctx, a); err != nil {
			t.Fatal(err)
		}
	}
	if _, ok := r.Peek(geoPub1); !ok { // touch 1: now 2 is the least recently used
		t.Fatal("entry 1 missing")
	}
	if _, err := r.Lookup(ctx, geoPub3); err != nil {
		t.Fatal(err)
	}
	if _, ok := r.Peek(geoPub2); ok {
		t.Fatal("least recently used entry was kept")
	}
	if _, ok := r.Peek(geoPub1); !ok {
		t.Fatal("recently used entry was evicted")
	}
	if _, ok := r.Peek(geoPub3); !ok {
		t.Fatal("newest entry missing")
	}
	if got := r.Stats().Evictions; got != 1 {
		t.Fatalf("evictions %d", got)
	}
}

func TestGeoIPSkipsIneligibleAddresses(t *testing.T) {
	srv := newGeoServer(t, nil)
	r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/{ip}", CacheTTL: time.Hour})
	for _, s := range []string{
		"10.1.2.3", "172.16.0.1", "192.168.1.1", "127.0.0.1", "::1", "169.254.169.254", "fe80::1", "fd00::1",
		"0.0.0.0", "::", "100.64.0.1", "224.0.0.1", "ff02::1", "192.0.2.7", "198.51.100.9", "203.0.113.1",
		"2001:db8::1", "240.0.0.1", "255.255.255.255", "::ffff:10.0.0.1", "198.18.0.1",
	} {
		a := netip.MustParseAddr(s)
		if Eligible(a) {
			t.Errorf("%s reported eligible", s)
		}
		if _, err := r.Lookup(context.Background(), a); !errors.Is(err, ErrSkipped) {
			t.Errorf("%s: err %v, want ErrSkipped", s, err)
		}
		r.Prefetch(a)
		if _, ok := r.Peek(a); ok {
			t.Errorf("%s: peek hit", s)
		}
	}
	if _, err := r.Lookup(context.Background(), netip.Addr{}); !errors.Is(err, ErrSkipped) {
		t.Errorf("zero address: %v", err)
	}
	if srv.hits.Load() != 0 {
		t.Fatalf("the service was asked about a non-public address (%d)", srv.hits.Load())
	}
	for _, s := range []string{"8.8.8.8", "2606:4700:4700::1111", "::ffff:8.8.4.4"} {
		if !Eligible(netip.MustParseAddr(s)) {
			t.Errorf("%s reported ineligible", s)
		}
	}
}

func TestGeoIPSanitizesTheAnswer(t *testing.T) {
	long := strings.Repeat("x", 1000)
	body := fmt.Sprintf(`{"country":"It\u202ealy\r\n","city":"Mi\u0000lan","long":%q,"nested":{"a":1},"list":[1],"ok":true,"n":1.5,
		"bad key!":"v","":"v","empty":"\u0000","status":"success"}`, long)
	srv := newGeoServer(t, func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(body)) })
	r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/{ip}", CacheTTL: time.Hour})
	geo, err := r.Lookup(context.Background(), geoPub1)
	if err != nil {
		t.Fatal(err)
	}
	if geo["country"] != "Italy" || geo["city"] != "Milan" {
		t.Fatalf("control/bidi characters survived: %q %q", geo["country"], geo["city"])
	}
	if s, _ := geo["long"].(string); len([]rune(s)) != maxValueRunes {
		t.Fatalf("long value has %d runes", len([]rune(s)))
	}
	for _, k := range []string{"nested", "list", "bad key!", "", "empty"} {
		if _, ok := geo[k]; ok {
			t.Errorf("key %q kept", k)
		}
	}
	if geo["ok"] != true || geo["n"] != 1.5 || geo["status"] != "success" {
		t.Fatalf("scalars lost: %v", geo)
	}
}

func TestGeoIPKeyCountIsBounded(t *testing.T) {
	var b strings.Builder
	b.WriteString("{")
	for i := range 100 {
		if i > 0 {
			b.WriteString(",")
		}
		fmt.Fprintf(&b, `"k%03d":"v"`, i)
	}
	b.WriteString("}")
	srv := newGeoServer(t, func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(b.String())) })
	r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/{ip}", CacheTTL: time.Hour})
	geo, err := r.Lookup(context.Background(), geoPub1)
	if err != nil {
		t.Fatal(err)
	}
	if len(geo) != maxResultKeys {
		t.Fatalf("%d keys kept, want %d", len(geo), maxResultKeys)
	}
}

func TestGeoIPFailureClassesAndNegativeCache(t *testing.T) {
	cases := []struct {
		name  string
		write func(http.ResponseWriter, *http.Request)
		class string
	}{
		{"status500", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) }, "status"},
		{"status429", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(429) }, "status"},
		{"not json", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("<html>")) }, "decode"},
		{"json null", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("null")) }, "decode"},
		{"empty object", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("{}")) }, "decode"},
		{"body status fail", func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"status":"fail","message":"reserved range"}`))
		}, "status"},
		{"too large", func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"a":"` + strings.Repeat("x", 2048) + `"}`))
		}, "too_large"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clk := newGeoClock()
			srv := newGeoServer(t, tc.write)
			r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/{ip}", CacheTTL: time.Hour, MaxResponseBytes: 1024, Clock: clk})
			_, err := r.Lookup(context.Background(), geoPub1)
			if !errors.Is(err, ErrLookupFailed) || !strings.Contains(err.Error(), tc.class) {
				t.Fatalf("err %v, want class %s", err, tc.class)
			}
			// No retry storm: the failure is remembered, the service is not asked again.
			for range 5 {
				if _, err := r.Lookup(context.Background(), geoPub1); !errors.Is(err, ErrLookupFailed) {
					t.Fatalf("second lookup: %v", err)
				}
				r.Prefetch(geoPub1)
			}
			if _, ok := r.Peek(geoPub1); ok {
				t.Fatal("a failure is not an answer")
			}
			if srv.hits.Load() != 1 {
				t.Fatalf("service hit %d times, want 1", srv.hits.Load())
			}
			// ... for NegativeTTL, then it is asked again (not for the whole 1 h TTL).
			clk.Advance(NegativeTTL)
			_, _ = r.Lookup(context.Background(), geoPub1)
			if srv.hits.Load() != 2 {
				t.Fatalf("service hit %d times after the negative TTL, want 2", srv.hits.Load())
			}
		})
	}
}

func TestGeoIPDoesNotFollowRedirects(t *testing.T) {
	target := newGeoServer(t, nil)
	srv := newGeoServer(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.srv.URL+"/internal", http.StatusFound)
	})
	r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/{ip}", CacheTTL: time.Hour})
	if _, err := r.Lookup(context.Background(), geoPub1); !errors.Is(err, ErrLookupFailed) {
		t.Fatalf("err %v", err)
	}
	if target.hits.Load() != 0 {
		t.Fatal("the redirect was followed")
	}
}

func TestGeoIPAddressIsEscapedForItsPlace(t *testing.T) {
	v6 := netip.MustParseAddr("2606:4700:4700::1111")
	t.Run("query", func(t *testing.T) {
		srv := newGeoServer(t, nil)
		r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/lookup?token=abc&ip={ip}&x=1#{ip}", CacheTTL: time.Hour})
		if _, err := r.Lookup(context.Background(), v6); err != nil {
			t.Fatal(err)
		}
		q := srv.last.Load().URL.Query()
		if q.Get("ip") != v6.String() || q.Get("token") != "abc" || q.Get("x") != "1" {
			t.Fatalf("query %v", q)
		}
		if !strings.Contains(srv.last.Load().RequestURI, "ip=2606%3A4700%3A4700%3A%3A1111") {
			t.Fatalf("address not query-escaped: %s", srv.last.Load().RequestURI)
		}
	})
	t.Run("path", func(t *testing.T) {
		srv := newGeoServer(t, nil)
		r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/v1/{ip}/json", CacheTTL: time.Hour})
		if _, err := r.Lookup(context.Background(), v6); err != nil {
			t.Fatal(err)
		}
		if got := srv.last.Load().URL.Path; got != "/v1/"+v6.String()+"/json" {
			t.Fatalf("path %q", got)
		}
	})
}

func TestGeoIPExpandNeverBreaksOut(t *testing.T) {
	// A zone or any odd rendering must not be able to add path segments or parameters.
	a := netip.MustParseAddr("fe80::1%eth0/../x").WithZone("")
	got := expand("http://h/{ip}?q={ip}", a)
	if strings.Count(got, "/") != 3 || strings.Count(got, "?") != 1 {
		t.Fatalf("expansion %q", got)
	}
}

func TestGeoIPTemplateValidation(t *testing.T) {
	for _, tc := range []struct {
		tmpl string
		ok   bool
	}{
		{"https://geo.example/json/{ip}", true},
		{"http://geo.example:8080/{ip}?k=v", true},
		{"https://geo.example/?ip={ip}&ip2={ip}", true},
		{"https://geo.example/json", false},
		{"ftp://geo.example/{ip}", false},
		{"//geo.example/{ip}", false},
		{"/json/{ip}", false},
		{"https://user:pw@geo.example/{ip}", false},
		{"https://{ip}@geo.example/", false},
		{"https://{ip}.example/", false},
		{"https://geo.example:{ip}/", false},
		{"{ip}://geo.example/{ip}", false},
		{"https:///{ip}", false},
		{"mailto:x@y/{ip}", false},
		{"", false},
	} {
		err := checkTemplate(tc.tmpl)
		if (err == nil) != tc.ok {
			t.Errorf("%q: err=%v, want ok=%v", tc.tmpl, err, tc.ok)
		}
		_, nerr := New(context.Background(), Config{URLTemplate: tc.tmpl, Timeout: time.Second})
		if (nerr == nil) != tc.ok {
			t.Errorf("New(%q): err=%v, want ok=%v", tc.tmpl, nerr, tc.ok)
		}
	}
	if _, err := New(context.Background(), Config{URLTemplate: "https://g/{ip}"}); err == nil {
		t.Error("a zero timeout is accepted")
	}
	if _, err := New(context.Background(), Config{URLTemplate: "https://g/{ip}", Timeout: time.Second, CacheTTL: -1}); err == nil {
		t.Error("a negative TTL is accepted")
	}
}

func TestGeoIPTimeout(t *testing.T) {
	// The transport answers only when the request context ends: the only way out is the timeout.
	var calls atomic.Int64
	rt := geoRoundTrip(func(r *http.Request) (*http.Response, error) {
		calls.Add(1)
		<-r.Context().Done()
		return nil, r.Context().Err()
	})
	r := newGeoResolver(t, Config{URLTemplate: "http://geo.invalid/{ip}", CacheTTL: time.Hour, Timeout: 20 * time.Millisecond, Transport: rt})
	_, err := r.Lookup(context.Background(), geoPub1)
	if !errors.Is(err, ErrLookupFailed) || !strings.Contains(err.Error(), "timeout") {
		t.Fatalf("err %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("%d requests", calls.Load())
	}
	if r.Stats().Failures != 1 {
		t.Fatalf("stats %+v", r.Stats())
	}
}

func TestGeoIPLookupHonoursCallerContext(t *testing.T) {
	release := make(chan struct{})
	started := make(chan struct{}, 1)
	rt := geoRoundTrip(func(r *http.Request) (*http.Response, error) {
		started <- struct{}{}
		select {
		case <-release:
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
		return &http.Response{StatusCode: 200, Body: http.NoBody, Header: http.Header{}, Request: r}, nil
	})
	r := newGeoResolver(t, Config{URLTemplate: "http://geo.invalid/{ip}", CacheTTL: time.Hour, Transport: rt})
	ctx, cancel := context.WithCancel(context.Background())
	errc := make(chan error, 1)
	go func() { _, err := r.Lookup(ctx, geoPub1); errc <- err }()
	<-started
	cancel()
	if err := <-errc; !errors.Is(err, context.Canceled) {
		t.Fatalf("err %v", err)
	}
	close(release) // the lookup itself continues for the cache; Close (cleanup) waits for it
}

func TestGeoIPConcurrentLookupsShareOneRequest(t *testing.T) {
	gate := make(chan struct{})
	srv := newGeoServer(t, func(w http.ResponseWriter, _ *http.Request) {
		<-gate
		_, _ = w.Write([]byte(`{"country":"Italy"}`))
	})
	r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/{ip}", CacheTTL: time.Hour})
	const n = 16
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := r.Lookup(context.Background(), geoPub1)
			errs <- err
		}()
	}
	for srv.hits.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	close(gate)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if srv.hits.Load() != 1 {
		t.Fatalf("service hit %d times for %d concurrent lookups, want 1", srv.hits.Load(), n)
	}
}

func TestGeoIPPrefetchFillsTheCacheWithoutBlocking(t *testing.T) {
	gate := make(chan struct{})
	srv := newGeoServer(t, func(w http.ResponseWriter, _ *http.Request) {
		<-gate
		_, _ = w.Write([]byte(`{"country":"Italy"}`))
	})
	r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/{ip}", CacheTTL: time.Hour})
	r.Prefetch(geoPub1) // returns while the service is still holding the answer back
	if _, ok := r.Peek(geoPub1); ok {
		t.Fatal("peek hit before the service answered")
	}
	close(gate)
	// Lookup joins the running request (or reads the cache): no second request either way.
	if _, err := r.Lookup(context.Background(), geoPub1); err != nil {
		t.Fatal(err)
	}
	if geo, ok := r.Peek(geoPub1); !ok || geo["country"] != "Italy" {
		t.Fatalf("peek %v %v", geo, ok)
	}
	if srv.hits.Load() != 1 {
		t.Fatalf("hits %d", srv.hits.Load())
	}
}

func TestGeoIPBoundsConcurrentRequests(t *testing.T) {
	release := make(chan struct{})
	started := make(chan struct{}, 8)
	rt := geoRoundTrip(func(r *http.Request) (*http.Response, error) {
		started <- struct{}{}
		select {
		case <-release:
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
		return nil, errors.New("closed")
	})
	r := newGeoResolver(t, Config{URLTemplate: "http://geo.invalid/{ip}", CacheTTL: time.Hour, MaxInflight: 1, Transport: rt})
	r.Prefetch(geoPub1)
	<-started
	r.Prefetch(geoPub2) // over the limit: dropped, not queued
	if _, err := r.Lookup(context.Background(), geoPub3); !errors.Is(err, ErrBusy) {
		t.Fatalf("err %v, want ErrBusy", err)
	}
	if got := r.Stats().Dropped; got != 2 {
		t.Fatalf("dropped %d, want 2", got)
	}
	close(release)
}

func TestGeoIPCloseCancelsRequestsInFlight(t *testing.T) {
	started := make(chan struct{}, 1)
	rt := geoRoundTrip(func(r *http.Request) (*http.Response, error) {
		started <- struct{}{}
		<-r.Context().Done()
		return nil, r.Context().Err()
	})
	r, err := New(context.Background(), Config{URLTemplate: "http://geo.invalid/{ip}", CacheTTL: time.Hour, Timeout: time.Hour, Transport: rt})
	if err != nil {
		t.Fatal(err)
	}
	r.Prefetch(geoPub1)
	<-started
	r.Close() // returns only when the lookup goroutine ended (goleak checks the rest)
	r.Close() // idempotent
	if _, err := r.Lookup(context.Background(), geoPub2); !errors.Is(err, ErrClosed) {
		t.Fatalf("after Close: %v", err)
	}
	r.Prefetch(geoPub2) // must not start a goroutine
	if _, ok := r.Peek(geoPub1); ok {
		t.Fatal("a cancelled lookup was cached")
	}
}

func TestGeoIPParentContextEndsTheResolver(t *testing.T) {
	started := make(chan struct{}, 1)
	rt := geoRoundTrip(func(r *http.Request) (*http.Response, error) {
		started <- struct{}{}
		<-r.Context().Done()
		return nil, r.Context().Err()
	})
	ctx, cancel := context.WithCancel(context.Background())
	r, err := New(ctx, Config{URLTemplate: "http://geo.invalid/{ip}", CacheTTL: time.Hour, Timeout: time.Hour, Transport: rt})
	if err != nil {
		t.Fatal(err)
	}
	r.Prefetch(geoPub1)
	<-started
	cancel()
	r.Close()
}

func TestGeoIPNeverLogsTheURL(t *testing.T) {
	var buf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	for _, mode := range []string{"status", "network"} {
		t.Run(mode, func(t *testing.T) {
			buf.Reset()
			cfg := Config{CacheTTL: time.Hour, Logger: logger}
			if mode == "status" {
				srv := newGeoServer(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) })
				cfg.URLTemplate = srv.srv.URL + "/{ip}?token=SUPERSECRETKEY"
			} else {
				cfg.URLTemplate = "http://geo.invalid/{ip}?token=SUPERSECRETKEY"
				cfg.Transport = geoRoundTrip(func(r *http.Request) (*http.Response, error) {
					return nil, fmt.Errorf("Get %q: boom", r.URL.String()) // what net/http does: the URL in the text
				})
			}
			r := newGeoResolver(t, cfg)
			_, _ = r.Lookup(context.Background(), geoPub1)
			if !strings.Contains(buf.String(), "lookup failed") {
				t.Fatalf("the failure is not logged: %q", buf.String())
			}
			if strings.Contains(buf.String(), "SUPERSECRETKEY") || strings.Contains(buf.String(), "8.8.8.8") {
				t.Fatalf("log leaks the URL or the address: %s", buf.String())
			}
		})
	}
}

func TestGeoIPDialControl(t *testing.T) {
	for _, tc := range []struct {
		network, addr string
		ok            bool
	}{
		{"tcp4", "93.184.216.34:443", true},
		{"tcp4", "127.0.0.1:8080", true}, // a geo service next to the server is the operator's choice
		{"tcp4", "10.0.0.5:80", true},
		{"tcp6", "[2606:4700::1]:443", true},
		{"tcp4", "169.254.169.254:80", false},
		{"tcp4", "100.100.100.200:80", false},
		{"tcp6", "[fe80::1]:80", false},
		{"tcp6", "[::ffff:169.254.169.254]:80", false},
		{"tcp4", "0.0.0.0:80", false},
		{"tcp4", "224.0.0.1:80", false},
		{"unix", "/tmp/x", false},
		{"tcp4", "not-an-address", false},
	} {
		err := dialControl(context.Background(), tc.network, tc.addr, nil)
		if (err == nil) != tc.ok {
			t.Errorf("%s %s: err=%v, want ok=%v", tc.network, tc.addr, err, tc.ok)
		}
	}
}

func TestGeoIPRacesAreClean(t *testing.T) {
	clk := newGeoClock()
	srv := newGeoServer(t, nil)
	r := newGeoResolver(t, Config{URLTemplate: srv.srv.URL + "/{ip}", CacheTTL: time.Minute, MaxEntries: 4, Clock: clk})
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range 50 {
				a := netip.AddrFrom4([4]byte{8, 8, byte(j % 7), byte(i)})
				switch j % 4 {
				case 0:
					_, _ = r.Lookup(context.Background(), a)
				case 1:
					r.Prefetch(a)
				case 2:
					r.Peek(a)
				default:
					clk.Advance(time.Second)
					_ = r.Stats()
				}
			}
		}()
	}
	wg.Wait()
}
