package ai

import (
	"context"
	"log/slog"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// BYOK pass-through of [03] 3.9 and 4.3. The user's endpoint and key travel in two request
// headers; the first AI middleware consumes them (and deletes them from the request), keeps
// them in the request context, and a per-request Client is built from them. The server is a
// stateless proxy: nothing here is stored in the registry, a cache, a metric or a log, and a
// BYOK Client uses the guarded transport (no environment proxy, vetted dial, vetted redirects).

// Headers that select BYOK.
const (
	HeaderBYOKBaseURL = "X-Aedes-BYOK-Base-URL"
	HeaderBYOKKey     = "X-Aedes-BYOK-Key"

	// MaxBYOKKeyBytes is the hard cap of the key, whatever max_key_length says.
	MaxBYOKKeyBytes = 512
)

// BYOKCredentials is the endpoint and key of one request. It redacts itself in every
// formatting, logging and encoding path; the key is a config.Secret.
//
//aedes:secret
type BYOKCredentials struct {
	BaseURL *url.URL // normalized by the URL policy; may embed a token in its path
	Key     config.Secret
}

const byokRedacted = "[REDACTED]"

// String implements fmt.Stringer (%s, %v).
func (BYOKCredentials) String() string { return byokRedacted }

// GoString implements fmt.GoStringer (%#v).
func (BYOKCredentials) GoString() string { return "ai.BYOKCredentials(" + byokRedacted + ")" }

// LogValue implements slog.LogValuer.
func (BYOKCredentials) LogValue() slog.Value { return slog.StringValue(byokRedacted) }

// MarshalJSON implements json.Marshaler.
func (BYOKCredentials) MarshalJSON() ([]byte, error) { return []byte(`"` + byokRedacted + `"`), nil }

// BYOKError is a refused BYOK request. Code is the stable registry code; Reason is one of the
// Reject* values (or "key"/"disabled"). It never carries the URL or the key.
type BYOKError struct {
	Code   protocol.ErrorCode
	Reason string
}

func (e *BYOKError) Error() string { return "ai: byok request refused: " + e.Reason }

// Unwrap exposes ErrURLRejected for URL refusals.
func (e *BYOKError) Unwrap() error {
	if e.Code == protocol.CodeAIBYOKURLRejected {
		return ErrURLRejected
	}
	return nil
}

type byokCtxKey struct{}

// ContextWithBYOK stores the credentials in the request context.
func ContextWithBYOK(ctx context.Context, c *BYOKCredentials) context.Context {
	return context.WithValue(ctx, byokCtxKey{}, c)
}

// BYOKFromContext returns the credentials of the request, if it is a BYOK one.
func BYOKFromContext(ctx context.Context) (*BYOKCredentials, bool) {
	c, ok := ctx.Value(byokCtxKey{}).(*BYOKCredentials)
	return c, ok && c != nil
}

// BYOK validates BYOK requests and builds their clients. The configuration is read through src
// at every request, so a hot reload applies at once. Safe for concurrent use.
type BYOK struct {
	src     func() config.BYOKConfig
	guard   *Guard
	timeout time.Duration
	log     *slog.Logger
	clock   RetryClock
	jitter  func() float64
	events  EventMetrics

	once sync.Once
	tr   interface{ CloseIdleConnections() }
	rt   http.RoundTripper
}

// BYOKOption customizes NewBYOK.
type BYOKOption func(*BYOK)

// WithBYOKResolver replaces the DNS resolver of the guard.
func WithBYOKResolver(r Resolver) BYOKOption { return func(b *BYOK) { b.guard.resolver = r } }

// WithBYOKTimeout sets the time-to-first-byte budget of BYOK clients (default 60 s).
func WithBYOKTimeout(d time.Duration) BYOKOption { return func(b *BYOK) { b.timeout = d } }

// WithBYOKRetryClock replaces the clock and the jitter of the retries of BYOK clients (tests: no real backoff).
func WithBYOKRetryClock(c RetryClock, jitter func() float64) BYOKOption {
	return func(b *BYOK) { b.clock, b.jitter = c, jitter }
}

// WithBYOKLogger sets the (redacting) logger of BYOK clients.
func WithBYOKLogger(l *slog.Logger) BYOKOption { return func(b *BYOK) { b.log = l } }

// WithBYOKMetrics counts the destinations the URL policy and the dial guard refuse (aedes_ai_ssrf_blocked_total) and
// the upstream failures of BYOK clients; nil counts nothing.
func WithBYOKMetrics(m EventMetrics) BYOKOption {
	return func(b *BYOK) {
		b.events = m
		if m != nil {
			b.guard.blocked = m.AISSRFBlocked
		}
	}
}

// NewBYOK builds the BYOK front. src returns the current BYOK configuration.
func NewBYOK(src func() config.BYOKConfig, opts ...BYOKOption) *BYOK {
	b := &BYOK{src: src, timeout: 60 * time.Second}
	b.guard = NewGuard(func() bool { return src().DenyPrivate() }, nil)
	for _, o := range opts {
		o(b)
	}
	return b
}

func (b *BYOK) transport() http.RoundTripper {
	b.once.Do(func() {
		t := b.guard.Transport(b.timeout)
		b.rt, b.tr = t, t
	})
	return b.rt
}

// Close drops the idle connections of the shared transport.
func (b *BYOK) Close() {
	b.once.Do(func() {})
	if b.tr != nil {
		b.tr.CloseIdleConnections()
	}
}

// Consume reads the BYOK headers of h and deletes them (always, also on error, before anything
// else can see them). It returns (nil, nil) when the request is not a BYOK one. BYOK off with
// a base URL present is ai.byok_disabled; a refused URL ai.byok_url_rejected; a malformed key
// ai.byok_invalid_key.
func (b *BYOK) Consume(h http.Header) (*BYOKCredentials, error) {
	urls, keys := h.Values(HeaderBYOKBaseURL), h.Values(HeaderBYOKKey)
	h.Del(HeaderBYOKBaseURL)
	h.Del(HeaderBYOKKey)
	return b.check(urls, keys)
}

// check validates the values of the two headers.
func (b *BYOK) check(urls, keys []string) (*BYOKCredentials, error) {
	if len(urls) == 0 {
		return nil, nil
	}
	cfg := b.src()
	if !cfg.IsEnabled() {
		return nil, &BYOKError{Code: protocol.CodeAIBYOKDisabled, Reason: "disabled"}
	}
	if len(urls) != 1 {
		return nil, b.urlRejected(RejectMalformed)
	}
	policy, err := NewURLPolicy(cfg)
	if err != nil {
		return nil, b.urlRejected(RejectPattern)
	}
	u, err := policy.Check(urls[0])
	if err != nil {
		return nil, b.urlRejected(RejectionReason(err))
	}
	var key config.Secret
	if len(keys) > 1 {
		return nil, &BYOKError{Code: protocol.CodeAIBYOKInvalidKey, Reason: "key"}
	}
	if len(keys) == 1 && keys[0] != "" {
		limit := cfg.MaxKeyLength
		if limit <= 0 || limit > MaxBYOKKeyBytes {
			limit = MaxBYOKKeyBytes
		}
		if !validBYOKKey(keys[0], limit) {
			return nil, &BYOKError{Code: protocol.CodeAIBYOKInvalidKey, Reason: "key"}
		}
		key = config.Secret(keys[0])
	}
	return &BYOKCredentials{BaseURL: u, Key: key}, nil
}

// urlRejected is the ai.byok_url_rejected error of a refused address; it counts the refusal by its reason.
func (b *BYOK) urlRejected(reason string) error {
	if b.events != nil {
		b.events.AISSRFBlocked(reason)
	}
	return &BYOKError{Code: protocol.CodeAIBYOKURLRejected, Reason: reason}
}

func validBYOKKey(k string, limit int) bool {
	if len(k) == 0 || len(k) > limit {
		return false
	}
	for i := 0; i < len(k); i++ {
		if k[i] < 0x21 || k[i] > 0x7e {
			return false
		}
	}
	return true
}

// heldBYOK is what Hold took out of the headers of a request: the raw values, waiting for Middleware to check
// them. It is in the request context only, redacts itself in every formatting path and is never logged.
//
//aedes:secret
type heldBYOK struct{ urls, keys []string }

// String implements fmt.Stringer (%s, %v).
func (heldBYOK) String() string { return byokRedacted }

// GoString implements fmt.GoStringer (%#v).
func (heldBYOK) GoString() string { return "ai.heldBYOK(" + byokRedacted + ")" }

// LogValue implements slog.LogValuer.
func (heldBYOK) LogValue() slog.Value { return slog.StringValue(byokRedacted) }

// MarshalJSON implements json.Marshaler.
func (heldBYOK) MarshalJSON() ([]byte, error) { return []byte(`"` + byokRedacted + `"`), nil }

type heldBYOKKey struct{}

// Hold is the FIRST middleware of every AI route that may carry the BYOK headers ([03] 4.3): it moves the two
// headers out of the request into its context and deletes them, before any gate (the session check, ai.disabled,
// the body deadline), any error writer, any panic dump or any later reader of the headers can see them. A request
// that a gate refuses therefore never carries the key either. Middleware, later, validates what Hold held.
func (b *BYOK) Hold(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := r.Header
		held := &heldBYOK{urls: h.Values(HeaderBYOKBaseURL), keys: h.Values(HeaderBYOKKey)}
		h.Del(HeaderBYOKBaseURL)
		h.Del(HeaderBYOKKey)
		if len(held.urls) > 0 || len(held.keys) > 0 {
			r = r.WithContext(context.WithValue(r.Context(), heldBYOKKey{}, held))
		}
		next.ServeHTTP(w, r)
	})
}

