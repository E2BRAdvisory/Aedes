package ai

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// W14c: the four counters around the requests (EventMetrics) are fed by the client, the SSRF guard, BYOK and the
// models cache. Names carry the w14c prefix.

type w14cEvents struct {
	mu   sync.Mutex
	seen map[string]int
}

func newW14cEvents() *w14cEvents { return &w14cEvents{seen: map[string]int{}} }

func (e *w14cEvents) add(k string) {
	e.mu.Lock()
	e.seen[k]++
	e.mu.Unlock()
}

func (e *w14cEvents) AIUpstreamError(provider, class string) {
	e.add("upstream:" + provider + ":" + class)
}
func (e *w14cEvents) AISSRFBlocked(reason string)  { e.add("ssrf:" + reason) }
func (e *w14cEvents) AIModelsCache(result string)  { e.add("cache:" + result) }
func (e *w14cEvents) AIConfigReload(result string) { e.add("reload:" + result) }

func (e *w14cEvents) get(k string) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.seen[k]
}

func (e *w14cEvents) total() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	n := 0
	for _, v := range e.seen {
		n += v
	}
	return n
}

var _ EventMetrics = (*w14cEvents)(nil)

func TestW14cUpstreamClass(t *testing.T) {
	cases := []struct {
		name string
		ue   *UpstreamError
		want string
	}{
		{"nil", nil, ""},
		{"500", &UpstreamError{Status: 500, Code: protocol.CodeAIUpstreamUnavailable}, Class5xx},
		{"503", &UpstreamError{Status: 503, Code: protocol.CodeAIUpstreamUnavailable}, Class5xx},
		{"404", &UpstreamError{Status: 404, Code: protocol.CodeAIUpstreamRejected}, Class4xx},
		{"401", &UpstreamError{Status: 401, Code: protocol.CodeAIUpstreamUnauthorized}, Class4xx},
		{"429", &UpstreamError{Status: 429, Code: protocol.CodeAIUpstreamRateLimited}, Class4xx},
		{"413", &UpstreamError{Status: 413, Code: protocol.CodeAPIPayloadTooLarge}, Class4xx},
		{"dial failure", &UpstreamError{Code: protocol.CodeAIUpstreamUnavailable, Reason: ReasonRefused}, ClassNet},
		{"header timeout", &UpstreamError{Code: protocol.CodeAIUpstreamTimeout, Reason: ReasonHeader}, ClassTimeout},
		{"redirect", &UpstreamError{Status: 302, Code: protocol.CodeAIUpstreamRedirect}, ClassRedirect},
		{"redirect refused, no status", &UpstreamError{Code: protocol.CodeAIUpstreamRedirect}, ClassRedirect},
		{"too large", &UpstreamError{Status: 200, Code: protocol.CodeAIUpstreamResponseTooLarge}, ClassTooLarge},
		{"guard refused the destination", &UpstreamError{Code: protocol.CodeAIBYOKURLRejected, Reason: ReasonSSRF}, ClassSSRF},
		{"200 that is not a completion: no class", &UpstreamError{Status: 200, Code: protocol.CodeAIUpstreamBadResponse}, ""},
	}
	for _, tc := range cases {
		if got := UpstreamClass(tc.ue); got != tc.want {
			t.Errorf("%s: class = %q, want %q", tc.name, got, tc.want)
		}
	}
}

