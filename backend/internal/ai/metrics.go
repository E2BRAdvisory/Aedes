package ai

import (
	"context"
	"log/slog"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Observability of the gateway ([03] 3.11, P3-T14). This file is the port of the metrics of the AI gateway: the five
// of a request (Metrics, below) and the four events that belong to no single request (EventMetrics), and the one place
// that decides what counts as an outcome. The five of a request:
//
//	aedes_ai_requests_total{capability, provider, transport, outcome}
//	aedes_ai_request_duration_seconds{capability, provider}
//	aedes_ai_time_to_first_token_seconds{capability, provider}
//	aedes_ai_tokens_total{provider, kind}
//	aedes_ai_active_streams{transport}
//
// The Prometheus registry belongs to internal/observability (the only package that may import the client
// library); *observability.Metrics satisfies Metrics as it is, so cmd/server passes it without an adapter, the way
// it passes the room metrics.
//
// Cardinality. Nothing the client chooses is ever a label: no model, no URL, no room id, no peer id. The provider
// is the id of a configured provider or "byok"; a request that fails before its provider is known (a malformed
// body) and a provider id that is not configured are counted under "other" (observability maps every value
// outside the configured ids to "other", whatever it is passed here).
//
// Order. A request is logged, then counted: a test (or an operator) that waits for the counter finds the log line.
// REST logs its own line (api.aiCall.finish) and calls Call.Record afterwards; the WebSocket paths have no other
// line, so Call.Finish writes it.

// Metrics is what the gateway reports. All methods must be safe for concurrent use and must not block.
type Metrics interface {
	// AIRequest counts a finished request: capability chat|translate|transcribe|summarize|models, provider a
	// configured id or "byok", transport rest|ws, outcome one of the Outcome* values.
	AIRequest(capability, provider, transport, outcome string)
	// AIRequestDuration observes the duration of a request that did work (OutcomeOK, upstream_error, timeout and
	// client_cancelled; a refusal that costs nothing would only fill the first bucket).
	AIRequestDuration(capability, provider string, d time.Duration)
	// AITTFT observes the time from the call to the upstream to the first token of its answer.
	AITTFT(capability, provider string, d time.Duration)
	// AITokens adds the tokens the upstream reported: kind prompt|completion. Nothing is estimated.
	AITokens(provider, kind string, n int)
	// AIActiveStreams adds delta (+1 when a stream starts, -1 when it ends) to the streams of a transport.
	AIActiveStreams(transport string, delta int)
}

// EventMetrics are the counters of what happens around the requests ([03] 3.11): an upstream failure, an SSRF refusal,
// a lookup of a models cache, a reload of the configuration. Every value is of a closed set (class, reason, result):
// never a model, a URL, an address or a room. *observability.Metrics satisfies it as it is; every producer takes it
// as an option and a nil one counts nothing. Methods must be safe for concurrent use and must not block.
type EventMetrics interface {
	// AIUpstreamError counts a request that failed on the upstream, once per call (not per retry): provider a
	// configured id or "byok", class one of the Class* constants.
	AIUpstreamError(provider, class string)
	// AISSRFBlocked counts a destination refused by the URL policy or by the dial guard: reason one of the Reject*
	// constants.
	AISSRFBlocked(reason string)
	// AIModelsCache counts a lookup of the models cache of a server provider: hit, miss, stale or error.
	AIModelsCache(result string)
	// AIConfigReload counts a reload of the configuration: ok or error.
	AIConfigReload(result string)
}

// Classes of an upstream failure (aedes_ai_upstream_errors_total{class}, the closed set of [03] 3.11).
const (
	Class4xx      = "4xx"
	Class5xx      = "5xx"
	ClassNet      = "net"
	ClassTimeout  = "timeout"
	ClassSSRF     = "ssrf"
	ClassRedirect = "redirect"
	ClassTooLarge = "too_large"
)

// Results of a models cache lookup and of a configuration reload.
const (
	CacheHit    = "hit"
	CacheMiss   = "miss"
	CacheStale  = "stale"
	CacheError  = "error"
	ReloadOK    = "ok"
	ReloadError = "error"
)

// UpstreamClass is the class of a failed exchange, "" when none of the closed set fits (an answer that was
// understood as neither a success nor a failure, such as a 200 with a body that is not a completion: counted
// as an upstream_error outcome of the request, but not as a class). The special codes (timeout, redirect, a
// body over the cap, a destination the guard refused) come first; then the HTTP status of the upstream; a
// failure with no status that is neither of those is a network failure.
func UpstreamClass(ue *UpstreamError) string {
	if ue == nil {
		return ""
	}
	switch ue.Code {
	case protocol.CodeAIUpstreamTimeout:
		return ClassTimeout
	case protocol.CodeAIUpstreamRedirect:
		return ClassRedirect
	case protocol.CodeAIUpstreamResponseTooLarge:
		return ClassTooLarge
	case protocol.CodeAIBYOKURLRejected:
		return ClassSSRF
	}
	switch {
	case ue.Status >= 500 && ue.Status < 600:
		return Class5xx
	case ue.Status >= 400 && ue.Status < 500:
		return Class4xx
	case ue.Status == 0 && ue.Code == protocol.CodeAIUpstreamUnavailable:
		return ClassNet
	}
	return ""
}

// Transports of a request.
const (
	TransportREST = "rest"
	TransportWS   = "ws"
)

// Outcomes of a request, the closed set of [03] 3.11.
const (
	OutcomeOK             = "ok"
	OutcomeClientCanceled = "client_cancelled"
	OutcomeRateLimited    = "rate_limited"
	OutcomeRejected       = "rejected"
	OutcomeUpstreamError  = "upstream_error"
	OutcomeTimeout        = "timeout"
)

// Labels that are not a provider id.
const (
	// ProviderBYOK is the provider label of every request that carries the user's own endpoint.
	ProviderBYOK = "byok"
	// ProviderOther is the provider label of a request whose provider is not known (or not configured).
	ProviderOther = "other"
)

// OutcomeOfCode classifies the stable code of a failure ("" is a success):
//
//   - ai.cancelled: client_cancelled (the caller went away, or the run was cancelled with its room);
//   - ai.upstream_timeout: timeout;
//   - the limiter (rate.limited, ai.quota_exceeded, ai.budget_exceeded) and load shedding (server.busy,
//     server.shutting_down): rate_limited;
//   - ai.upstream_*, ai.content_rejected and internal: upstream_error (a fault of the provider or of the
//     gateway; the ERROR log of an internal failure tells which);
//   - everything else is a refusal of the request itself (validation, policy, BYOK address, disabled capability,
//     unknown provider or model, role): rejected.
func OutcomeOfCode(code protocol.ErrorCode) string {
	switch code {
	case "":
		return OutcomeOK
	case protocol.CodeAICancelled:
		return OutcomeClientCanceled
	case protocol.CodeAIUpstreamTimeout:
		return OutcomeTimeout
	case protocol.CodeRateLimited, protocol.CodeAIQuotaExceeded, protocol.CodeAIBudgetExceeded,
		protocol.CodeServerBusy, protocol.CodeServerShuttingDown:
		return OutcomeRateLimited
	case protocol.CodeAIUpstreamUnavailable, protocol.CodeAIUpstreamUnauthorized, protocol.CodeAIUpstreamRejected,
		protocol.CodeAIUpstreamRateLimited, protocol.CodeAIUpstreamRedirect, protocol.CodeAIUpstreamResponseTooLarge,
		protocol.CodeAIUpstreamBadResponse, protocol.CodeAIContentRejected, protocol.CodeInternal:
		return OutcomeUpstreamError
	}
	return OutcomeRejected
}

// providerForLog is the provider id for a log line: the id of a server provider, "byok" for the run of a custom
// endpoint (whose services have no provider id).
func providerForLog(id string) string {
	if id == "" {
		return ProviderBYOK
	}
	return id
}

// metricCapabilities are the capabilities with a label value; "providers" and "test" of the REST group are not
// requests of a capability and are not counted.
var metricCapabilities = map[string]bool{"chat": true, "translate": true, "transcribe": true, "summarize": true, "models": true}

// Observer begins the Calls of one transport. The zero value, a nil *Observer and an Observer without Metrics are
// valid: they count nothing (Finish still logs).
type Observer struct {
	m   Metrics
	log *slog.Logger
	now func() time.Time
}

// ObserverOption customizes NewObserver.
type ObserverOption func(*Observer)

// WithObserverClock replaces the clock of the durations (tests).
func WithObserverClock(now func() time.Time) ObserverOption { return func(o *Observer) { o.now = now } }

// WithObserverLogger sets the logger of Call.Finish; nil discards.
func WithObserverLogger(l *slog.Logger) ObserverOption { return func(o *Observer) { o.log = l } }

// NewObserver builds an Observer over m (nil counts nothing).
func NewObserver(m Metrics, opts ...ObserverOption) *Observer {
	o := &Observer{m: m, now: time.Now}
	for _, f := range opts {
		f(o)
	}
	if o.log == nil {
		o.log = slog.New(slog.DiscardHandler)
	}
	return o
}

// Call is the accounting of one request. Use it from the goroutine that runs the request.
type Call struct {
	o          *Observer
	capability string
	transport  string
	start      time.Time
	provider   string
	streaming  bool
	firstToken time.Duration
	usage      *Usage
	done       bool
}

// Begin starts the accounting of a request of a capability on a transport.
func (o *Observer) Begin(capability, transport string) *Call {
	if o == nil {
		o = &Observer{now: time.Now, log: slog.New(slog.DiscardHandler)}
	}
	return &Call{o: o, capability: capability, transport: transport, start: o.now(), provider: ProviderOther}
}

// SetProvider sets the provider label: a configured provider id ("" and an unknown id count as "other"); for a
// custom endpoint use SetBYOK.
func (c *Call) SetProvider(id string) {
	if c == nil {
		return
	}
	if id == "" {
		id = ProviderOther
	}
	c.provider = id
}

// SetBYOK marks the request as one that carries the user's own endpoint.
func (c *Call) SetBYOK() {
	if c != nil {
		c.provider = ProviderBYOK
	}
}

// Provider is the label the request will be counted under.
func (c *Call) Provider() string {
	if c == nil {
		return ProviderOther
	}
	return c.provider
}

// StreamStarted counts a stream in progress until the call ends. Once.
func (c *Call) StreamStarted() {
	if c == nil || c.done || c.streaming || !c.counts() {
		return
	}
	c.streaming = true
	c.o.m.AIActiveStreams(c.transport, 1)
}

// FirstToken records the time to the first token of the answer (the first call wins; non-positive is ignored).
func (c *Call) FirstToken(d time.Duration) {
	if c != nil && c.firstToken == 0 && d > 0 {
		c.firstToken = d
	}
}

// TTFTAttr is the log attribute of the time to first token; ok is false when no token came.
func (c *Call) TTFTAttr() (slog.Attr, bool) {
	if c == nil || c.firstToken <= 0 {
		return slog.Attr{}, false
	}
	return slog.Float64("ttft_ms", float64(c.firstToken)/float64(time.Millisecond)), true
}

// AddUsage records the usage the upstream reported (nil is ignored; the last one wins).
func (c *Call) AddUsage(u *Usage) {
	if c != nil && u != nil {
		c.usage = u
	}
}

func (c *Call) counts() bool { return c.o.m != nil && metricCapabilities[c.capability] }

// Record counts the request, once: the outcome, the duration, the first token and the tokens, and takes the
// stream out of the gauge. code is the stable code of the failure, "" for a success. The caller has logged the
// request already.
func (c *Call) Record(code protocol.ErrorCode) {
	if c == nil || c.done {
		return
	}
	c.done = true
	if !c.counts() {
		return
	}
	m := c.o.m
	if c.streaming {
		m.AIActiveStreams(c.transport, -1)
	}
	outcome := OutcomeOfCode(code)
	m.AIRequest(c.capability, c.provider, c.transport, outcome)
	switch outcome {
	case OutcomeOK, OutcomeUpstreamError, OutcomeTimeout, OutcomeClientCanceled:
		m.AIRequestDuration(c.capability, c.provider, c.o.now().Sub(c.start))
	}
	if c.firstToken > 0 {
		m.AITTFT(c.capability, c.provider, c.firstToken)
	}
	if u := c.usage; u != nil {
		m.AITokens(c.provider, "prompt", u.PromptTokens)
		m.AITokens(c.provider, "completion", u.CompletionTokens)
	}
}

// Finish writes the one INFO line of a request that has no line of its own (the WebSocket paths), then counts it.
// The line carries the capability, the transport, the provider label, the outcome, the latency and the error code:
// never a prompt, an answer, an audio byte, a model, an address or a key. ctx carries the room and the peer for
// the redacting handler.
func (c *Call) Finish(ctx context.Context, code protocol.ErrorCode, attrs ...slog.Attr) {
	if c == nil || c.done {
		return
	}
	line := []slog.Attr{
		logging.Capability(c.capability), slog.String("transport", c.transport), logging.Provider(c.provider),
		slog.String("outcome", OutcomeOfCode(code)), logging.DurationMS(c.o.now().Sub(c.start)),
	}
	if code != "" {
		line = append(line, logging.ErrCode(code))
	}
	if a, ok := c.TTFTAttr(); ok {
		line = append(line, a)
	}
	line = append(line, attrs...)
	logging.FromContext(ctx, c.o.log).LogAttrs(ctx, slog.LevelInfo, "ai request", line...)
	c.Record(code)
}
