//go:build !sentry

package observability

import (
	"log/slog"
	"time"
)

// SentryBuilt reports whether this binary contains the Sentry reporter (`-tags sentry`).
const SentryBuilt = false

// Sentry is the (absent) error reporter: the default binary has none. Every method is nil-safe.
type Sentry struct{}

// NewSentry always fails with ErrSentryNotBuilt.
func NewSentry(SentryOptions) (*Sentry, error) { return nil, ErrSentryNotBuilt }

// Wrap returns next unchanged.
func (*Sentry) Wrap(next slog.Handler) slog.Handler { return next }

// Close does nothing.
func (*Sentry) Close(time.Duration) bool { return true }
