//go:build sentry

package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
)

// Wiring (tag sentry): an Error log record reaches the Sentry endpoint, scrubbed, and the flush
// at shutdown delivers it. The endpoint is a local test server, nothing leaves the machine.
func TestMainWiringSentry(t *testing.T) {
	var (
		mu   sync.Mutex
		body strings.Builder
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		body.Write(b)
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	dsn := "http://abc123@" + strings.TrimPrefix(srv.URL, "http://") + "/42"
	secret := randomSecret(t)
	cfg := "server:\n  listen: 127.0.0.1:0\n  public_url: http://127.0.0.1\n  shutdown_timeout: 3s\nlog:\n  level: info\n  format: text\nauth:\n  secret: " + secret +
		"\nobservability:\n  sentry:\n    enabled: true\n    dsn: " + dsn + "\n    environment: test\n"
	var log syncBuffer
	code := run(context.Background(), []string{"--config", writeConfig(t, cfg)}, nil, io.Discard, &log, hooks{
		PasswordCost: testBcryptCost, WebFS: fstest.MapFS{},
		AfterBuild: func() error { return errors.New("boom Bearer abcdefghijklmnop1234 t=ticket-value-1234") },
	})
	if code != exitError {
		t.Fatalf("exit %d", code)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := body.Len()
		mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	mu.Lock()
	got := body.String()
	mu.Unlock()
	if !strings.Contains(got, "startup failed") || !strings.Contains(got, `"environment":"test"`) {
		t.Fatalf("event not received: %q", got)
	}
	if strings.Contains(got, "abcdefghijklmnop1234") || strings.Contains(got, "ticket-value-1234") {
		t.Fatalf("secret in the event: %s", got)
	}
	if strings.Contains(log.String(), "abc123@") {
		t.Fatal("DSN in the log")
	}
}

// In maintenance every request is a 503: none of them may become a Sentry event.
func TestMainWiringSentryMaintenanceNoEvents(t *testing.T) {
	var (
		mu sync.Mutex
		n  int
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		mu.Lock()
		n++
		mu.Unlock()
	}))
	defer srv.Close()
	dsn := "http://abc123@" + strings.TrimPrefix(srv.URL, "http://") + "/42"
	ts := startServerWith(t, func(listen, secret, _ string) string {
		return "server:\n  listen: " + listen + "\n  public_url: http://127.0.0.1\n  shutdown_timeout: 3s\n  maintenance: true\nauth:\n  secret: " + secret +
			"\nobservability:\n  sentry:\n    enabled: true\n    dsn: " + dsn + "\n"
	}, hooks{})
	for _, p := range []string{"/", "/demo", "/api/v1/stats", "/ws"} {
		if resp, _ := ts.get(p); resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("%s: %d", p, resp.StatusCode)
		}
	}
	ts.cancel()
	<-ts.done
	ts.done <- 0 // the cleanup of startServerWith waits for a value
	time.Sleep(200 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if n != 0 {
		t.Fatalf("%d requests reached Sentry", n)
	}
}
