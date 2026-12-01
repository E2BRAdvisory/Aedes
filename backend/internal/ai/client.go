package ai

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log/slog"
	"maps"
	"math"
	"math/rand/v2"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"net/textproto"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/buildinfo"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The universal OpenAI-compatible client ([03] sections 3.4 and 3.5).
//
// One Client talks to one upstream (a server provider, or a BYOK endpoint built per request
// by byok.go). It is the only place of the package that reads a key: Secret.Reveal is called
// here, nowhere else (TestSecretRevealOnlyInClient). Nothing the client returns or logs
// carries a key, an Authorization header, a request body, a prompt or a raw upstream body:
// errors are UpstreamError values with a static text plus, at most, a short sanitised
// excerpt of what the upstream said (Message), which is not part of Error().
//
// Chat returns the raw response body of a streamed request: the SSE parser and the relay are
// P3-T03's. Retries stop at the response headers, so a stream is never retried after its
// first byte.

// Limits of the client.
const (
	// maxResponseBytes caps every non-streamed upstream response (chat, models, transcription).
	maxResponseBytes int64 = 1 << 20
	// maxErrorBodyBytes is how much of an error response is read to build the excerpt.
	maxErrorBodyBytes int64 = 8 << 10
	// maxModelEntries bounds a /models listing.
	maxModelEntries = 10000
	// maxChatMessages bounds the messages of one request (the capability code limits them further).
	maxChatMessages = 1000
	// DefaultMaxUploadBytes bounds an audio upload when ClientConfig.MaxUploadBytes is zero.
	DefaultMaxUploadBytes int64 = 25 << 20

	chatAttempts       = 3 // [03] 3.5: parity with MiroTalk
	transcribeAttempts = 2 // audio is held in a bounded buffer so the body can be replayed
	baseBackoff        = 500 * time.Millisecond
	// maxRetryAfterWait is the longest Retry-After the client waits for; a longer one ends the
	// retries and is passed on to the caller (UpstreamError.RetryAfter).
	maxRetryAfterWait = 5 * time.Second
	minRetryAfter     = 1 * time.Second
	maxRetryAfter     = 3600 * time.Second
	maxRedirectHops   = 3
	// sanitizedMessageMax is the length of UpstreamError.Message, in characters.
	sanitizedMessageMax = 300
)

// Reasons carried by UpstreamError.Reason (details.reason on the wire for timeouts).
const (
	ReasonHeader         = "header" // no response headers (or no complete non-streamed response) in time
	ReasonDeadline       = "deadline"
	ReasonDNS            = "dns"
	ReasonRefused        = "refused"
	ReasonTLS            = "tls"
	ReasonConnectTimeout = "connect_timeout"
	ReasonNetwork        = "network"
	ReasonSSRF           = "ssrf"
	ReasonStatus         = "status"
	ReasonInterrupted    = "stream_interrupted"
	ReasonTooLarge       = "too_large"
	ReasonMalformed      = "malformed"
	ReasonContentFilter  = "content_filter"
	ReasonRedirect       = "redirect"
)

var (
	// ErrInvalidRequest wraps every request the client refuses to build (unknown role, no model,
	// oversized audio, ...). Nothing was sent upstream.
	ErrInvalidRequest = errors.New("ai: invalid request")
	// ErrURLRejected is what a destination policy (the SSRF dialer or redirect check of
	// ssrf.go) wraps when it refuses an address. The client maps it to ai.byok_url_rejected;
	// it is never retried.
	ErrURLRejected = errors.New("ai: destination rejected by the URL policy")
	// ErrClientClosed is returned for a request that was cut short by Client.Close, or made after it.
	ErrClientClosed = errors.New("ai: client closed")

	errAttemptTimeout = errors.New("ai: upstream attempt timed out")
)

// RetryClock is the time source of the retry loop: Now parses a Retry-After date, Sleep waits
// between attempts (ctx-aware). Tests inject a fake one so that no test sleeps.
type RetryClock interface {
	Now() time.Time
	Sleep(ctx context.Context, d time.Duration) error
}

type systemClock struct{}

func (systemClock) Now() time.Time { return time.Now() }

func (systemClock) Sleep(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("ai: wait cancelled: %w", ctx.Err())
	}
}

// ClientConfig configures a Client. Server providers get it from ClientConfigFromProvider;
// byok.go builds it from the request.
type ClientConfig struct {
	// ID is the provider id used in logs ("byok" for a per-request endpoint).
	ID string
	// BYOK marks a user-supplied endpoint: its model and base URL stay out of the logs.
	BYOK bool
	// BaseURL is the absolute http(s) base URL without a trailing "/chat/completions". A query
	// (Azure api-version) is kept on every request and never logged.
	BaseURL string
	// APIKey is sent as "Authorization: Bearer" when set.
	APIKey config.Secret
	// ExtraHeaders are sent on every request (their values are secrets).
	ExtraHeaders map[string]config.Secret
	// Timeout is the time-to-first-byte budget of one attempt (the whole exchange for the
	// non-streamed calls). Zero means 60 s.
	Timeout time.Duration

	// DefaultModel, MaxTokens, Temperature, TopP, ReasoningEffort and TokenParam are the
	// provider defaults the request is completed with.
	DefaultModel    string
	MaxTokens       int
	Temperature     *float64
	TopP            *float64
	ReasoningEffort string
	TokenParam      string

	// MaxUploadBytes bounds the audio of Transcribe; zero means DefaultMaxUploadBytes.
	MaxUploadBytes int64

	// Transport replaces the default transport. This is the injection point of the SSRF guard
	// (a dialer that refuses internal addresses, no proxy): see NewTransport.
	Transport http.RoundTripper
	// CheckRedirect is the redirect policy. Nil (the default) follows no redirect: the 3xx
	// answer becomes ai.upstream_redirect. When set it is consulted for each hop (at most
	// three); returning an error refuses the hop, nil follows it. On a hop to another origin
	// the client removes Authorization and every configured header before the policy runs.
	CheckRedirect func(req *http.Request, via []*http.Request) error

	// Metrics counts the upstream failures of the client (nil counts nothing).
	Metrics EventMetrics

	// Logger receives the per-call lines (nil discards them). It must be the redacting logger.
	Logger *slog.Logger
	// Clock and Jitter make the retry loop deterministic in tests: Jitter returns a value in
	// [0,1) (full jitter on the backoff).
	Clock  RetryClock
	Jitter func() float64
}

// ClientConfigFromProvider builds the config of a server provider. timeout is
// AIConfig.ProviderTimeout(p). The provider is copied: later changes to p are not seen.
func ClientConfigFromProvider(p config.ProviderConfig, timeout time.Duration) ClientConfig {
	p = p.Clone()
	return ClientConfig{
		ID:              p.ID,
		BaseURL:         p.BaseURL,
		APIKey:          p.APIKey,
		ExtraHeaders:    p.ExtraHeaders,
		Timeout:         timeout,
		DefaultModel:    p.DefaultModel,
		MaxTokens:       p.MaxTokens,
		Temperature:     p.Temperature,
		TopP:            p.TopP,
		ReasoningEffort: p.ReasoningEffort,
		TokenParam:      p.TokenParam,
	}
}

