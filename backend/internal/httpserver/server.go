// Package httpserver is the HTTP(S) listener of the control plane: an
// http.Server with the timeouts of [01] 3, the request plumbing every route
// needs (request id, real client IP, access log, panic recovery, trailing-slash
// normalisation) and a Shutdown that drains in-flight requests and then cuts
// what is left. It serves the handler it is given; the routes belong to
// internal/api, internal/signaling and internal/web, assembled by cmd/server.
//
// It imports only config, logging, protocol and its own middleware package
// ([01] 2.5).
package httpserver

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/httpserver/middleware"
)

// Server timeouts ([05] P1-T04). There is deliberately no http.Server ReadTimeout or
// WriteTimeout: the write one would cut the long-lived responses (SSE streams) and the
// read one the hijacked connections (WebSocket). Slow headers and idle keep-alives are
// bounded by the two below; a slow request body by BodyReadTimeout, applied per request
// by middleware.BodyReadDeadline (it only covers delivering the body and is lifted at its
// end, so it never ends a response).
const (
	ReadHeaderTimeout = 10 * time.Second
	IdleTimeout       = 120 * time.Second
	// BodyReadTimeout is how long a client has to send the body of a request. The JSON bodies
	// of the API are at most a few KiB (api.MaxJSONBodyBytes), so 15 s is generous.
	BodyReadTimeout = 15 * time.Second
	// MaxHeaderBytes bounds the request line and headers (the net/http default
	// is 1 MiB): far above any legitimate cookie or token, far below abuse.
	MaxHeaderBytes = 64 << 10
)

// Server is the process HTTP(S) server. Build it with New, run it with Serve or
// ListenAndServe (one scheme per listener: TLS when server.tls is set, plain
// HTTP otherwise) and stop it with Shutdown.
type Server struct {
	srv     *http.Server
	logger  *slog.Logger
	tls     config.TLSConfig
	initErr error

	// baseCancel cancels the context of every request (http.Server.BaseContext);
	// it is called when Shutdown has to give up waiting.
	baseCancel context.CancelFunc
}

// Option adjusts New.
type Option func(*options)

type options struct {
	mw          []func(http.Handler) http.Handler
	logOpt      []middleware.LogOption
	bodyTimeout time.Duration
}

// bodyDeadlineSkip exempts the AI routes (audio uploads answered with long SSE streams, matched
// by path segment: /api/v1/ai and below, not /api/v1/aix) and the WebSocket handshake (a GET to
// exactly /ws that asks for Upgrade: websocket). Nothing else is exempt, whatever its headers.
func bodyDeadlineSkip(r *http.Request) bool {
	p := r.URL.Path
	if p == "/api/v1/ai" || strings.HasPrefix(p, "/api/v1/ai/") {
		return true
	}
	return p == "/ws" && r.Method == http.MethodGet && headerHasToken(r.Header, "Upgrade", "websocket")
}

func headerHasToken(h http.Header, name, token string) bool {
	for _, v := range h.Values(name) {
		for _, t := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(t), token) {
				return true
			}
		}
	}
	return false
}

// WithBodyReadTimeout replaces BodyReadTimeout (tests); d <= 0 turns the deadline off.
func WithBodyReadTimeout(d time.Duration) Option {
	return func(o *options) { o.bodyTimeout = d }
}

// WithAccessLogPathRedactor sets the path redactor of the access log and of the
// panic log. When log.hash_room_ids is on, pass
// middleware.RoomPathRedactor(hash) so that room slugs never reach the log.
func WithAccessLogPathRedactor(f func(path string) string) Option {
	return func(o *options) { o.logOpt = append(o.logOpt, middleware.WithPathRedactor(f)) }
}

// WithMiddleware adds middleware inside the standard plumbing and outside the
// trailing-slash redirect: they see the request id and the resolved client IP,
// their responses are access-logged and a panic in them is recovered. The IP
// allow-list (which must cover every route) and the HTTP rate limiter go here.
// The first one given is the outermost.
func WithMiddleware(mw ...func(http.Handler) http.Handler) Option {
	return func(o *options) { o.mw = append(o.mw, mw...) }
}

