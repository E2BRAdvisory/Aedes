package observability

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// unmatchedRoute is the route label of requests that matched no registered pattern
// (the SPA catch-all, 404s, scanners): one series, whatever the path.
const unmatchedRoute = "unmatched"

// statusWriter records the status and passes Flush/Hijack through (WebSocket upgrades, SSE).
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 && (code >= 200 || code == http.StatusSwitchingProtocols) {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

// Unwrap lets http.ResponseController reach the underlying writer.
func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *statusWriter) Flush() { _ = http.NewResponseController(w.ResponseWriter).Flush() }

func (w *statusWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	c, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil && w.status == 0 {
		w.status = http.StatusSwitchingProtocols
	}
	return c, rw, err //nolint:wrapcheck // transparent pass-through of http.Hijacker
}

// HTTPMiddleware records aedes_http_requests_total and aedes_http_request_seconds by route
// PATTERN and status code. It must wrap the chi router from outside: it installs the chi
// route context, which the router then reuses, so that the matched pattern can be read once
// the request is done. A handler that panics is counted as 500 (Recover sits outside or inside;
// the panic is re-raised).
func (m *Metrics) HTTPMiddleware() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			rctx := chi.NewRouteContext()
			r = r.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, rctx))
			sw := &statusWriter{ResponseWriter: w}
			done := false
			defer func() {
				status := sw.status
				if !done && status == 0 {
					status = http.StatusInternalServerError
				} else if status == 0 {
					status = http.StatusOK
				}
				route := rctx.RoutePattern()
				if route == "" {
					route = unmatchedRoute
				}
				m.HTTPObserve(route, status, time.Since(start))
			}()
			next.ServeHTTP(sw, r)
			done = true
		})
	}
}

// Handler serves the Prometheus text format from the private registry. With a token set
// the request needs `Authorization: Bearer <token>`, compared in constant time; an unset
// token means no bearer check (config validation requires one on the main listener or a
// non-loopback address). The IP allow-list is the global middleware of the server (or the
// wrappers given to Serve).
func (m *Metrics) Handler(token config.Secret) http.Handler {
	inner := promhttp.HandlerFor(m.reg, promhttp.HandlerOpts{ErrorHandling: promhttp.ContinueOnError})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if token.IsSet() && !token.Equal(bearer(r)) {
			h := w.Header()
			h.Set("WWW-Authenticate", "Bearer")
			h.Set("Content-Type", "application/json; charset=utf-8")
			h.Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]string{"code": "auth.unauthorized", "message": "A valid bearer token is required."})
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		inner.ServeHTTP(w, r)
	})
}

// bearer returns the token of an "Authorization: Bearer x" header, or "".
func bearer(r *http.Request) string {
	const p = "bearer "
	h := r.Header.Get("Authorization")
	if len(h) > len(p) && strings.EqualFold(h[:len(p)], p) {
		return strings.TrimSpace(h[len(p):])
	}
	return ""
}

// Serve runs /metrics on its own listener (observability.metrics.listen) until ctx is
// done, then shuts the server down. wrap are middleware (IP allow-list, request id), outermost
// first. The only route is /metrics; everything else is 404. It returns nil on a clean stop.
func (m *Metrics) Serve(ctx context.Context, addr string, token config.Secret, logger *slog.Logger, wrap ...func(http.Handler) http.Handler) error {
	ln, err := (&net.ListenConfig{}).Listen(ctx, "tcp", addr)
	if err != nil {
		return err //nolint:wrapcheck // caller logs it
	}
	return m.ServeListener(ctx, ln, token, logger, wrap...)
}

// ServeListener is Serve on a listener the caller has already bound (so that a busy port is
// found before anything else is served). It closes ln.
func (m *Metrics) ServeListener(ctx context.Context, ln net.Listener, token config.Secret, logger *slog.Logger, wrap ...func(http.Handler) http.Handler) error {
	mux := http.NewServeMux()
	mux.Handle("/metrics", m.Handler(token))
	var h http.Handler = mux
	for i := len(wrap) - 1; i >= 0; i-- {
		h = wrap[i](h)
	}
	srv := &http.Server{
		Handler:           h,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
		BaseContext:       func(net.Listener) context.Context { return context.WithoutCancel(ctx) },
	}
	errc := make(chan error, 1)
	go func() { errc <- srv.Serve(ln) }()
	select {
	case err := <-errc:
		return err //nolint:wrapcheck // caller logs it
	case <-ctx.Done():
	}
	sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if err := srv.Shutdown(sctx); err != nil {
		if logger != nil {
			logger.Warn("metrics listener shutdown", slog.String("err", err.Error()))
		}
		_ = srv.Close()
	}
	if err := <-errc; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err //nolint:wrapcheck // caller logs it
	}
	return nil
}