// TransportOptions configures NewTransport.
type TransportOptions struct {
	// ResponseHeaderTimeout is the time the upstream has to start answering.
	ResponseHeaderTimeout time.Duration
	// TLSConfig is the client TLS configuration (nil: the defaults).
	TLSConfig *tls.Config
	// DialContext replaces the dialer: the SSRF guard injects one that checks the resolved address.
	DialContext func(ctx context.Context, network, addr string) (net.Conn, error)
	// EnvProxy routes through HTTP(S)_PROXY. Server providers may (operators route them through a
	// corporate proxy); BYOK must not (the proxy would bypass the dial-time check).
	EnvProxy bool
}

// NewTransport returns the tuned transport of [03] 3.3: HTTP/2, a bounded idle pool, and no
// transparent decompression so that SSE bytes are not buffered by a gzip reader.
func NewTransport(o TransportOptions) *http.Transport {
	dial := o.DialContext
	if dial == nil {
		d := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
		dial = d.DialContext
	}
	t := &http.Transport{
		DialContext:           dial,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          100,
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: time.Second,
		ResponseHeaderTimeout: o.ResponseHeaderTimeout,
		DisableCompression:    true,
		TLSClientConfig:       o.TLSConfig,
	}
	if o.EnvProxy {
		t.Proxy = http.ProxyFromEnvironment
	}
	return t
}

// Client is the HTTP client of one OpenAI-compatible upstream. It is safe for concurrent use.
type Client struct {
	cfg     ClientConfig
	base    *url.URL
	host    string
	hc      *http.Client
	log     *slog.Logger
	clock   RetryClock
	jitter  func() float64
	timeout time.Duration

	ctx    context.Context
	cancel context.CancelFunc

	// noStreamOptions is the learned quirk: the upstream rejected stream_options once.
	noStreamOptions atomic.Bool
}

// NewClient builds a client. It fails, without echoing the URL, when BaseURL is not an absolute
// http(s) URL.
func NewClient(cfg ClientConfig) (*Client, error) {
	u, err := url.Parse(cfg.BaseURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, fmt.Errorf("ai: provider %q: base_url is not an absolute http(s) URL", cfg.ID)
	}
	switch cfg.TokenParam {
	case "", "max_tokens", "max_completion_tokens":
	default:
		return nil, fmt.Errorf("ai: provider %q: unsupported token_param", cfg.ID)
	}
	c := &Client{cfg: cfg, base: u, host: u.Host, timeout: cfg.Timeout, clock: cfg.Clock, jitter: cfg.Jitter, log: cfg.Logger}
	c.cfg.ExtraHeaders = maps.Clone(cfg.ExtraHeaders) // the caller's map is not retained
	if c.timeout <= 0 {
		c.timeout = 60 * time.Second
	}
	if c.clock == nil {
		c.clock = systemClock{}
	}
	if c.jitter == nil {
		c.jitter = rand.Float64 // #nosec G404 -- retry jitter, not a security value
	}
	if c.log == nil {
		c.log = slog.New(slog.DiscardHandler)
	}
	if c.cfg.MaxUploadBytes <= 0 {
		c.cfg.MaxUploadBytes = DefaultMaxUploadBytes
	}
	rt := cfg.Transport
	if rt == nil {
		rt = NewTransport(TransportOptions{ResponseHeaderTimeout: c.timeout, EnvProxy: true})
	}
	c.hc = &http.Client{Transport: rt, CheckRedirect: c.checkRedirect}
	c.ctx, c.cancel = context.WithCancel(context.Background())
	return c, nil
}

// Close aborts the requests in flight (they fail with ErrClientClosed), closes the idle
// connections and makes later calls fail. It is idempotent and starts no goroutine.
func (c *Client) Close() {
	c.cancel()
	c.hc.CloseIdleConnections()
}

// UpstreamHost is the host (and port) of the base URL, for logs and metrics labels.
func (c *Client) UpstreamHost() string { return c.host }

// ---------------------------------------------------------------------------------------------
// Errors

// UpstreamError is a failed exchange with the upstream, classified. Its fields are safe to
// keep; none of them carries a key or a header. Error() omits Message (an upstream excerpt):
// Message goes to the client only when expose_upstream_errors allows it.
type UpstreamError struct {
	// Status is the upstream HTTP status; zero when the failure had none (network, timeout).
	Status int
	// Code is the dotted code of the registry (ai.upstream_*, ai.content_rejected, ...).
	Code protocol.ErrorCode
	// Message is a sanitised excerpt of what the upstream said: at most 300 characters, no
	// markup, no key, no URL query. It may be empty. Never log it next to a prompt.
	Message string
	// RetryAfter is the upstream Retry-After, clamped to 1 s .. 3600 s; zero when absent.
	RetryAfter time.Duration
	// Reason refines Code: a Reason* constant.
	Reason string
}

// Error implements error. It carries the code, the status and the reason, nothing the upstream said.
func (e *UpstreamError) Error() string {
	return "ai upstream error: " + string(e.Code) + " (status=" + strconv.Itoa(e.Status) + " reason=" + e.Reason + ")"
}

// retryable reports whether another attempt may help: network failures, 5xx, 429 and a header
// timeout. The Retry-After condition is checked by the retry loop.
func (e *UpstreamError) retryable() bool {
	switch e.Code {
	case protocol.CodeAIUpstreamUnavailable, protocol.CodeAIUpstreamRateLimited:
		return true
	case protocol.CodeAIUpstreamTimeout:
		return e.Reason == ReasonHeader
	}
	return false
}

// ErrorMapping is what a caller tells its client about a failed AI call: the Aedes HTTP
// status, the registry code and a fixed message. The text of the upstream is never part of it.
type ErrorMapping struct {
	// HTTPStatus is the REST status; zero means nothing is written (the client went away).
	HTTPStatus int
	Code       protocol.ErrorCode
	// Message is fixed per code.
	Message string
	// RetryAfter is set for ai.upstream_rate_limited only (clamped 1 s .. 3600 s).
	RetryAfter time.Duration
	// Reason is details.reason for ai.upstream_timeout and a hint for the others.
	Reason string
}

type mappingRow struct {
	status int
	msg    string
}

// errorTable is the total table of [03] 3.4: every code an UpstreamError can carry has a row.
var errorTable = map[protocol.ErrorCode]mappingRow{
	protocol.CodeAIUpstreamUnavailable:      {http.StatusBadGateway, "The AI provider is unreachable or failed."},
	protocol.CodeAIUpstreamRedirect:         {http.StatusBadGateway, "The AI provider answered with a redirect."},
	protocol.CodeAIUpstreamRejected:         {http.StatusUnprocessableEntity, "The AI provider rejected the request."},
	protocol.CodeAIUpstreamUnauthorized:     {http.StatusBadGateway, "The AI provider rejected the credentials."},
	protocol.CodeAIUpstreamRateLimited:      {http.StatusTooManyRequests, "The AI provider is rate limiting requests."},
	protocol.CodeAIUpstreamTimeout:          {http.StatusGatewayTimeout, "The AI provider did not answer in time."},
	protocol.CodeAIUpstreamResponseTooLarge: {http.StatusBadGateway, "The AI provider answer is too large."},
	protocol.CodeAIUpstreamBadResponse:      {http.StatusBadGateway, "The AI provider answer was not understood."},
	protocol.CodeAIContentRejected:          {http.StatusUnprocessableEntity, "The AI provider refused the content."},
	protocol.CodeAIBYOKURLRejected:          {http.StatusBadRequest, "The endpoint address is not allowed."},
	protocol.CodeAPIPayloadTooLarge:         {http.StatusRequestEntityTooLarge, "The request is too large for the AI provider."},
	protocol.CodeAICancelled:                {0, "The request was cancelled."},
	protocol.CodeAPIValidationFailed:        {http.StatusBadRequest, "The request is not valid."},
	protocol.CodeInternal:                   {http.StatusInternalServerError, "Internal error."},
}

