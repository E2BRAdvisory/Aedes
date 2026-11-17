// Package middleware holds the HTTP middleware of the control plane that do not
// depend on the REST handlers: request id, real client IP, panic recovery and
// the per-request access log. They are plain func(http.Handler) http.Handler
// values, composed by httpserver.New (and, for the route groups, by cmd/server).
//
// The per-request attributes travel in the context through internal/logging
// (WithRequestID, WithRemoteIP, FromContext), so that internal/api and
// internal/signaling read them without importing this package.
package middleware

import (
	"net/http"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

// HeaderRequestID is the request correlation header, read and echoed.
const HeaderRequestID = "X-Request-Id"

// RequestID puts a request id in the context (logging.WithRequestID) and in the
// X-Request-Id response header. An id supplied by the caller (a reverse proxy)
// is kept when it is a plain token of 8 to 64 characters of [A-Za-z0-9._-];
// anything else (log-injection material, a oversized or empty value) is replaced
// by a fresh UUIDv7. The header is set before the handler runs, so every
// response carries it, including the ones written by later middleware.
func RequestID() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id := r.Header.Get(HeaderRequestID)
			if !validRequestID(id) {
				id = NewRequestID()
			}
			w.Header().Set(HeaderRequestID, id)
			next.ServeHTTP(w, r.WithContext(logging.WithRequestID(r.Context(), id)))
		})
	}
}

const (
	requestIDMinLen = 8
	requestIDMaxLen = 64
)

func validRequestID(id string) bool {
	if len(id) < requestIDMinLen || len(id) > requestIDMaxLen {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		switch {
		case 'a' <= c && c <= 'z', 'A' <= c && c <= 'Z', '0' <= c && c <= '9', c == '.', c == '_', c == '-':
		default:
			return false
		}
	}
	return true
}

// NewRequestID returns a UUIDv7; it delegates to logging.NewID.
func NewRequestID() string { return logging.NewID() }
