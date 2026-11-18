package observability

import (
	"errors"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// ErrSentryNotBuilt is returned by NewSentry in a binary built without the `sentry` tag.
var ErrSentryNotBuilt = errors.New("observability: this binary was built without the sentry tag")

// SentryFlushTimeout bounds the flush of pending events at shutdown.
const SentryFlushTimeout = 2 * time.Second

// SentryOptions configures NewSentry (P6-T11). The DSN carries the project key: it is a
// config.Secret and never reaches a log line or an error text.
type SentryOptions struct {
	// DSN is observability.sentry.dsn.
	DSN config.Secret
	// Environment is observability.sentry.environment ("production" when empty).
	Environment string
	// Release defaults to "aedes@" + buildinfo.Version.
	Release string
	// TracesSampleRate is observability.sentry.traces_sample_rate (0..1).
	TracesSampleRate float64
}