// MapErrorCodes lists the codes MapError can answer with (for tests and documentation).
func MapErrorCodes() []protocol.ErrorCode {
	out := make([]protocol.ErrorCode, 0, len(errorTable))
	for c := range errorTable {
		out = append(out, c)
	}
	return out
}

// MapError turns an error of the client into the answer for the caller's client. The mapping
// is total: an unknown error becomes `internal` and its text is dropped. The messages are
// fixed, never the upstream's.
func MapError(err error) ErrorMapping {
	var ue *UpstreamError
	var code protocol.ErrorCode
	m := ErrorMapping{}
	switch {
	case errors.As(err, &ue):
		code = ue.Code
		m.Reason = ue.Reason
		if code == protocol.CodeAIUpstreamRateLimited {
			m.RetryAfter = clampRetryAfter(ue.RetryAfter)
		}
	case errors.Is(err, context.Canceled), errors.Is(err, ErrClientClosed), errors.Is(err, errRelayWrite):
		code = protocol.CodeAICancelled // errRelayWrite: the client of the relay went away or is too slow
	case errors.Is(err, context.DeadlineExceeded):
		code, m.Reason = protocol.CodeAIUpstreamTimeout, ReasonDeadline
	case errors.Is(err, ErrURLRejected):
		code, m.Reason = protocol.CodeAIBYOKURLRejected, ReasonSSRF
	case errors.Is(err, ErrInvalidRequest):
		code = protocol.CodeAPIValidationFailed
	default:
		code = protocol.CodeInternal
	}
	row, ok := errorTable[code]
	if !ok {
		code, row = protocol.CodeInternal, errorTable[protocol.CodeInternal]
	}
	m.Code, m.HTTPStatus, m.Message = code, row.status, row.msg
	return m
}

func clampRetryAfter(d time.Duration) time.Duration {
	switch {
	case d <= 0:
		return 0
	case d < minRetryAfter:
		return minRetryAfter
	case d > maxRetryAfter:
		return maxRetryAfter
	}
	return d
}

// codeForStatus is the total table from an upstream HTTP status to a code ([03] 3.4).
func codeForStatus(status int) protocol.ErrorCode {
	switch {
	case status >= 300 && status < 400:
		return protocol.CodeAIUpstreamRedirect
	case status == 400, status == 404, status == 422:
		return protocol.CodeAIUpstreamRejected
	case status == 401, status == 403:
		return protocol.CodeAIUpstreamUnauthorized
	case status == 413:
		return protocol.CodeAPIPayloadTooLarge
	case status == 429:
		return protocol.CodeAIUpstreamRateLimited
	case status == 408, status >= 500 && status < 600:
		return protocol.CodeAIUpstreamUnavailable
	case status >= 400 && status < 500:
		return protocol.CodeAIUpstreamRejected
	default: // 1xx and an unexpected 2xx
		return protocol.CodeAIUpstreamBadResponse
	}
}

// redirectRefused is the error the redirect check returns when the policy refuses a hop.
type redirectRefused struct{ cause error }

func (e *redirectRefused) Error() string { return "ai: redirect refused" }
func (e *redirectRefused) Unwrap() error { return e.cause }

// statusError reads (a bounded part of) the error response, closes it and classifies it. A
// 3xx body is not read.
func (c *Client) statusError(resp *http.Response) *UpstreamError {
	defer func() { _ = resp.Body.Close() }()
	ue := &UpstreamError{Status: resp.StatusCode, Code: codeForStatus(resp.StatusCode), Reason: ReasonStatus}
	if ue.Code == protocol.CodeAIUpstreamRedirect {
		ue.Reason = ReasonRedirect
		return ue
	}
	if ra, ok := parseRetryAfter(resp.Header.Get("Retry-After"), c.clock.Now()); ok {
		ue.RetryAfter = clampRetryAfter(ra)
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBodyBytes)) // a read error just shortens the excerpt
	msg, code := parseErrorBody(body)
	if code == "content_filter" || code == "content_policy_violation" || code == "responsible_ai_policy_violation" {
		ue.Code, ue.Reason = protocol.CodeAIContentRejected, ReasonContentFilter
	}
	ue.Message = c.sanitizeUpstream(msg)
	return ue
}

// parseErrorBody extracts the human message and the machine code of an upstream error body.
// A body that is not a JSON object yields the raw text (markup is stripped by sanitizeUpstream).
func parseErrorBody(body []byte) (message, code string) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return "", ""
	}
	if trimmed[0] != '{' {
		return string(trimmed), ""
	}
	var env struct {
		Error   json.RawMessage `json:"error"`
		Message string          `json:"message"`
		Detail  json.RawMessage `json:"detail"`
	}
	if json.Unmarshal(trimmed, &env) != nil {
		return string(trimmed), ""
	}
	if len(env.Error) > 0 {
		var obj struct {
			Message string          `json:"message"`
			Code    json.RawMessage `json:"code"`
			Type    string          `json:"type"`
		}
		var s string
		switch {
		case json.Unmarshal(env.Error, &obj) == nil:
			var cs string
			if json.Unmarshal(obj.Code, &cs) == nil && cs != "" {
				code = cs
			} else {
				code = obj.Type
			}
			if obj.Message != "" {
				return obj.Message, code
			}
		case json.Unmarshal(env.Error, &s) == nil:
			return s, ""
		}
	}
	if env.Message != "" {
		return env.Message, code
	}
	var detail string
	if json.Unmarshal(env.Detail, &detail) == nil && detail != "" {
		return detail, code
	}
	return "", code
}

var (
	reMarkup    = regexp.MustCompile(`(?is)<script.*?</script>|<style.*?</style>|<!--.*?-->|<[^>]*>`)
	reBearer    = regexp.MustCompile(`(?i)\bbearer\s+\S+`)
	reKeyShaped = regexp.MustCompile(`\b(?:sk|rk|pk|gsk|or)-[A-Za-z0-9_\-]{8,}`)
	reUserinfo  = regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.\-]*://)[^\s/@]+@`)
	reURLQuery  = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.\-]*://[^\s?#"'<>]*)\?[^\s"'<>]*`)
	reSpaces    = regexp.MustCompile(`\s+`)
)

const redactedMark = "[redacted]"

// secretLiterals are the values that must never appear in an excerpt: the key, every extra
// header value, and their URL-encoded forms.
func (c *Client) secretLiterals() []string {
	var out []string
	add := func(s string) {
		if len(s) < 4 {
			return // too short to be a secret and would mangle the text
		}
		out = append(out, s)
		if q := url.QueryEscape(s); q != s {
			out = append(out, q)
		}
	}
	add(c.cfg.APIKey.Reveal())
	for _, v := range c.cfg.ExtraHeaders {
		add(v.Reveal())
	}
	// A base URL may carry a token (in a path segment, or as a query value: Azure-style keys): an upstream that
	// echoes the address it was called on would hand it back, so the long path segments and the query values count.
	if c.base != nil {
		for _, seg := range strings.Split(c.base.Path, "/") {
			if len(seg) >= 8 { // "v1", "openai" and the like are not tokens and must not be mangled
				add(seg)
			}
		}
		if q, err := url.ParseQuery(c.base.RawQuery); err == nil {
			for _, vs := range q {
				for _, v := range vs {
					add(v)
				}
			}
		}
	}
	return out
}

