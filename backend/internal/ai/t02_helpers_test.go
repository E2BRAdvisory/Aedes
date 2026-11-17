package ai

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// Canaries: values that must never come out of the client, whatever path it takes.
const (
	t02aiKey          = "sk-aedes-CANARY-4f3a9c1d7e2b"
	t02aiHeaderSecret = "hdrcanary-82ba17c9d0e4"
	t02aiPrompt       = "t02-prompt-canary-quarterly-numbers"
)

// t02aiClock is a RetryClock that never sleeps: it records the delays it was asked for.
type t02aiClock struct {
	mu     sync.Mutex
	now    time.Time
	sleeps []time.Duration
	block  bool // Sleep waits for the context instead of returning at once
}

func newT02aiClock() *t02aiClock {
	return &t02aiClock{now: time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC)}
}

func (c *t02aiClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *t02aiClock) Sleep(ctx context.Context, d time.Duration) error {
	c.mu.Lock()
	c.sleeps = append(c.sleeps, d)
	block := c.block
	c.mu.Unlock()
	if block {
		<-ctx.Done()
	}
	return ctx.Err()
}

func (c *t02aiClock) Sleeps() []time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]time.Duration(nil), c.sleeps...)
}

// t02aiLog collects log lines. The handler is a plain JSON handler on purpose: it does not
// redact, so a secret in it is a bug of the code under test, not something the handler hides.
type t02aiLog struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *t02aiLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *t02aiLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

func t02aiLogger() (*slog.Logger, *t02aiLog) {
	l := &t02aiLog{}
	return slog.New(slog.NewJSONHandler(l, &slog.HandlerOptions{Level: slog.LevelDebug})), l
}

// t02aiNewClient returns a client for the fake with the canary key and a canary extra header,
// a recording clock and a fixed jitter of 0.5.
func t02aiNewClient(t *testing.T, srv *aitest.Server, mut ...func(*ClientConfig)) (*Client, *t02aiClock, *t02aiLog) {
	t.Helper()
	clock := newT02aiClock()
	logger, logs := t02aiLogger()
	cfg := ClientConfig{
		ID: "p1", BaseURL: srv.URL, APIKey: config.Secret(t02aiKey),
		ExtraHeaders: map[string]config.Secret{"X-Org-Token": config.Secret(t02aiHeaderSecret)},
		Timeout:      2 * time.Second, DefaultModel: "fake-model",
		Clock: clock, Jitter: func() float64 { return 0.5 }, Logger: logger,
	}
	for _, m := range mut {
		if m != nil {
			m(&cfg)
		}
	}
	c, err := NewClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c, clock, logs
}

func t02aiChatReq(stream bool) ChatRequest {
	return ChatRequest{
		Messages: []Message{{Role: "system", Content: "be brief"}, {Role: "user", Content: t02aiPrompt}},
		Stream:   stream,
		Meta:     RequestMeta{Capability: CapChat, RequestID: "req-123"},
	}
}

// t02aiNoLeak fails the test when goroutines outlive it. Register it FIRST in a test: the
// cleanups run last-in first-out, so it checks after everything else was closed.
func t02aiNoLeak(t *testing.T) {
	t.Helper()
	http.DefaultTransport.(*http.Transport).CloseIdleConnections()
	base := runtime.NumGoroutine()
	t.Cleanup(func() {
		deadline := time.Now().Add(5 * time.Second)
		for runtime.NumGoroutine() > base {
			if time.Now().After(deadline) {
				buf := make([]byte, 1<<16)
				buf = buf[:runtime.Stack(buf, true)]
				t.Fatalf("goroutines left after Close: %d, want at most %d\n%s", runtime.NumGoroutine(), base, buf)
			}
			time.Sleep(10 * time.Millisecond)
		}
	})
}

// t02aiRT is a RoundTripper from a function.
type t02aiRT func(*http.Request) (*http.Response, error)

func (f t02aiRT) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// t02aiAssertNoCanary fails when any canary shows up in text.
func t02aiAssertNoCanary(t *testing.T, what, text string) {
	t.Helper()
	for _, c := range []string{t02aiKey, t02aiHeaderSecret, "CANARY", "hdrcanary"} {
		if strings.Contains(text, c) {
			t.Errorf("%s leaks %q: %s", what, c, text)
		}
	}
}
