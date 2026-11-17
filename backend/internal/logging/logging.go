// Package logging builds the process logger: log/slog with a JSON or text
// backend, always wrapped in a RedactHandler so that secrets, tokens, SDP and
// credentials embedded in URLs never reach a sink ([01] 4.7, 6.2).
//
// The package imports only internal/config ([01] 2.5). The standard attribute
// keys and the context helpers used by the HTTP and WebSocket plumbing live in
// attrs.go; the pure anonymisation helpers in anonymize.go.
package logging

import (
	"io"
	"log/slog"
	"strings"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// New returns the process logger writing to w. The format (json|text) and the
// level come from cfg; an unknown value falls back to json / info, because
// config validation has already rejected it and a logger must never fail to
// build. Every record goes through a RedactHandler configured from cfg
// (anonymize_ip, hash_room_ids) and by opts.
func New(cfg config.LogConfig, w io.Writer, opts ...Option) *slog.Logger {
	return slog.New(NewHandler(cfg, w, opts...))
}

// Option adjusts the handler built by New and NewHandler beyond what the
// config file expresses.
type Option func(*RedactOptions)

// WithRoomHashKey makes log.hash_room_ids an HMAC-SHA256 under key (the process
// key of [03] 3 room_hash, provided by the server wiring) instead of a plain
// SHA-256. An empty key keeps the plain hash.
func WithRoomHashKey(key []byte) Option {
	return func(o *RedactOptions) { o.RoomHashKey = append(SecretKey(nil), key...) }
}

// NewHandler is New without the *slog.Logger wrapper: the redacting handler
// over the JSON or text backend selected by cfg.
func NewHandler(cfg config.LogConfig, w io.Writer, opts ...Option) slog.Handler {
	ho := &slog.HandlerOptions{Level: ParseLevel(cfg.Level)}
	var base slog.Handler
	if strings.EqualFold(strings.TrimSpace(cfg.Format), "text") {
		base = slog.NewTextHandler(w, ho)
	} else {
		base = slog.NewJSONHandler(w, ho)
	}
	ro := RedactOptions{AnonymizeIP: cfg.AnonymizeIP, HashRoomIDs: cfg.HashRoomIDs}
	for _, o := range opts {
		o(&ro)
	}
	return NewRedactHandler(base, ro)
}

// ParseLevel maps the config level names (debug, info, warn, error;
// case-insensitive) to a slog.Level. Anything else is info.
func ParseLevel(s string) slog.Level {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "debug":
		return slog.LevelDebug
	case "warn", "warning":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}