// sanitizeUpstream is the pipeline of [03] 3.4: strip markup, remove the literal secrets,
// Bearer tokens, key-shaped tokens, URL userinfo and query strings, drop control characters,
// collapse whitespace, truncate to 300 characters.
func (c *Client) sanitizeUpstream(s string) string {
	return sanitizeText(s, c.secretLiterals())
}

// maxSanitizeInput bounds the text the sanitiser works on.
const maxSanitizeInput = 64 << 10

// minSecretPrefix is the shortest prefix of a secret that is removed when a cut leaves one at the end.
const minSecretPrefix = 3

// SanitizeUpstreamText reduces text an upstream (or anything echoing a credential) produced to
// a short, safe excerpt: the secrets are replaced on the whole bounded input (also in their
// URL-encoded and HTML-escaped forms, before and after markup removal and entity decoding,
// and when tags split them), then markup, Bearer tokens, key-shaped tokens, URL userinfo and
// query strings, control characters and extra whitespace are removed, and the result is cut
// to 300 characters. A cut never leaves the beginning of a secret: a trailing fragment that is
// a prefix of one is dropped. BYOK code (P3-T05) uses it for the user's key too.
func SanitizeUpstreamText(s string, secrets []string) string {
	secrets = withEscapedForms(secrets)
	if len(s) > maxSanitizeInput {
		s = dropSecretSuffix(s[:maxSanitizeInput], secrets)
	}
	s = strings.ToValidUTF8(s, "")
	s = redactSecrets(s, secrets)
	joined := reMarkup.ReplaceAllString(s, "") // a secret broken up by tags becomes whole again
	if r := redactSecrets(joined, secrets); r != joined {
		s = r
	} else {
		s = reMarkup.ReplaceAllString(s, " ")
	}
	s = redactSecrets(html.UnescapeString(s), secrets)
	s = redactSecrets(reMarkup.ReplaceAllString(s, " "), secrets)
	s = reBearer.ReplaceAllString(s, redactedMark)
	s = reKeyShaped.ReplaceAllString(s, redactedMark)
	s = reUserinfo.ReplaceAllString(s, "${1}")
	s = reURLQuery.ReplaceAllString(s, "${1}")
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && r != '\n' && r != '\t' {
			return -1
		}
		return r
	}, s)
	s = strings.TrimSpace(reSpaces.ReplaceAllString(s, " "))
	s = logging.ScrubString(s)
	if utf8.RuneCountInString(s) > sanitizedMessageMax {
		s = string([]rune(s)[:sanitizedMessageMax])
	}
	return strings.TrimSpace(dropSecretSuffix(s, secrets))
}

func sanitizeText(s string, secrets []string) string { return SanitizeUpstreamText(s, secrets) }

func withEscapedForms(secrets []string) []string {
	out := make([]string, 0, len(secrets)*3)
	for _, sec := range secrets {
		if len(sec) < 4 {
			continue
		}
		out = append(out, sec)
		for _, v := range []string{url.QueryEscape(sec), url.PathEscape(sec), html.EscapeString(sec)} {
			if v != sec {
				out = append(out, v)
			}
		}
	}
	return out
}

func redactSecrets(s string, secrets []string) string {
	for _, sec := range secrets {
		s = strings.ReplaceAll(s, sec, redactedMark)
	}
	return s
}

// dropSecretSuffix removes the longest trailing fragment (at least minSecretPrefix bytes) that
// is a proper prefix of a secret: what a cut in the middle of a secret leaves behind.
func dropSecretSuffix(s string, secrets []string) string {
	cut := len(s)
	for _, sec := range secrets {
		for n := min(len(sec)-1, len(s)); n >= minSecretPrefix; n-- {
			if strings.HasSuffix(s, sec[:n]) {
				cut = min(cut, len(s)-n)
				break
			}
		}
	}
	return s[:cut]
}

// classifyTransport turns an error of http.Client.Do (or of reading a body) into an error that
// is safe to keep: a *url.Error carries the full URL, query included, so it is never wrapped.
// parent is the caller's context, actx the per-attempt one.
func (c *Client) classifyTransport(parent, actx context.Context, err error) error {
	if pe := parent.Err(); pe != nil {
		return fmt.Errorf("ai: request cancelled: %w", pe)
	}
	cause := context.Cause(actx)
	switch {
	case errors.Is(cause, errAttemptTimeout):
		return &UpstreamError{Code: protocol.CodeAIUpstreamTimeout, Reason: ReasonHeader}
	case errors.Is(cause, ErrClientClosed):
		return ErrClientClosed
	}
	var rr *redirectRefused
	if errors.As(err, &rr) {
		return &UpstreamError{Code: protocol.CodeAIUpstreamRedirect, Reason: ReasonRedirect}
	}
	if errors.Is(err, ErrURLRejected) {
		return &UpstreamError{Code: protocol.CodeAIBYOKURLRejected, Reason: ReasonSSRF}
	}
	unavailable := func(reason string) error {
		return &UpstreamError{Code: protocol.CodeAIUpstreamUnavailable, Reason: reason}
	}
	var dnsErr *net.DNSError
	var certErr *tls.CertificateVerificationError
	var unknownCA x509.UnknownAuthorityError
	var hostErr x509.HostnameError
	var invalidCert x509.CertificateInvalidError
	var recordErr tls.RecordHeaderError
	var alertErr tls.AlertError
	var netErr net.Error
	var opErr *net.OpError
	switch {
	case errors.As(err, &dnsErr):
		return unavailable(ReasonDNS)
	case errors.Is(err, syscall.ECONNREFUSED):
		return unavailable(ReasonRefused)
	case errors.As(err, &certErr), errors.As(err, &unknownCA), errors.As(err, &hostErr),
		errors.As(err, &invalidCert), errors.As(err, &recordErr), errors.As(err, &alertErr):
		return unavailable(ReasonTLS)
	case errors.As(err, &netErr) && netErr.Timeout():
		if errors.As(err, &opErr) && opErr.Op == "dial" {
			return unavailable(ReasonConnectTimeout)
		}
		return &UpstreamError{Code: protocol.CodeAIUpstreamTimeout, Reason: ReasonHeader}
	}
	return unavailable(ReasonNetwork)
}

// parseRetryAfter reads a Retry-After value: delay-seconds or an HTTP date.
func parseRetryAfter(v string, now time.Time) (time.Duration, bool) {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0, false
	}
	if n, err := strconv.ParseUint(v, 10, 64); err != nil && errors.Is(err, strconv.ErrRange) {
		return maxRetryAfter, true
	} else if err == nil {
		if n > uint64(maxRetryAfter/time.Second) {
			return maxRetryAfter, true
		}
		return time.Duration(n) * time.Second, true
	}
	if t, err := http.ParseTime(v); err == nil {
		if d := t.Sub(now); d > 0 {
			return d, true
		}
		return 0, true
	}
	return 0, false
}

// ---------------------------------------------------------------------------------------------
// Transport plumbing

type exchange struct {
	method      string
	path        string // appended to the base path
	body        []byte
	contentType string
	accept      string
	requestID   string
	maxAttempts int
	maxBytes    int64 // response cap; 0 means maxResponseBytes
}

