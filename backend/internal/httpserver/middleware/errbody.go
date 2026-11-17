package middleware

import (
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// errorBody is the flat REST error body of [01] 6.1 / [04] `Error`:
// {code, message, requestId}. It is the same shape as api.RESTError (which
// adds details and the legacy mirror); httpserver cannot import api, so the
// middleware that answers on its own (recover, ipallow, ratelimit) writes it
// through WriteError. A root-level test keeps the two shapes identical.
type errorBody struct {
	Code      protocol.ErrorCode `json:"code"`
	Message   string             `json:"message"`
	Details   map[string]any     `json:"details,omitempty"`
	RequestID string             `json:"requestId"`
	Error     string             `json:"error,omitempty"` // deprecated mirror, legacy routes only
}

// ErrorOption customises WriteError.
type ErrorOption func(*errorOptions)

type errorOptions struct{ retryAfter time.Duration }

// WithRetryAfter sets Retry-After (whole seconds, rounded up) and details.retryAfterMs,
// like api.WithRetryAfter. Non-positive durations are ignored.
func WithRetryAfter(d time.Duration) ErrorOption {
	return func(o *errorOptions) {
		if d > 0 {
			o.retryAfter = d
		}
	}
}

// WriteError answers with the flat error body, status and a registry code.
// The message must be fixed English text, never an internal error message. The
// request id comes from the context (set by RequestID); it is also repeated in
// the X-Request-Id header by that middleware. Headers already set on w (for
// instance Retry-After) are kept. The caller must not have written the header yet.
func WriteError(w http.ResponseWriter, r *http.Request, status int, code protocol.ErrorCode, message string, opts ...ErrorOption) {
	var o errorOptions
	for _, f := range opts {
		f(&o)
	}
	eb := errorBody{Code: code, Message: message, RequestID: logging.RequestID(r.Context())}
	if o.retryAfter > 0 { // same as api.WithRetryAfter
		ms := max(o.retryAfter.Milliseconds(), 1)
		eb.Details = map[string]any{"retryAfterMs": ms}
		w.Header().Set("Retry-After", strconv.FormatInt((ms+999)/1000, 10))
	}
	if logging.IsLegacyAPIPath(r.URL.Path) {
		eb.Error = message // [04] LegacyError: required on /api/v1/{stats,token,meetings,meeting,join,activeRooms}
	}
	body, err := json.Marshal(eb)
	if err != nil { // cannot happen for three strings; keep the response well-formed anyway
		body = []byte(`{"code":"internal","message":"internal error","requestId":""}`)
		status = http.StatusInternalServerError
	}
	h := w.Header()
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	if status == http.StatusUnauthorized && h.Get("WWW-Authenticate") == "" {
		h.Set("WWW-Authenticate", "Bearer")
	}
	w.WriteHeader(status)
	_, _ = w.Write(append(body, '\n')) // a failed write means the client is gone
}