// Every class of the closed set is counted once per call (not per retry), under the id of the client; a success, a
// cancelled call and an answer with no class count nothing.
func TestW14cClientCountsUpstreamErrors(t *testing.T) {
	cases := []struct {
		name  string
		step  aitest.Step
		mut   func(*ClientConfig)
		reqs  int // upstream requests made (retries included)
		class string
	}{
		{"5xx counted once, three attempts", aitest.Status(500, ""), nil, 3, Class5xx},
		{"4xx", aitest.Status(404, ""), nil, 1, Class4xx},
		{"redirect", aitest.Redirect(302, "http://elsewhere.invalid/"), nil, 1, ClassRedirect},
		{"too large", aitest.HugeBody(maxResponseBytesForTest), nil, 1, ClassTooLarge},
		{"timeout", aitest.Hang(), func(c *ClientConfig) { c.Timeout = 50 * time.Millisecond }, 3, ClassTimeout},
		{"success counts nothing", aitest.OK(), nil, 1, ""},
		{"malformed 200 has no class", aitest.MalformedJSON(), nil, 1, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := aitest.New(t)
			srv.Script(aitest.Chat, tc.step)
			ev := newW14cEvents()
			c, _, _ := t02aiNewClient(t, srv, func(cc *ClientConfig) {
				cc.Metrics = ev
				if tc.mut != nil {
					tc.mut(cc)
				}
			})
			resp, _ := c.Chat(context.Background(), t02aiChatReq(false))
			if resp != nil {
				_ = resp.Close()
			}
			if n := srv.Count(aitest.Chat); n != tc.reqs {
				t.Fatalf("upstream requests = %d, want %d", n, tc.reqs)
			}
			want := 0
			if tc.class != "" {
				want = 1
			}
			if got := ev.total(); got != want {
				t.Fatalf("events = %v, want %d", ev.seen, want)
			}
			if tc.class != "" && ev.get("upstream:p1:"+tc.class) != 1 {
				t.Fatalf("events = %v, want upstream:p1:%s once", ev.seen, tc.class)
			}
		})
	}
	t.Run("net", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr := ln.Addr().String()
		_ = ln.Close() // nothing listens there now
		srv := aitest.New(t)
		ev := newW14cEvents()
		c, _, _ := t02aiNewClient(t, srv, func(cc *ClientConfig) { cc.Metrics, cc.BaseURL = ev, "http://"+addr })
		if _, err := c.Chat(context.Background(), t02aiChatReq(false)); err == nil {
			t.Fatal("chat to a closed port succeeded")
		}
		if ev.get("upstream:p1:"+ClassNet) != 1 || ev.total() != 1 {
			t.Fatalf("events = %v", ev.seen)
		}
	})
	t.Run("a cancelled call is not an upstream verdict", func(t *testing.T) {
		srv := aitest.New(t)
		srv.Script(aitest.Chat, aitest.Hang())
		ev := newW14cEvents()
		c, _, _ := t02aiNewClient(t, srv, func(cc *ClientConfig) { cc.Metrics = ev })
		ctx, cancel := context.WithCancel(context.Background())
		go func() { time.Sleep(100 * time.Millisecond); cancel() }()
		if _, err := c.Chat(ctx, t02aiChatReq(false)); err == nil {
			t.Fatal("cancelled chat succeeded")
		}
		if ev.total() != 0 {
			t.Fatalf("events = %v", ev.seen)
		}
	})
}

// maxResponseBytesForTest is above the cap of a buffered answer.
const maxResponseBytesForTest = int(maxResponseBytes) + 1024

// A refused BYOK address is counted by its reason, once, where the policy refuses it.
func TestW14cBYOKCountsPolicyRefusals(t *testing.T) {
	cases := []struct {
		url    string
		reason string
	}{
		{"https://user@api.example/v1", RejectUserinfo},
		{"ftp://api.example/v1", RejectScheme},
		{"https://api.example:99/v1", RejectPort},
		{"https://api.example/v1?key=1", RejectMalformed},
	}
	for _, tc := range cases {
		t.Run(tc.reason, func(t *testing.T) {
			ev := newW14cEvents()
			b := NewBYOK(func() config.BYOKConfig { return t05aiEnabled() }, WithBYOKMetrics(ev))
			h := http.Header{}
			h.Set(HeaderBYOKBaseURL, tc.url)
			_, err := b.Consume(h)
			var be *BYOKError
			if !errors.As(err, &be) || be.Code != protocol.CodeAIBYOKURLRejected || be.Reason != tc.reason {
				t.Fatalf("Consume = %v, want a refusal for %q", err, tc.reason)
			}
			if ev.get("ssrf:"+tc.reason) != 1 || ev.total() != 1 {
				t.Fatalf("events = %v", ev.seen)
			}
		})
	}
	t.Run("accepted and disabled count nothing", func(t *testing.T) {
		ev := newW14cEvents()
		b := NewBYOK(func() config.BYOKConfig { return t05aiEnabled() }, WithBYOKMetrics(ev))
		h := http.Header{}
		h.Set(HeaderBYOKBaseURL, "https://llm.example/v1")
		if _, err := b.Consume(h); err != nil {
			t.Fatal(err)
		}
		off := NewBYOK(func() config.BYOKConfig { return config.BYOKConfig{Enabled: new(false)} }, WithBYOKMetrics(ev))
		h.Set(HeaderBYOKBaseURL, "https://llm.example/v1")
		if _, err := off.Consume(h); err == nil {
			t.Fatal("BYOK off accepted a request")
		}
		if ev.total() != 0 {
			t.Fatalf("events = %v", ev.seen)
		}
	})
}