// inflight is one attempt whose response is open. done releases its timer and context; the
// owner calls it after the body is finished (or closed).
type inflight struct {
	resp *http.Response
	actx context.Context
	done func()
}

func (c *Client) requestURL(path string) string {
	u := *c.base
	u.Path = strings.TrimRight(u.Path, "/") + path
	u.RawPath = ""
	u.Fragment = ""
	return u.String() // the query (api-version) is kept
}

func safeRequestID(id string) string {
	if id == "" || len(id) > 128 {
		return ""
	}
	for i := 0; i < len(id); i++ {
		ch := id[i]
		if (ch < 'a' || ch > 'z') && (ch < 'A' || ch > 'Z') && (ch < '0' || ch > '9') && ch != '-' && ch != '_' && ch != '.' {
			return ""
		}
	}
	return id
}

func (c *Client) newRequest(ctx context.Context, ex *exchange) (*http.Request, error) {
	var body io.Reader = http.NoBody
	if len(ex.body) > 0 {
		body = bytes.NewReader(ex.body)
	}
	req, err := http.NewRequestWithContext(ctx, ex.method, c.requestURL(ex.path), body)
	if err != nil {
		return nil, errors.New("ai: build upstream request") // a *url.Error would carry the URL
	}
	for k, v := range c.cfg.ExtraHeaders { // first, so that the headers below always win
		req.Header.Set(k, v.Reveal())
	}
	if c.cfg.APIKey.IsSet() {
		req.Header.Set("Authorization", "Bearer "+c.cfg.APIKey.Reveal())
	}
	req.Header.Set("User-Agent", "Aedes/"+buildinfo.Version+" (+ai-gateway)")
	if ex.contentType != "" {
		req.Header.Set("Content-Type", ex.contentType)
	}
	if ex.accept != "" {
		req.Header.Set("Accept", ex.accept)
	}
	if id := safeRequestID(ex.requestID); id != "" {
		req.Header.Set("X-Request-Id", id)
	}
	return req, nil
}

// checkRedirect is the http.Client policy: see ClientConfig.CheckRedirect.
func (c *Client) checkRedirect(req *http.Request, via []*http.Request) error {
	if c.cfg.CheckRedirect == nil || len(via) >= maxRedirectHops {
		return http.ErrUseLastResponse
	}
	first := via[0].URL
	if req.URL.Scheme != first.Scheme || !strings.EqualFold(req.URL.Host, first.Host) {
		req.Header.Del("Authorization")
		req.Header.Del("Proxy-Authorization")
		req.Header.Del("Cookie")
		for k := range c.cfg.ExtraHeaders {
			req.Header.Del(k)
		}
	}
	if err := c.cfg.CheckRedirect(req, via); err != nil {
		if errors.Is(err, http.ErrUseLastResponse) {
			return http.ErrUseLastResponse
		}
		return &redirectRefused{cause: err}
	}
	return nil
}

// send performs one attempt. On success the 2xx response is open and the caller must call
// inflight.done once the body is finished. With stream the time-to-first-byte timer stops as
// soon as the headers are in; without it the timer bounds the whole body read too.
func (c *Client) send(ctx context.Context, ex *exchange, stream bool) (*inflight, error) {
	if c.ctx.Err() != nil {
		return nil, ErrClientClosed
	}
	actx, cancel := context.WithCancelCause(ctx)
	stopClose := context.AfterFunc(c.ctx, func() { cancel(ErrClientClosed) }) //nolint:contextcheck // c.ctx is the client's own lifetime, deliberately independent of the call's context
	timer := time.AfterFunc(c.timeout, func() { cancel(errAttemptTimeout) })
	done := sync.OnceFunc(func() {
		timer.Stop()
		stopClose()
		cancel(context.Canceled)
	})
	req, err := c.newRequest(actx, ex)
	if err != nil {
		done()
		return nil, err
	}
	resp, err := c.hc.Do(req) //nolint:bodyclose // closed by the owner of the returned inflight
	if err != nil {
		cerr := c.classifyTransport(ctx, actx, err)
		done()
		return nil, cerr
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		ue := c.statusError(resp)
		done()
		return nil, ue
	}
	if stream {
		timer.Stop()
	}
	return &inflight{resp: resp, actx: actx, done: done}, nil
}

// retry runs fn up to max times. It retries on a retryable UpstreamError, waits with full
// jitter on 500 ms * 2^n (or the upstream Retry-After when that is longer), stops when the
// context ends or when the wait would outlive its deadline, and returns the attempts used.
func (c *Client) retry(ctx context.Context, limit int, op string, fn func() error) (int, error) {
	n, err := c.retryLoop(ctx, limit, op, fn)
	c.countUpstreamError(err)
	return n, err
}

// countUpstreamError counts the final failure of a call (once, not per attempt) in the class of its UpstreamError.
// A cancelled call, a closed client and an error that is not an UpstreamError are not an upstream verdict.
func (c *Client) countUpstreamError(err error) {
	var ue *UpstreamError
	if c.cfg.Metrics == nil || !errors.As(err, &ue) {
		return
	}
	if class := UpstreamClass(ue); class != "" {
		c.cfg.Metrics.AIUpstreamError(c.cfg.ID, class)
	}
}

func (c *Client) retryLoop(ctx context.Context, limit int, op string, fn func() error) (int, error) {
	for n := 1; ; n++ {
		err := fn()
		if err == nil {
			return n, nil
		}
		if ctx.Err() != nil || n >= limit {
			return n, err
		}
		delay, ok := c.retryDelay(err, n)
		if !ok {
			return n, err
		}
		if dl, has := ctx.Deadline(); has && dl.Sub(c.clock.Now()) <= delay {
			return n, err
		}
		var ue *UpstreamError
		if !errors.As(err, &ue) { // retryDelay only says yes for an UpstreamError
			return n, err
		}
		logging.FromContext(ctx, c.log).LogAttrs(ctx, slog.LevelWarn, "ai upstream retry",
			logging.Provider(c.cfg.ID), slog.String("op", op), slog.Int("attempt", n),
			slog.Int("status", ue.Status), logging.ErrCode(ue.Code), slog.String("reason", ue.Reason),
			logging.DurationMS(delay))
		if err := c.clock.Sleep(ctx, delay); err != nil {
			return n, fmt.Errorf("ai: retry wait: %w", err)
		}
	}
}

// retryDelay decides whether err is worth another attempt and how long to wait first.
func (c *Client) retryDelay(err error, attempt int) (time.Duration, bool) {
	var ue *UpstreamError
	if !errors.As(err, &ue) || !ue.retryable() {
		return 0, false
	}
	j := c.jitter()
	if math.IsNaN(j) || j < 0 {
		j = 0
	}
	if j >= 1 {
		j = 0.999999
	}
	d := time.Duration(j * float64(baseBackoff<<(attempt-1)))
	if ue.RetryAfter > 0 {
		if ue.RetryAfter > maxRetryAfterWait {
			return 0, false // too long to wait here: the caller gets the Retry-After
		}
		d = max(d, ue.RetryAfter)
	}
	return d, true
}

