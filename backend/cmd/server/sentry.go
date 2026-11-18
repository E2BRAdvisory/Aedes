package main

import (
	"log/slog"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/observability"
)

// setupSentry connects error reporting to the logger when observability.sentry.enabled (P6-T11):
// it returns the logger that also reports Error-level records (scrubbed) and the closer that
// flushes pending events, with a timeout, at shutdown. A binary built without the `sentry` tag, or
// a rejected configuration, is logged and leaves the logger as it was: no crash, no effect.
func setupSentry(cfg *config.Config, logger *slog.Logger) (*slog.Logger, func()) {
	s := cfg.Observability.Sentry
	if !s.Enabled {
		return logger, func() {}
	}
	if !observability.SentryBuilt {
		logger.Warn("observability.sentry.enabled is set but this binary was built without the sentry tag: nothing is reported (build with -tags sentry)")
		return logger, func() {}
	}
	rep, err := observability.NewSentry(observability.SentryOptions{
		DSN: s.DSN, Environment: s.Environment, TracesSampleRate: s.TracesSampleRate,
	})
	if err != nil {
		logger.Error("sentry disabled: " + err.Error()) // the error text never quotes the DSN
		return logger, func() {}
	}
	logger.Info("sentry error reporting enabled", slog.String("environment", s.Environment))
	return slog.New(rep.Wrap(logger.Handler())), func() {
		if !rep.Close(observability.SentryFlushTimeout) {
			logger.Warn("sentry: pending events were not delivered before the flush timeout")
		}
	}
}
