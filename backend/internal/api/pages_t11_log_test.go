package api

import (
	"bytes"
	"log/slog"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

type t11Logger struct {
	l   *slog.Logger
	buf *bytes.Buffer
}

func newT11Logger(t *testing.T) t11Logger {
	t.Helper()
	b := &bytes.Buffer{}
	return t11Logger{l: logging.New(config.LogConfig{Level: "debug", Format: "json"}, b), buf: b}
}