// Middleware consumes the BYOK headers (or what Hold held of them), and on success stores
// the credentials in the request context; on refusal it calls onError (which writes the REST
// error from the *BYOKError) and does not call next. Mounted without Hold before it, it is the
// first reader of the headers and deletes them itself.
func (b *BYOK) Middleware(onError func(w http.ResponseWriter, r *http.Request, err error)) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var (
				creds *BYOKCredentials
				err   error
			)
			if held, ok := r.Context().Value(heldBYOKKey{}).(*heldBYOK); ok {
				creds, err = b.check(held.urls, held.keys)
			} else {
				creds, err = b.Consume(r.Header)
			}
			if err != nil {
				onError(w, r, err)
				return
			}
			if creds != nil {
				r = r.WithContext(ContextWithBYOK(r.Context(), creds))
			}
			next.ServeHTTP(w, r)
		})
	}
}

// NewClient builds the short-lived Client of one BYOK request: the key and the operator's
// default_headers are the only credentials, the transport is the guarded one and redirects are
// never followed (3xx = ai.upstream_redirect). The caller closes it with the request; nothing is retained.
func (b *BYOK) NewClient(creds *BYOKCredentials) (*Client, error) {
	cfg := b.src()
	extra := make(map[string]config.Secret, len(cfg.DefaultHeaders))
	for k, v := range cfg.DefaultHeaders {
		extra[k] = config.Secret(v)
	}
	return NewClient(ClientConfig{
		ID:           "byok",
		BYOK:         true,
		BaseURL:      creds.BaseURL.String(),
		APIKey:       creds.Key,
		ExtraHeaders: extra,
		Timeout:      b.timeout,
		Transport:    b.transport(),
		Logger:       b.log,
		Metrics:      b.events,
		Clock:        b.clock,
		Jitter:       b.jitter,
	})
}