// The dial guard counts the destination it refuses (a public name that resolves to a private address) and the BYOK
// client counts the failure as an upstream error of class ssrf under the label byok.
func TestW14cGuardCountsDialRefusalsAndBYOKClientTheClass(t *testing.T) {
	srv := aitest.New(t) // listens on 127.0.0.1: a private address
	ev := newW14cEvents()
	b := NewBYOK(func() config.BYOKConfig { return config.BYOKConfig{Enabled: new(true), AllowHTTP: true} }, WithBYOKMetrics(ev),
		WithBYOKResolver(newT05aiResolver(map[string][][]netip.Addr{"sneaky.test": {t05aiAddrs("127.0.0.1")}})))
	t.Cleanup(b.Close)
	u, err := url.Parse("http://sneaky.test:" + portOf(t, srv.URL) + "/v1")
	if err != nil {
		t.Fatal(err)
	}
	c, err := b.NewClient(&BYOKCredentials{BaseURL: u})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	req := t02aiChatReq(false)
	req.Params.Model = "any-model" // a custom endpoint has no default model
	if _, err := c.Chat(context.Background(), req); err == nil {
		t.Fatal("chat to a private address succeeded")
	}
	if n := srv.Count(aitest.Chat); n != 0 {
		t.Fatalf("the upstream was contacted %d times", n)
	}
	if ev.get("ssrf:"+RejectPrivateAddress) != 1 || ev.get("upstream:byok:"+ClassSSRF) != 1 || ev.total() != 2 {
		t.Fatalf("events = %v", ev.seen)
	}
}

func portOf(t *testing.T, rawURL string) string {
	t.Helper()
	u, err := url.Parse(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	return u.Port()
}

// Every lookup of the models cache is counted by its result: miss (the caller waited for a fetch), hit (a fresh
// entry), stale (the last list served after a failed refresh) and error (nothing to serve).
func TestW14cModelCacheCountsEveryResult(t *testing.T) {
	var (
		mu   sync.Mutex
		now  = time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
		fail bool
	)
	clock := func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	advance := func(d time.Duration) { mu.Lock(); now = now.Add(d); mu.Unlock() }
	setFail := func(f bool) { mu.Lock(); fail = f; mu.Unlock() }
	fetch := func(context.Context) ([]Model, error) {
		mu.Lock()
		defer mu.Unlock()
		if fail {
			return nil, errors.New("upstream down")
		}
		return []Model{{ID: "m1"}}, nil
	}
	ev := newW14cEvents()
	mc := newModelCache(fetch, clock, nil, "p1")
	mc.events = ev
	t.Cleanup(mc.close)
	list := func(force bool) ModelList {
		t.Helper()
		l, err := mc.list(context.Background(), force)
		if err != nil {
			t.Fatalf("list: %v", err)
		}
		return l
	}
	check := func(step string, want map[string]int) {
		t.Helper()
		for _, k := range []string{"cache:" + CacheHit, "cache:" + CacheMiss, "cache:" + CacheStale, "cache:" + CacheError} {
			if got := ev.get(k); got != want[k] {
				t.Fatalf("%s: %s = %d, want %d (%v)", step, k, got, want[k], ev.seen)
			}
		}
	}
	list(false)
	check("first lookup fetches", map[string]int{"cache:miss": 1})
	list(false)
	check("second lookup is fresh", map[string]int{"cache:miss": 1, "cache:hit": 1})
	setFail(true)
	advance(modelsTTL + time.Second)
	if l := list(false); !l.Stale {
		t.Fatal("the refresh failed: the old list must be served as stale")
	}
	check("refresh fails, old list served", map[string]int{"cache:miss": 1, "cache:hit": 1, "cache:stale": 1})
	advance(modelsStaleMax + modelsNegativeTTL + time.Second)
	if _, err := mc.list(context.Background(), false); err == nil {
		t.Fatal("nothing to serve: want an error")
	}
	check("refresh fails, list too old", map[string]int{"cache:miss": 1, "cache:hit": 1, "cache:stale": 1, "cache:error": 1})
	// a cache with no counter is valid
	quiet := newModelCache(fetch, clock, nil, "p2")
	t.Cleanup(quiet.close)
	setFail(false)
	if _, err := quiet.list(context.Background(), false); err != nil {
		t.Fatal(err)
	}
}
