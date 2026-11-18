package webhook

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// t23 prefix: helpers of the P2-T23 tests (P2-T24 tests live in the same package).

var t23Epoch = time.Date(2026, 11, 16, 10, 0, 0, 0, time.UTC)

// t23Clock is a fake Clock: After never fires by itself, Advance does.
type t23Clock struct {
	mu     sync.Mutex
	now    time.Time
	timers []t23Timer
	delays []time.Duration // every After(d) ever requested
}

type t23Timer struct {
	at time.Time
	ch chan time.Time
}

func newT23Clock() *t23Clock { return &t23Clock{now: t23Epoch} }

func (c *t23Clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *t23Clock) After(d time.Duration) <-chan time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	ch := make(chan time.Time, 1)
	c.delays = append(c.delays, d)
	c.timers = append(c.timers, t23Timer{at: c.now.Add(d), ch: ch})
	return ch
}

// Advance moves the clock and fires every timer that is due.
func (c *t23Clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
	kept := c.timers[:0]
	for _, t := range c.timers {
		if !t.at.After(c.now) {
			t.ch <- c.now
			continue
		}
		kept = append(kept, t)
	}
	c.timers = kept
}

func (c *t23Clock) waiters() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.timers)
}

func (c *t23Clock) requested() []time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]time.Duration(nil), c.delays...)
}

// t23Metrics counts outcomes.
type t23Metrics struct {
	mu    sync.Mutex
	count map[string]int
	depth int
}

func (m *t23Metrics) WebhookDelivery(event, outcome string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.count == nil {
		m.count = map[string]int{}
	}
	m.count[outcome]++
	m.count[event+"/"+outcome]++
}

func (m *t23Metrics) SetWebhookQueueDepth(n int) {
	m.mu.Lock()
	m.depth = n
	m.mu.Unlock()
}

func (m *t23Metrics) get(k string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.count[k]
}

// t23Req is a request the receiver saw.
type t23Req struct {
	header http.Header
	body   []byte
}

// t23Receiver is a scripted webhook receiver.
type t23Receiver struct {
	srv    *httptest.Server
	mu     sync.Mutex
	reqs   []t23Req
	script func(n int, w http.ResponseWriter, r *http.Request)
}

func newT23Receiver(t *testing.T, script func(n int, w http.ResponseWriter, r *http.Request)) *t23Receiver {
	t.Helper()
	rc := &t23Receiver{script: script}
	rc.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		rc.mu.Lock()
		rc.reqs = append(rc.reqs, t23Req{header: r.Header.Clone(), body: body})
		n := len(rc.reqs)
		rc.mu.Unlock()
		if rc.script != nil {
			rc.script(n, w, r)
		}
	}))
	t.Cleanup(rc.srv.Close)
	return rc
}

func (rc *t23Receiver) count() int {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return len(rc.reqs)
}

func (rc *t23Receiver) all() []t23Req {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return append([]t23Req(nil), rc.reqs...)
}

func t23WaitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func (rc *t23Receiver) waitCount(t *testing.T, n int) {
	t.Helper()
	t23WaitFor(t, "receiver requests", func() bool { return rc.count() >= n })
}

var t23Secret = config.Secret("t23-webhook-secret-0123456789abcdef")

// t23New starts a dispatcher against url with a fake clock, a fixed jitter (factor 1.0) and one
// worker; mod adjusts the config.
func t23New(t *testing.T, url string, mod func(*Config)) (*Dispatcher, *t23Clock, *t23Metrics) {
	t.Helper()
	clk, met := newT23Clock(), &t23Metrics{}
	cfg := Config{
		URL: url, Secrets: []config.Secret{t23Secret}, Events: AllEvents(), Workers: 1,
		AllowPrivate: true, Clock: clk, Rand: func() float64 { return 0.5 }, Metrics: met,
	}
	if mod != nil {
		mod(&cfg)
	}
	ctx, cancel := context.WithCancel(context.Background())
	d, err := New(ctx, cfg)
	if err != nil {
		cancel()
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { d.Close(); cancel() })
	return d, clk, met
}

func t23Join(id string) JoinData {
	return JoinData{Timestamp: FormatTime(t23Epoch), RoomID: "room-1", Channel: "room-1", PeerID: id, PeerName: "Alice"}
}

// t23Resolver adapts a function to the resolver interface.
type t23Resolver func(host string) ([]netip.Addr, error)

func (f t23Resolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	return f(host)
}

func newT23Logger(w io.Writer) *slog.Logger {
	return slog.New(slog.NewTextHandler(w, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

// t23Reference is HMAC-SHA256 hex computed with the standard library, apart from Sign.
func t23Reference(key, msg string) string {
	m := hmac.New(sha256.New, []byte(key))
	_, _ = m.Write([]byte(msg))
	return hex.EncodeToString(m.Sum(nil))
}

// t23LockedBuffer is a log sink safe for a logger and a reader on different goroutines.
type t23LockedBuffer struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *t23LockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *t23LockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}