// readBuffered reads a non-streamed response under the cap.
func readBuffered(resp *http.Response, limit int64) ([]byte, error) {
	if resp.ContentLength > limit {
		return nil, &UpstreamError{Status: resp.StatusCode, Code: protocol.CodeAIUpstreamResponseTooLarge, Reason: ReasonTooLarge}
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, &UpstreamError{Status: resp.StatusCode, Code: protocol.CodeAIUpstreamResponseTooLarge, Reason: ReasonTooLarge}
	}
	return b, nil
}

// doBuffered runs a non-streamed exchange with retries and returns the response body.
func (c *Client) doBuffered(ctx context.Context, op string, ex *exchange) (body []byte, attempts int, err error) {
	attempts, err = c.retry(ctx, ex.maxAttempts, op, func() error {
		f, err := c.send(ctx, ex, false)
		if err != nil {
			return err
		}
		defer f.done()
		defer func() { _ = f.resp.Body.Close() }()
		limit := ex.maxBytes
		if limit <= 0 {
			limit = maxResponseBytes
		}
		b, err := readBuffered(f.resp, limit)
		if err != nil {
			var ue *UpstreamError
			if errors.As(err, &ue) {
				return err
			}
			return c.classifyTransport(ctx, f.actx, err)
		}
		body = b
		return nil
	})
	return body, attempts, err
}

// streamBody is the raw body of a streamed response. Closing it ends the upstream request.
type streamBody struct {
	rc   io.ReadCloser
	f    *inflight
	ctx  context.Context
	once sync.Once
}

// Read passes the bytes through. A read error is reduced to an error that is safe to keep:
// io.EOF stays io.EOF, a cancellation stays a cancellation, anything else is an
// UpstreamError with Reason ReasonInterrupted (a *url.Error would carry the URL).
func (s *streamBody) Read(p []byte) (int, error) {
	n, err := s.rc.Read(p)
	if err == nil || errors.Is(err, io.EOF) {
		return n, err
	}
	if pe := s.ctx.Err(); pe != nil {
		return n, fmt.Errorf("ai: stream cancelled: %w", pe)
	}
	if errors.Is(context.Cause(s.f.actx), ErrClientClosed) {
		return n, ErrClientClosed
	}
	return n, &UpstreamError{Status: s.f.resp.StatusCode, Code: protocol.CodeAIUpstreamUnavailable, Reason: ReasonInterrupted}
}

// Close closes the response body and releases the request. It is idempotent.
func (s *streamBody) Close() error {
	var err error
	s.once.Do(func() {
		err = s.rc.Close()
		s.f.done()
	})
	return err
}

// ---------------------------------------------------------------------------------------------
// Chat

// ChatResponse is the answer of Client.Chat.
type ChatResponse struct {
	// Stream is true when Body is the raw upstream stream.
	Stream bool
	// Body is the raw body of a streamed response (SSE as the upstream wrote it). The caller
	// owns it and must Close it: that ends the upstream request. The client has already
	// checked the status and the content type, nothing else.
	Body io.ReadCloser
	// Header is the response header of a streamed response (read-only copy).
	Header http.Header
	// Text, FinishReason, Model and Usage are the parsed answer of a non-streamed request.
	Text         string
	FinishReason string
	Model        string
	Usage        Usage
	// Attempts is the number of upstream attempts the call used (1 when nothing was retried).
	Attempts int
	// TTFB is the time from the call to the response headers.
	TTFB time.Duration
}

// Close releases a streamed response (a no-op otherwise).
func (r *ChatResponse) Close() error {
	if r == nil || r.Body == nil {
		return nil
	}
	return r.Body.Close()
}

type streamOptions struct {
	IncludeUsage bool `json:"include_usage"`
}

// chatBody is the body of /chat/completions, built from GenParams and never from client
// JSON. It has no `tools` (or any function-calling) field: tools cannot be sent.
type chatBody struct {
	Model               string         `json:"model"`
	Messages            []Message      `json:"messages"`
	Stream              bool           `json:"stream"`
	StreamOptions       *streamOptions `json:"stream_options,omitempty"`
	MaxTokens           *int           `json:"max_tokens,omitempty"`
	MaxCompletionTokens *int           `json:"max_completion_tokens,omitempty"`
	Temperature         *float64       `json:"temperature,omitempty"`
	TopP                *float64       `json:"top_p,omitempty"`
	Stop                []string       `json:"stop,omitempty"`
	Seed                *int64         `json:"seed,omitempty"`
	PresencePenalty     *float64       `json:"presence_penalty,omitempty"`
	FrequencyPenalty    *float64       `json:"frequency_penalty,omitempty"`
	ReasoningEffort     string         `json:"reasoning_effort,omitempty"`
}

func invalid(reason string) error { return fmt.Errorf("%w: %s", ErrInvalidRequest, reason) }

// buildChatBody applies the parameter rules of [03] 3.4.
func (c *Client) buildChatBody(req ChatRequest, withStreamOptions bool) ([]byte, error) {
	if len(req.Messages) == 0 || len(req.Messages) > maxChatMessages {
		return nil, invalid("message count")
	}
	for _, m := range req.Messages {
		switch m.Role {
		case "system", "user", "assistant":
		default:
			return nil, invalid("message role")
		}
	}
	p := req.Params
	model := p.Model
	if model == "" {
		model = c.cfg.DefaultModel
	}
	if model == "" {
		return nil, invalid("no model")
	}
	if len(p.Stop) > 4 {
		return nil, invalid("too many stop sequences")
	}
	b := chatBody{
		Model: model, Messages: req.Messages, Stream: req.Stream,
		Stop: p.Stop, Seed: p.Seed, PresencePenalty: p.PresencePenalty, FrequencyPenalty: p.FrequencyPenalty,
	}
	if req.Stream && withStreamOptions {
		b.StreamOptions = &streamOptions{IncludeUsage: true}
	}
	n := p.MaxTokens
	if n <= 0 {
		n = c.cfg.MaxTokens
	}
	if c.cfg.MaxTokens > 0 && n > c.cfg.MaxTokens {
		n = c.cfg.MaxTokens
	}
	if n > 0 {
		if c.cfg.TokenParam == "max_completion_tokens" {
			b.MaxCompletionTokens = &n
		} else {
			b.MaxTokens = &n
		}
	}
	effort := p.ReasoningEffort
	if effort == "" {
		effort = c.cfg.ReasoningEffort
	}
	b.ReasoningEffort = effort
	if effort == "" || effort == "none" { // reasoning models reject temperature and top_p
		b.Temperature, b.TopP = p.Temperature, p.TopP
		if b.Temperature == nil {
			b.Temperature = c.cfg.Temperature
		}
		if b.TopP == nil {
			b.TopP = c.cfg.TopP
		}
	}
	out, err := json.Marshal(b)
	if err != nil {
		return nil, invalid("parameters")
	}
	return out, nil
}

func inputChars(msgs []Message) int {
	n := 0
	for _, m := range msgs {
		n += utf8.RuneCountInString(m.Content)
	}
	return n
}

// Chat sends one /chat/completions request. For req.Stream the response is returned as soon
// as the headers say 200: Body is the raw SSE stream (P3-T03 parses it) and no retry happens
// after that point. Otherwise the whole answer is read (at most 1 MiB), parsed and returned.
// Pre-stream failures (5xx, 429, network, header timeout) are retried up to three attempts.
func (c *Client) Chat(ctx context.Context, req ChatRequest) (*ChatResponse, error) {
	start := time.Now()
	withOpts := req.Stream && !c.noStreamOptions.Load()
	resp, err := c.chat(ctx, req, withOpts)
	var ue *UpstreamError
	if err != nil && withOpts && errors.As(err, &ue) && (ue.Status == http.StatusBadRequest || ue.Status == http.StatusUnprocessableEntity) &&
		strings.Contains(strings.ToLower(ue.Message), "stream_options") {
		c.noStreamOptions.Store(true) // quirk: remember, and retry once without
		resp, err = c.chat(ctx, req, false)
	}
	c.logCall(ctx, "chat", req, resp, err, time.Since(start))
	return resp, err
}