// New builds the server around handler. The chain, outermost first, is
// RequestID, RealIP (server.trusted_proxies), AccessLog, Recover, the body
// read deadline, the WithMiddleware ones, the trailing-slash redirect, handler.
//
// logger must be the redacting logger of internal/logging (nil means
// slog.Default). New does not fail: an invalid server.trusted_proxies entry
// (config validation rejects it first) makes Serve return an error and, until
// then, trusts no proxy.
func New(cfg config.ServerConfig, logger *slog.Logger, handler http.Handler, opts ...Option) *Server {
	if logger == nil {
		logger = slog.Default()
	}
	if handler == nil {
		handler = http.NotFoundHandler()
	}
	o := options{bodyTimeout: BodyReadTimeout}
	for _, opt := range opts {
		opt(&o)
	}

	s := &Server{logger: logger, tls: cfg.TLS}
	realIP, err := middleware.RealIP(cfg.TrustedProxies)
	if err != nil {
		s.initErr = err
		realIP, _ = middleware.RealIP(nil) // trust no proxy
	}

	h := RedirectTrailingSlash(handler)
	for i := len(o.mw) - 1; i >= 0; i-- {
		h = o.mw[i](h)
	}
	h = middleware.BodyReadDeadline(o.bodyTimeout, bodyDeadlineSkip)(h)
	h = middleware.Recover(logger, o.logOpt...)(h)
	h = middleware.AccessLog(logger, o.logOpt...)(h)
	h = realIP(h)
	h = middleware.RequestID()(h)

	baseCtx, cancel := context.WithCancel(context.Background())
	s.baseCancel = cancel
	s.srv = &http.Server{
		Addr:              cfg.Listen,
		Handler:           h,
		ReadHeaderTimeout: ReadHeaderTimeout,
		IdleTimeout:       IdleTimeout,
		MaxHeaderBytes:    MaxHeaderBytes,
		// net/http's own diagnostics (TLS handshake errors, ...) go through the
		// redacting handler instead of the std log package.
		ErrorLog:    slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
		BaseContext: func(net.Listener) context.Context { return baseCtx },
	}
	if s.tls.CertFile != "" && s.tls.KeyFile != "" {
		s.srv.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	return s
}

// Handler returns the full chain (what the listener serves), for httptest.
func (s *Server) Handler() http.Handler { return s.srv.Handler }

// TLSEnabled reports whether the listener speaks TLS (server.tls is set).
func (s *Server) TLSEnabled() bool { return s.srv.TLSConfig != nil }

// OnShutdown registers f to run in its own goroutine when Shutdown starts.
// Hijacked connections (WebSocket) are not tracked by http.Server.Shutdown: the
// signaling layer registers the call that closes them here. Register before
// Serve. f runs once, however many times Shutdown is called.
func (s *Server) OnShutdown(f func()) {
	var once sync.Once
	s.srv.RegisterOnShutdown(func() { once.Do(f) })
}

// ListenAndServe listens on server.listen and serves until Shutdown. It returns
// nil after a Shutdown and an error for anything else.
func (s *Server) ListenAndServe() error {
	if s.initErr != nil {
		return fmt.Errorf("httpserver: %w", s.initErr)
	}
	ln, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", s.srv.Addr)
	if err != nil {
		return fmt.Errorf("httpserver: listen: %w", err)
	}
	return s.Serve(ln)
}

// Serve serves on ln until Shutdown or a listener failure, and closes ln. It
// returns nil after a Shutdown. The scheme is TLS when server.tls.cert_file and
// key_file are set (the files are read here; a bad pair is an error), plain
// HTTP otherwise. Serve runs in the caller's goroutine: it starts no goroutine
// of its own that outlives Shutdown.
func (s *Server) Serve(ln net.Listener) error {
	if s.initErr != nil {
		_ = ln.Close()
		return fmt.Errorf("httpserver: %w", s.initErr)
	}
	scheme := "http"
	if s.TLSEnabled() {
		scheme = "https"
	}
	s.logger.Info("http server listening", slog.String("addr", ln.Addr().String()), slog.String("scheme", scheme))
	var err error
	if s.TLSEnabled() {
		err = s.srv.ServeTLS(ln, s.tls.CertFile, s.tls.KeyFile)
	} else {
		err = s.srv.Serve(ln)
	}
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return fmt.Errorf("httpserver: serve: %w", err)
}

// Shutdown stops accepting connections and waits for in-flight requests to
// finish, until ctx ends. When ctx ends first it cancels the context of the
// requests still running (so SSE streams and upstream calls stop), closes their
// connections and returns the context error. Calling it again is safe.
func (s *Server) Shutdown(ctx context.Context) error {
	err := s.srv.Shutdown(ctx)
	s.baseCancel()
	if err != nil {
		if cerr := s.srv.Close(); cerr != nil {
			s.logger.Warn("http server close", slog.Any("error", cerr))
		}
		return fmt.Errorf("httpserver: shutdown: %w", err)
	}
	return nil
}

// RedirectTrailingSlash answers a path that ends in "/" with a permanent
// redirect to the same path without it, query string kept ("/x/?a=1" to
// "/x?a=1"). "/" itself is never redirected. GET and HEAD get 301; other methods
// get 308, which keeps the method and the body (a 301 would turn a POST into a
// GET). Runs of leading slashes collapse to one so that "//evil.example/" can
// never become the protocol-relative Location "//evil.example", and the path is
// taken in its escaped form so that a backslash or an encoded slash is not
// reinterpreted.
func RedirectTrailingSlash(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if loc, ok := trailingSlashTarget(r.URL); ok {
			code := http.StatusMovedPermanently
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				code = http.StatusPermanentRedirect
			}
			http.Redirect(w, r, loc, code)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func trailingSlashTarget(u *url.URL) (string, bool) {
	p := u.EscapedPath()
	if len(p) <= 1 || p[0] != '/' || p[len(p)-1] != '/' {
		return "", false
	}
	loc := "/" + strings.TrimLeft(strings.TrimRight(p, "/"), "/")
	if u.RawQuery != "" {
		loc += "?" + u.RawQuery
	}
	return loc, true
}
