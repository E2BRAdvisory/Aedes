//go:build !sentry

package main

import (
	"strings"
	"testing"
)

// Default binary: observability.sentry.enabled warns clearly and has no effect.
func TestMainWiringSentryNotBuilt(t *testing.T) {
	ts := startServerWith(t, func(listen, secret, _ string) string {
		return "server:\n  listen: " + listen + "\n  public_url: http://127.0.0.1\n  shutdown_timeout: 3s\nauth:\n  secret: " + secret +
			"\nobservability:\n  sentry:\n    enabled: true\n    dsn: https://abc123@o1.example.com/42\n"
	}, hooks{})
	if !strings.Contains(ts.log.String(), "built without the sentry tag") {
		t.Fatalf("no warning:\n%s", ts.log.String())
	}
	if strings.Contains(ts.log.String(), "abc123") {
		t.Fatal("DSN in the log")
	}
}