func (c *Client) chat(ctx context.Context, req ChatRequest, withOpts bool) (*ChatResponse, error) {
	body, err := c.buildChatBody(req, withOpts)
	if err != nil {
		return nil, err
	}
	ex := &exchange{
		method: http.MethodPost, path: "/chat/completions", body: body, contentType: "application/json",
		accept: "application/json", requestID: c.requestID(ctx, req.Meta), maxAttempts: chatAttempts,
	}
	if req.Stream {
		ex.accept = "text/event-stream"
		return c.openStream(ctx, ex)
	}
	start := time.Now()
	raw, attempts, err := c.doBuffered(ctx, "chat", ex)
	if err != nil {
		return nil, err
	}
	out, err := c.parseCompletion(raw)
	if err != nil {
		return nil, err
	}
	out.Attempts, out.TTFB = attempts, time.Since(start)
	return out, nil
}

func (c *Client) requestID(ctx context.Context, m RequestMeta) string {
	if id := safeRequestID(m.RequestID); id != "" {
		return id
	}
	return safeRequestID(logging.RequestID(ctx))
}

func (c *Client) openStream(ctx context.Context, ex *exchange) (*ChatResponse, error) {
	start := time.Now()
	var f *inflight
	attempts, err := c.retry(ctx, ex.maxAttempts, "chat", func() error {
		got, err := c.send(ctx, ex, true)
		if err != nil {
			return err
		}
		if got.resp.StatusCode != http.StatusOK || isMarkup(got.resp.Header.Get("Content-Type")) {
			status := got.resp.StatusCode
			_ = got.resp.Body.Close()
			got.done()
			return &UpstreamError{Status: status, Code: protocol.CodeAIUpstreamBadResponse, Reason: ReasonMalformed}
		}
		f = got
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &ChatResponse{
		Stream: true, Header: f.resp.Header.Clone(), Attempts: attempts, TTFB: time.Since(start),
		Body: &streamBody{rc: f.resp.Body, f: f, ctx: ctx},
	}, nil
}

func isMarkup(contentType string) bool {
	mt, _, err := mime.ParseMediaType(contentType)
	return err == nil && (mt == "text/html" || mt == "application/xhtml+xml")
}

// parseCompletion reads a non-streamed /chat/completions answer.
func (c *Client) parseCompletion(raw []byte) (*ChatResponse, error) {
	bad := func() (*ChatResponse, error) {
		return nil, &UpstreamError{Status: http.StatusOK, Code: protocol.CodeAIUpstreamBadResponse, Reason: ReasonMalformed}
	}
	var w struct {
		Model   string `json:"model"`
		Choices []struct {
			Message struct {
				Content json.RawMessage `json:"content"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
		Usage *struct {
			PromptTokens     int `json:"prompt_tokens"`
			CompletionTokens int `json:"completion_tokens"`
			TotalTokens      int `json:"total_tokens"`
		} `json:"usage"`
		Error json.RawMessage `json:"error"`
	}
	if err := json.Unmarshal(raw, &w); err != nil {
		return bad()
	}
	if len(w.Error) > 0 && string(w.Error) != "null" { // an error reported inside a 200
		msg, code := parseErrorBody(raw)
		ue := &UpstreamError{Status: http.StatusOK, Code: protocol.CodeAIUpstreamRejected, Reason: ReasonStatus, Message: c.sanitizeUpstream(msg)}
		if code == "content_filter" || code == "content_policy_violation" {
			ue.Code, ue.Reason = protocol.CodeAIContentRejected, ReasonContentFilter
		}
		return nil, ue
	}
	if len(w.Choices) == 0 {
		return bad()
	}
	ch := w.Choices[0]
	if ch.FinishReason == "content_filter" {
		return nil, &UpstreamError{Status: http.StatusOK, Code: protocol.CodeAIContentRejected, Reason: ReasonContentFilter}
	}
	out := &ChatResponse{Model: w.Model, FinishReason: ch.FinishReason}
	if len(ch.Message.Content) > 0 && string(ch.Message.Content) != "null" {
		var s string
		var parts []struct {
			Text string `json:"text"`
		}
		switch {
		case json.Unmarshal(ch.Message.Content, &s) == nil:
			out.Text = s
		case json.Unmarshal(ch.Message.Content, &parts) == nil:
			var sb strings.Builder
			for _, p := range parts {
				sb.WriteString(p.Text)
			}
			out.Text = sb.String()
		default:
			return bad()
		}
	}
	if w.Usage != nil {
		out.Usage = Usage{PromptTokens: w.Usage.PromptTokens, CompletionTokens: w.Usage.CompletionTokens, TotalTokens: w.Usage.TotalTokens}
	}
	return out, nil
}

// ---------------------------------------------------------------------------------------------
// Models

// Models lists the upstream models: GET {base_url}/models. It accepts the OpenAI shape
// {data:[{id,owned_by}]} and the Ollama-native {models:[{name}]}.
func (c *Client) Models(ctx context.Context) ([]Model, error) {
	start := time.Now()
	ex := &exchange{method: http.MethodGet, path: "/models", accept: "application/json", requestID: c.requestID(ctx, RequestMeta{}), maxAttempts: chatAttempts, maxBytes: modelsMaxResponseBytes}
	raw, attempts, err := c.doBuffered(ctx, "models", ex)
	var out []Model
	if err == nil {
		out, err = parseModels(raw)
	}
	c.logSimple(ctx, "models", attempts, err, time.Since(start))
	return out, err
}

func parseModels(raw []byte) ([]Model, error) {
	var w struct {
		Data []struct {
			ID      string `json:"id"`
			OwnedBy string `json:"owned_by"`
		} `json:"data"`
		Models []struct {
			Name  string `json:"name"`
			Model string `json:"model"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &w); err != nil || (w.Data == nil && w.Models == nil) {
		return nil, &UpstreamError{Status: http.StatusOK, Code: protocol.CodeAIUpstreamBadResponse, Reason: ReasonMalformed}
	}
	out := make([]Model, 0, len(w.Data)+len(w.Models))
	for _, d := range w.Data {
		if d.ID != "" {
			out = append(out, Model{ID: d.ID, OwnedBy: d.OwnedBy})
		}
	}
	for _, m := range w.Models {
		id := m.Name
		if id == "" {
			id = m.Model
		}
		if id != "" {
			out = append(out, Model{ID: id})
		}
	}
	if len(out) > maxModelEntries {
		out = out[:maxModelEntries]
	}
	return out, nil
}

// ---------------------------------------------------------------------------------------------
// Transcription

var languageTag = regexp.MustCompile(`^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$`)

func audioExtension(mimeType string) (string, bool) {
	mt, _, err := mime.ParseMediaType(mimeType)
	if err != nil {
		return "", false
	}
	switch mt {
	case "audio/webm":
		return "webm", true
	case "audio/ogg":
		return "ogg", true
	case "audio/mp4":
		return "mp4", true
	case "audio/wav", "audio/x-wav", "audio/wave":
		return "wav", true
	case "audio/mpeg", "audio/mp3":
		return "mp3", true
	}
	return "", false
}

// Transcribe sends one audio segment to /audio/transcriptions as multipart/form-data
// (response_format=verbose_json). The audio is read into a buffer bounded by
// ClientConfig.MaxUploadBytes so that the body can be replayed on the one retry.
func (c *Client) Transcribe(ctx context.Context, req TranscribeRequest) (Transcript, error) {
	start := time.Now()
	ex, err := c.buildTranscribe(ctx, req)
	if err != nil {
		return Transcript{}, err
	}
	raw, attempts, err := c.doBuffered(ctx, "transcribe", ex)
	var tr Transcript
	if err == nil {
		tr, err = parseTranscript(raw)
	}
	c.logSimple(ctx, "transcribe", attempts, err, time.Since(start))
	return tr, err
}

func (c *Client) buildTranscribe(ctx context.Context, req TranscribeRequest) (*exchange, error) {
	ext, ok := audioExtension(req.MIMEType)
	if !ok {
		return nil, invalid("audio type")
	}
	if req.Model == "" {
		return nil, invalid("no model")
	}
	if req.Language != "" && !languageTag.MatchString(req.Language) {
		return nil, invalid("language")
	}
	if req.Audio == nil || req.Size < 0 || req.Size > c.cfg.MaxUploadBytes {
		return nil, invalid("audio size")
	}
	audio, err := io.ReadAll(io.LimitReader(req.Audio, c.cfg.MaxUploadBytes+1))
	if err != nil {
		return nil, invalid("audio unreadable")
	}
	if int64(len(audio)) > c.cfg.MaxUploadBytes {
		return nil, invalid("audio size")
	}
	if len(audio) == 0 {
		return nil, invalid("empty audio")
	}
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	hdr := make(textproto.MIMEHeader)
	hdr.Set("Content-Disposition", mime.FormatMediaType("form-data", map[string]string{"name": "file", "filename": "segment." + ext}))
	hdr.Set("Content-Type", req.MIMEType)
	part, err := mw.CreatePart(hdr)
	if err != nil {
		return nil, invalid("multipart")
	}
	_, _ = part.Write(audio) // a bytes.Buffer does not fail
	_ = mw.WriteField("model", req.Model)
	_ = mw.WriteField("response_format", "verbose_json")
	if req.Language != "" {
		_ = mw.WriteField("language", req.Language)
	}
	if err := mw.Close(); err != nil {
		return nil, invalid("multipart")
	}
	return &exchange{
		method: http.MethodPost, path: "/audio/transcriptions", body: buf.Bytes(), contentType: mw.FormDataContentType(),
		accept: "application/json", requestID: c.requestID(ctx, req.Meta), maxAttempts: transcribeAttempts,
	}, nil
}

func parseTranscript(raw []byte) (Transcript, error) {
	var w struct {
		Text     string  `json:"text"`
		Language string  `json:"language"`
		Duration float64 `json:"duration"`
		Segments []struct {
			Start        float64 `json:"start"`
			End          float64 `json:"end"`
			Text         string  `json:"text"`
			AvgLogprob   float64 `json:"avg_logprob"`
			NoSpeechProb float64 `json:"no_speech_prob"`
		} `json:"segments"`
	}
	if err := json.Unmarshal(raw, &w); err != nil {
		return Transcript{}, &UpstreamError{Status: http.StatusOK, Code: protocol.CodeAIUpstreamBadResponse, Reason: ReasonMalformed}
	}
	t := Transcript{Text: w.Text, Language: w.Language, Duration: w.Duration}
	for _, s := range w.Segments {
		t.Segments = append(t.Segments, TranscriptSegment{Start: s.Start, End: s.End, Text: s.Text, AvgLogprob: s.AvgLogprob, NoSpeechProb: s.NoSpeechProb})
	}
	return t, nil
}

// ---------------------------------------------------------------------------------------------
// Logging

// logCall writes the one line per upstream call of [03] 3.11: ids, counts and codes only. It
// never carries a prompt, an output, a key, a header or the base URL (the host only; none for BYOK).
func (c *Client) logCall(ctx context.Context, op string, req ChatRequest, resp *ChatResponse, err error, took time.Duration) {
	attrs := c.baseAttrs(op, req.Meta.Capability)
	attrs = append(attrs, logging.DurationMS(took), slog.Int("input_chars", inputChars(req.Messages)), slog.Bool("stream", req.Stream))
	if !c.cfg.BYOK {
		model := req.Params.Model
		if model == "" {
			model = c.cfg.DefaultModel
		}
		attrs = append(attrs, logging.Model(model))
	}
	level := slog.LevelInfo
	msg := "ai upstream call"
	if err == nil {
		attrs = append(attrs, slog.Int("attempts", resp.Attempts), slog.Float64("ttfb_ms", float64(resp.TTFB)/float64(time.Millisecond)))
		if resp.Stream {
			level, msg = slog.LevelDebug, "ai upstream stream opened"
		} else {
			attrs = append(attrs, slog.Int("output_chars", utf8.RuneCountInString(resp.Text)),
				slog.Group("usage", slog.Int("prompt_tokens", resp.Usage.PromptTokens),
					slog.Int("completion_tokens", resp.Usage.CompletionTokens), slog.Int("total_tokens", resp.Usage.TotalTokens)))
		}
	} else {
		level, msg, attrs = failureAttrs(err, attrs)
	}
	logging.FromContext(ctx, c.log).LogAttrs(ctx, level, msg, attrs...)
}

func (c *Client) logSimple(ctx context.Context, op string, attempts int, err error, took time.Duration) {
	attrs := append(c.baseAttrs(op, ""), logging.DurationMS(took), slog.Int("attempts", attempts))
	level, msg := slog.LevelInfo, "ai upstream call"
	if err != nil {
		level, msg, attrs = failureAttrs(err, attrs)
	}
	logging.FromContext(ctx, c.log).LogAttrs(ctx, level, msg, attrs...)
}

func (c *Client) baseAttrs(op string, capability Capability) []slog.Attr {
	id := c.cfg.ID
	if c.cfg.BYOK {
		id = "byok"
	}
	attrs := []slog.Attr{logging.Provider(id), slog.String("op", op)}
	if capability != "" {
		attrs = append(attrs, logging.Capability(string(capability)))
	}
	if !c.cfg.BYOK {
		attrs = append(attrs, slog.String("upstream_host", c.host))
	}
	return attrs
}

// failureAttrs adds the classification of err (code, status, reason; never the text of the
// upstream) and picks the level: a caller that went away is not a warning.
func failureAttrs(err error, attrs []slog.Attr) (slog.Level, string, []slog.Attr) {
	m := MapError(err)
	attrs = append(attrs, logging.ErrCode(m.Code))
	var ue *UpstreamError
	if errors.As(err, &ue) {
		attrs = append(attrs, slog.Int("status", ue.Status), slog.String("reason", ue.Reason))
	} else if m.Reason != "" {
		attrs = append(attrs, slog.String("reason", m.Reason))
	}
	if m.Code == protocol.CodeAICancelled {
		return slog.LevelDebug, "ai upstream call cancelled", attrs
	}
	return slog.LevelWarn, "ai upstream call failed", attrs
}
