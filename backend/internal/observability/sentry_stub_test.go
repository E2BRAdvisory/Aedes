//go:build !sentry

package observability

import (
	"errors"
	"log/slog"
	"testing"
)

func TestSentryStub(t *testing.T) {
	s, err := NewSentry(SentryOptions{DSN: "https://k@o.example.com/1"})
	if !errors.Is(err, ErrSentryNotBuilt) || SentryBuilt {
		t.Fatalf("stub: %v", err)
	}
	h := slog.Default().Handler()
	if s.Wrap(h) != h || !s.Close(0) {
		t.Fatal("stub must be inert")
	}
}
