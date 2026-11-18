package middleware

import (
	"log/slog"
	"net/http"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

// maxLoggedPath bounds the path attribute: a hostile client controls it.
const maxLoggedPath = 256

// logPath is the request path without the query string (queries carry connect
// tickets, [01] 4.7), cut to maxLoggedPath bytes.
func logPath(r *http.Request, o logOptions) string {
	p := r.URL.Path
	if o.redact != nil {
		p = o.redact(p)
	}
	if len(p) > maxLoggedPath {
		p = p[:maxLoggedPath]
	}
	return p
}

// AccessLog writes one line per request, when the handler returns (or aborts):
// the standard attributes of [01] 6.2 as explicit attributes (request_id,
// remote_ip, duration_ms) plus method, path (no query), status and response
// bytes. The *http.Request is never logged as a whole. Health probes are debug whatever
// they answer (a 503 from /readyz is an answer, not a fault per probe); a 5xx elsewhere, or
// a probe that panicked, is an error; everything else is info. logger must be the
// redacting logger of internal/logging (it anonymises remote_ip when
// log.anonymize_ip is set).
//
// AccessLog goes inside RequestID and RealIP (it reads their context values)
// and outside Recover.
func AccessLog(logger *slog.Logger, opts ...LogOption) func(http.Handler) http.Handler {
	if logger == nil {
		logger = slog.Default()
	}
	lo := newLogOptions(opts)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			rw := wrap(w)
			ctx := r.Context()
			completed := false
			defer func() {
				status := rw.status
				switch {
				case !completed && status == 0:
					status = http.StatusInternalServerError // aborted by a panic before any header
				case status == 0:
					status = http.StatusOK // the handler wrote nothing: net/http answers 200
				}
				level := slog.LevelInfo
				switch {
				case isProbe(r.URL.Path) && completed:
					level = slog.LevelDebug // a not-ready /readyz (503) is an answer, not a server fault
				case rw.expected && completed:
					level = slog.LevelInfo // deliberate 5xx (maintenance): not a fault
				case status >= 500:
					level = slog.LevelError
				case isProbe(r.URL.Path):
					level = slog.LevelDebug
				}
				logger.LogAttrs(ctx, level, "http request",
					slog.String(logging.KeyRequestID, logging.RequestID(ctx)),
					slog.String(logging.KeyRemoteIP, logging.RemoteIP(ctx)),
					slog.String("method", r.Method),
					slog.String("path", logPath(r, lo)),
					slog.Int("status", status),
					slog.Int64("bytes", rw.bytes),
					logging.DurationMS(time.Since(start)),
					slog.Bool("aborted", !completed),
				)
			}()
			next.ServeHTTP(rw, r)
			completed = true
		})
	}
}

func isProbe(path string) bool { return path == "/healthz" || path == "/readyz" }
