package middleware

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"runtime/debug"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// handlerStateHeaders are removed from the response before the 500: they belong
// to the body, caching or session state of the handler that failed. Vary stays.
var handlerStateHeaders = []string{
	"Set-Cookie", "Content-Type", "Content-Length", "Content-Encoding", "Content-Range",
	"Content-Disposition", "Content-Language", "Location", "ETag", "Last-Modified",
	"Cache-Control", "Expires", "Trailer", "Refresh",
}

// internalMessage is the fixed message of every 500 produced by the server:
// panic values and error texts never reach the client.
const internalMessage = "internal error"

// Recover turns a panic in a handler into a 500 flat JSON body
// {code:"internal", message, requestId}. The panic value and the stack go to
// logger only (which must be the redacting logger of internal/logging); the
// client sees neither.
//
// If the response has already started (status line sent or the connection
// hijacked) there is nothing sensible left to write: a second WriteHeader would
// be ignored and extra bytes would corrupt the body. The handler is aborted with
// http.ErrAbortHandler instead, so that the connection (or the HTTP/2 stream) is
// closed and the client sees a truncated response, not a seemingly complete one.
// http.ErrAbortHandler panics are passed through untouched and not logged, as
// net/http expects.
//
// The 500 keeps the headers set so far (X-Request-Id, CSP, CORS and the other
// headers of the middleware inside or outside Recover) and drops only those that
// describe the body or state of the failed handler (handlerStateHeaders).
//
// On a legacy route the body also carries the deprecated `error` field.
//
// Recover must sit inside AccessLog so that the 500 is the status that is logged.
func Recover(logger *slog.Logger, opts ...LogOption) func(http.Handler) http.Handler {
	if logger == nil {
		logger = slog.Default()
	}
	lo := newLogOptions(opts)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			rw := wrap(w)
			ctx := r.Context()
			defer func() {
				rec := recover()
				if rec == nil {
					return
				}
				if err, ok := rec.(error); ok && errors.Is(err, http.ErrAbortHandler) {
					panic(rec)
				}
				started := rw.started()
				logger.LogAttrs(ctx, slog.LevelError, "panic in HTTP handler",
					slog.String(logging.KeyRequestID, logging.RequestID(ctx)),
					slog.String(logging.KeyRemoteIP, logging.RemoteIP(ctx)),
					slog.String("method", r.Method),
					slog.String("path", logPath(r, lo)),
					logging.ErrCode(protocol.CodeInternal),
					slog.Bool("response_started", started),
					slog.String("panic", fmt.Sprint(rec)),
					slog.String("stack", string(debug.Stack())),
				)
				if started {
					panic(http.ErrAbortHandler)
				}
				h := rw.Header()
				for _, k := range handlerStateHeaders {
					h.Del(k)
				}
				WriteError(rw, r, http.StatusInternalServerError, protocol.CodeInternal, internalMessage)
			}()
			next.ServeHTTP(rw, r)
		})
	}
}
