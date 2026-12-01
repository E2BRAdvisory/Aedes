package api

// REST endpoints of the AI gateway, /api/v1/ai/* ([04] tag "ai", [03] section 4, P3-T11): the list of
// providers, the models of a provider, the private assistant chat, the connection tester, the meeting
// summary, the translation and the transcription of one audio segment. The capabilities live in internal/ai;
// this file is the HTTP face: authentication, the gates in their fixed order, the bodies and their limits, the
// error answers and the SSE of the two streaming endpoints.
//
// The gates, in the order a request meets them ([03] 4.1):
//
//  1. RoomSession: Authorization: Bearer <apiToken>, scope "ai", the session still a member of the room
//     (401 / 403 before anything else is looked at, so that nothing can be probed without a session);
//  2. ai.enabled: false is 503 ai.disabled, after the authentication;
//  3. BYOK: the two X-Aedes-BYOK-* headers are consumed (and deleted from the request) and checked against the
//     URL policy; the credentials live in the request context for this request only. /providers ignores them
//     (they are dropped, never parsed, so they cannot make it fail);
//  4. the rate limits: the HTTP class of the read-only routes here, the buckets of the AI limiter (per IP, room,
//     peer, capability) inside each handler, because they depend on the capability and on the body;
//  5. the handler.
//
// Identity. The room and the peer of every limit and of every upstream request come from the verified claims
// of the apiToken (RoomSessionFrom), never from the body. The address comes from the client-address function the
// wiring injects (D-09: this package does not import httpserver); a request without a usable address is limited as
// "peer:<id>", so that no shared bucket of unknown clients exists.
//
// Secrets. A BYOK key is used for the one upstream call of its request and is neither stored nor logged: this
// file never formats the credentials, and the one log line per request carries the capability, the provider id
// ("byok" for a custom endpoint, whose model is not logged either), the latency and the error code, never a
// prompt, a text, an audio byte, an address or a key.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// ---- BEGIN P3-T11: /api/v1/ai/* --------------------------------------------------------------

// The routes, with their full path.
const (
	AIProvidersPath  = "/api/v1/ai/providers"
	AIModelsPath     = "/api/v1/ai/providers/{providerId}/models"
	AIChatPath       = "/api/v1/ai/chat/completions"
	AITestPath       = "/api/v1/ai/test"
	AISummarizePath  = "/api/v1/ai/summarize"
	AITranslatePath  = "/api/v1/ai/translate"
	AITranscribePath = "/api/v1/ai/transcribe"
)

// Limits and deadlines of the AI routes. BodyReadDeadline of the global chain skips /api/v1/ai (a stream must
// not be cut by it), so each route that reads a body arms its own.
const (
	// aiJSONBodyMax bounds the body of translate and test (the chat body has ai.ChatRequestMaxBytes).
	aiJSONBodyMax = 64 << 10
	// aiSummarizeBodyMax bounds the body of summarize: the formatted input is capped at
	// ai.SummarizeInputHardMaxChars (2 MiB), the rest is JSON overhead and names.
	aiSummarizeBodyMax = 4 << 20
	// The time a client may take to deliver a body.
	aiJSONBodyDeadline       = 15 * time.Second
	aiSummarizeBodyDeadline  = 30 * time.Second
	aiTranscribeBodyDeadline = 60 * time.Second
	// aiMultipartOverhead is what a multipart body may carry besides the audio (boundaries, headers, fields).
	aiMultipartOverhead = 256 << 10
	// aiMembershipEvery is how often a running stream checks that its session is still a member of the room.
	aiMembershipEvery = 5 * time.Second
	// aiProbeTimeout bounds /test and the models of a custom endpoint, whatever the client's budget is.
	aiProbeTimeout = 30 * time.Second
	// aiMaxFormParts and aiMaxFieldBytes bound the multipart parsing of /transcribe.
	aiMaxFormParts  = 8
	aiMaxFieldBytes = 512
	// aiSSEWriteTimeout is the per-write deadline of a stream (slow-reader protection, [03] 3.6 rule 4).
	aiSSEWriteTimeout = ai.DefaultRelayWriteTimeout
	// aiProviderCustom is the providerId of the caller's own (BYOK) endpoint.
	aiProviderCustom = "custom"
	// aiProviderBYOKLabel is the provider name in logs and in answers for a custom endpoint.
	aiProviderBYOKLabel = "custom"
)

var aiProviderIDRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// LiveMember is what the summary needs of a room member, read from the live membership: the role and the
// display name as the hub has them now (the apiToken carries the role it was issued with, which a later
// role.set makes stale).
type LiveMember struct {
	// Session is the session id of the member; it must be the session of the token.
	Session string
	Name    string
	Role    protocol.Role
}

// RoomMemberLookup is the port to the live membership of the rooms (implemented in cmd/server over
// room.RoomManager.Member: lock-free, it never enters a hub).
type RoomMemberLookup interface {
	// LiveMember returns the member peerID of roomID, or false when there is none.
	LiveMember(roomID, peerID string) (LiveMember, bool)
}

// AIOptions are the collaborators of the AI routes. Everything is required: RegisterAI panics on a missing one,
// like the other Register* functions.
type AIOptions struct {
	// RoomSession authenticates the Bearer apiToken (scope "ai") and checks the live membership.
	RoomSession *RoomSession
	// Config returns the current AI section (read-only snapshot, re-read at every request).
	Config func() *config.AIConfig
	// Gateway lists the providers and their models and runs the probes of the connection tester.
	Gateway *ai.Gateway
	// Chat, Translate, Summarize and Transcribe are the capabilities. The first three must have been built with
	// BYOK (ai.ChatServiceConfig.BYOK, ...) for a custom endpoint to work; without it they refuse it.
	//
	// Transcribe must be built WITHOUT ai.WithTranscribeLimiter: the handler spends the per-peer bucket itself,
	// before it reads the audio (a refusal must not cost the memory of an upload), and a limited service would
	// charge the same request twice.
	Chat       *ai.ChatService
	Translate  *ai.TranslateService
	Summarize  *ai.SummarizeService
	Transcribe *ai.TranscribeService
	// TranscribeMaxInFlight is the number of uploads of audio that may be in memory at once (the global cap of the
	// REST path, whatever the peer); zero is ai.DefaultTranscribeConcurrency. Beyond it a request is 503
	// server.busy before its body is read.
	TranscribeMaxInFlight int
	// BYOK parses the X-Aedes-BYOK-* headers and builds the client of a custom endpoint. The same instance
	// is given to the services.
	BYOK *ai.BYOK
	// Limiter is the one rate limiter of the gateway (shared with the WebSocket path).
	Limiter *ai.RateLimiter
	// Members is the live membership, for the role and the names of the summary.
	Members RoomMemberLookup
	// RateLimit is the HTTP rate class of the read-only routes (providers, models). The routes that cost
	// an upstream call are limited by the AI limiter instead, per capability.
	RateLimit Middleware
	// ClientIP returns the client address (false when unknown or degraded).
	ClientIP func(*http.Request) (netip.Addr, bool)
	// Logger receives the one line per request and the failures; nil is slog.Default().
	Logger *slog.Logger

	// Metrics receives the five metrics of [03] 3.11 (ai.Metrics; *observability.Metrics satisfies it). Optional: nil
	// counts nothing. The request is logged first and counted after, by the same code.
	Metrics ai.Metrics

	// BodyDeadline replaces the per-route time a client has to deliver a body (15 s JSON, 30 s summarize, 60 s
	// transcribe) when positive. cmd/server passes the hook that shortens the global deadline in its tests.
	BodyDeadline time.Duration

	// pingEvery is the heartbeat of the summary stream (zero is ai.DefaultStreamPing) and pingTicker the source of
	// its ticks (nil is a time.Ticker); tests set both, so that no test waits for the clock.
	pingEvery  time.Duration
	pingTicker func(time.Duration) (<-chan time.Time, func())
	// memberTicker is the source of the ticks of the membership check of a running stream (nil is a time.Ticker of
	// aiMembershipEvery); tests set it, so that no test waits for the clock.
	memberTicker func(time.Duration) (<-chan time.Time, func())
}

type aiAPI struct {
	AIOptions
	log *slog.Logger
	obs *ai.Observer

	mu           sync.Mutex
	transcribing map[string]struct{} // room/peer with a transcription in flight
	uploads      int                 // uploads of audio in flight, all peers
}

// RegisterAI mounts the seven routes on the AI group, behind the gates described at the top of this file.
func RegisterAI(rt *Router, o AIOptions) {
	var missing []string
	for name, absent := range map[string]bool{
		"RoomSession": o.RoomSession == nil, "Config": o.Config == nil, "Gateway": o.Gateway == nil, "Chat": o.Chat == nil,
		"Translate": o.Translate == nil, "Summarize": o.Summarize == nil, "Transcribe": o.Transcribe == nil,
		"BYOK": o.BYOK == nil, "Limiter": o.Limiter == nil, "Members": o.Members == nil,
		"RateLimit": o.RateLimit == nil, "ClientIP": o.ClientIP == nil,
	} {
		if absent {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		panic("api: RegisterAI requires " + strings.Join(missing, ", "))
	}
	a := &aiAPI{AIOptions: o, log: o.Logger, transcribing: map[string]struct{}{}}
	if a.log == nil {
		a.log = slog.Default()
	}
	a.obs = ai.NewObserver(o.Metrics)
	if a.pingEvery <= 0 {
		a.pingEvery = ai.DefaultStreamPing
	}
	if a.TranscribeMaxInFlight <= 0 {
		a.TranscribeMaxInFlight = ai.DefaultTranscribeConcurrency
	}
	// Every chain starts with the BYOK headers (first: Hold takes them out of the request, and a request that a gate
	// refuses never carries them either, [03] 4.3), then the body deadline, before any gate: a request that a gate
	// refuses is answered only after net/http has discarded what is left of its body, and that discard must be
	// bounded too (the global deadline skips /api/v1/ai: a stream must not be cut by it).
	gates := []Middleware{o.RoomSession.Middleware(auth.ScopeAI), a.requireEnabled}
	chain := func(first Middleware, deadline time.Duration, extra ...Middleware) chi.Router {
		if o.BodyDeadline > 0 {
			deadline = o.BodyDeadline
		}
		ms := append([]Middleware{first, bodyDeadline(deadline)}, gates...)
		return rt.AI.With(append(ms, extra...)...)
	}
	hold := Middleware(o.BYOK.Hold)
	byok := o.BYOK.Middleware(a.byokError)

	chain(dropBYOKHeaders, aiJSONBodyDeadline, o.RateLimit).Get(AIProvidersPath, a.providers)
	chain(hold, aiJSONBodyDeadline, byok, o.RateLimit).Get(AIModelsPath, a.models)
	chain(hold, aiJSONBodyDeadline, byok).Post(AIChatPath, a.chat)
	chain(hold, aiJSONBodyDeadline, byok).Post(AITestPath, a.test)
	chain(hold, aiSummarizeBodyDeadline, byok).Post(AISummarizePath, a.summarize)
	chain(hold, aiJSONBodyDeadline, byok).Post(AITranslatePath, a.translate)
	chain(hold, aiTranscribeBodyDeadline, byok).Post(AITranscribePath, a.transcribe)
}

// requireEnabled answers 503 ai.disabled when the master switch is off. It runs after RoomSession, so that
// the state of the switch cannot be probed without a session.
func (a *aiAPI) requireEnabled(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if cfg := a.Config(); cfg == nil || !cfg.Enabled {
			WriteError(w, r, protocol.CodeAIDisabled, "AI features are disabled on this server.", nil)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// dropBYOKHeaders removes the BYOK headers of a route that ignores them, without parsing them.
func dropBYOKHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Del(ai.HeaderBYOKBaseURL)
		r.Header.Del(ai.HeaderBYOKKey)
		next.ServeHTTP(w, r)
	})
}

// byokError answers a refused BYOK request. Only the stable code and, for an address, the reason are said:
// never the address, the key or what the policy saw.
func (a *aiAPI) byokError(w http.ResponseWriter, r *http.Request, err error) {
	var be *ai.BYOKError
	if !errors.As(err, &be) {
		WriteError(w, r, protocol.CodeInternal, "", nil)
		return
	}
	switch be.Code {
	case protocol.CodeAIBYOKDisabled:
		WriteError(w, r, be.Code, "Custom AI endpoints are disabled on this server.", nil)
	case protocol.CodeAIBYOKURLRejected:
		var details map[string]any
		if be.Reason != "" {
			details = map[string]any{"reason": be.Reason}
		}
		WriteError(w, r, be.Code, "The endpoint address is not allowed.", details)
	case protocol.CodeAIBYOKInvalidKey:
		WriteError(w, r, be.Code, "The API key is not valid.", nil)
	default:
		WriteError(w, r, protocol.CodeInternal, "", nil)
	}
}

// ---- one request ----------------------------------------------------------------------------------

// aiCall is the context of one request: the verified identity, the logger and the outcome that the one log
// line reports.
type aiCall struct {
	a          *aiAPI
	w          http.ResponseWriter
	r          *http.Request // carries the identity in its context
	claims     auth.APIClaims
	ip         string
	capability string
	start      time.Time
	byok       bool

	provider, model string // set by the handler once resolved; the model of a custom endpoint is never kept
	code            protocol.ErrorCode
	attrs           []slog.Attr
	call            *ai.Call // the metrics of the request; counted by finish, after the log line
}

// begin identifies the caller. It returns nil when the answer is already written.
func (a *aiAPI) begin(w http.ResponseWriter, r *http.Request, capability string) *aiCall {
	claims, ok := RoomSessionFrom(r.Context())
	if !ok { // the gate did not run: never serve
		WriteError(w, r, protocol.CodeAuthUnauthorized, "Authentication required.", nil)
		return nil
	}
	ip := "peer:" + claims.PeerID // no shared bucket for clients whose address is unknown
	if addr, ok := a.ClientIP(r); ok {
		ip = auth.LimiterIPKey(addr)
	}
	c := &aiCall{a: a, w: w, r: r, claims: claims, ip: ip, capability: capability, start: time.Now(), call: a.obs.Begin(capability, ai.TransportREST)}
	_, c.byok = ai.BYOKFromContext(r.Context())
	if c.byok {
		c.provider = aiProviderBYOKLabel
		c.call.SetBYOK()
	}
	return c
}

// withIdentity adds the room and the peer of the token to ctx, for the logs of the request and of the services.
func (c *aiCall) withIdentity(ctx context.Context) context.Context {
	return logging.WithPeerID(logging.WithRoomID(ctx, c.claims.Room), c.claims.PeerID)
}

// label sets the provider the metrics count the request under: the configured provider that a request for the
// capability naming `requested` (or none) would use, "other" when there is none; a custom endpoint is "byok".
// The id is never the caller's text.
func (c *aiCall) label(capability ai.Capability, requested string) {
	if !c.byok {
		c.call.SetProvider(c.a.Gateway.ProviderIDFor(capability, requested))
	}
}

// stayWhileMember returns ctx ending when the session stops being a member of the room (it left, was kicked or its
// grace expired): the token and the membership are checked when a request starts, and a stream outlives that check
// by minutes, so a peer that is gone must not keep an upstream call running for the room's budget. The check runs
// every aiMembershipEvery. The returned stop ends the watcher and waits for it; call it when the handler ends.
func (c *aiCall) stayWhileMember(ctx context.Context) (context.Context, func()) {
	ctx, cancel := context.WithCancel(ctx)
	newTicker := c.a.memberTicker
	if newTicker == nil {
		newTicker = func(d time.Duration) (<-chan time.Time, func()) {
			t := time.NewTicker(d)
			return t.C, t.Stop
		}
	}
	tick, stopTick := newTicker(aiMembershipEvery)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick:
				if m, ok := c.a.Members.LiveMember(c.claims.Room, c.claims.PeerID); !ok || m.Session != c.claims.SessionID {
					cancel()
					return
				}
			}
		}
	}()
	return ctx, func() {
		cancel()
		stopTick()
		<-done
	}
}

// finish writes the one INFO line of the request, then counts it.
func (c *aiCall) finish(ctx context.Context) {
	attrs := []slog.Attr{slog.String("capability", c.capability), slog.String("transport", "rest"), logging.DurationMS(time.Since(c.start))}
	if c.provider != "" {
		attrs = append(attrs, slog.String("provider", c.provider))
	}
	if c.model != "" && !c.byok {
		attrs = append(attrs, slog.String("model", c.model))
	}
	if c.code != "" {
		attrs = append(attrs, logging.ErrCode(c.code))
	}
	if a, ok := c.call.TTFTAttr(); ok {
		attrs = append(attrs, a)
	}
	attrs = append(attrs, c.attrs...)
	logging.FromContext(ctx, c.a.log).LogAttrs(ctx, slog.LevelInfo, "ai request", attrs...)
	c.call.Record(c.code) // after the line: whoever waits for the counter finds it
}

// byokProvider refuses a body that names a server provider while the request carries a custom endpoint: the
// two are exclusive ([04]: `aedes.provider` must then be absent or `custom`).
func (c *aiCall) byokProvider(providerID, field string) bool {
	if c.byok && providerID != "" && providerID != aiProviderCustom {
		c.reject(protocol.NewError(protocol.CodeAPIValidationFailed, field, "A custom endpoint cannot be combined with a server provider."))
		return false
	}
	return true
}

// reject answers a coded error (WriteErrorFrom keeps its code, message and field).
func (c *aiCall) reject(err error) {
	c.code = protocol.CodeOf(err)
	WriteErrorFrom(c.w, c.r, c.a.log, err)
}

// failMapped answers err through the mapping of its capability (fixed messages, never the text of the error).
func (c *aiCall) failMapped(ctx context.Context, err error, m ai.ChatErrorMapping, extra map[string]any) {
	c.code = m.Code
	if m.HTTPStatus == 0 { // cancelled
		if ctx.Err() != nil {
			return // the client is gone: nobody to tell
		}
		WriteError(c.w, c.r, protocol.CodeAICancelled, m.Message, nil)
		return
	}
	details := map[string]any{}
	for k, v := range extra {
		details[k] = v
	}
	if m.Field != "" {
		details["field"] = m.Field
	}
	if m.Scope != "" {
		details["scope"] = m.Scope
	}
	if m.Code == protocol.CodeAIUpstreamTimeout && m.Reason != "" {
		details["reason"] = m.Reason
	}
	if m.Rate != nil {
		setRateHeaders(c.w, *m.Rate)
	}
	var opts []ErrorOption
	if m.RetryAfter > 0 {
		opts = append(opts, WithRetryAfter(m.RetryAfter))
	}
	if m.Code == protocol.CodeAIRoleNotAllowed { // 422 for a message role, 403 for a summary: the mapping knows
		opts = append(opts, WithStatus(m.HTTPStatus))
	}
	if m.Code == protocol.CodeInternal {
		logging.FromContext(ctx, c.a.log).ErrorContext(ctx, "ai request failed", slog.String("error_type", fmt.Sprintf("%T", err)))
	}
	if len(details) == 0 {
		details = nil
	}
	WriteError(c.w, c.r, m.Code, m.Message, details, opts...)
}

func (c *aiCall) fail(ctx context.Context, err error) {
	c.failMapped(ctx, err, ai.MapChatError(err), nil)
}

func (c *aiCall) failTranslate(ctx context.Context, err error) {
	c.failMapped(ctx, err, ai.MapTranslateError(err), nil)
}

func (c *aiCall) failSummarize(ctx context.Context, err error) {
	m := ai.MapSummarizeError(err)
	var extra map[string]any
	if m.MaxInputChars > 0 {
		extra = map[string]any{"max_input_chars": m.MaxInputChars}
	}
	c.failMapped(ctx, err, m.ChatErrorMapping, extra)
}

// refuse answers a refusal of the rate limiter.
func (c *aiCall) refuse(d ai.RateDecision) {
	c.code = d.Code
	setRateHeaders(c.w, d)
	msg := "AI request rate exceeded"
	if b := d.ErrorBody(); b != nil {
		msg = b.Message
	}
	WriteError(c.w, c.r, d.Code, msg, map[string]any{"scope": d.DetailsScope()}, WithRetryAfter(d.RetryAfter))
}

// setRateHeaders sets RateLimit-Limit/-Remaining/-Reset from the most restrictive bucket the request met.
func setRateHeaders(w http.ResponseWriter, d ai.RateDecision) {
	if d.Limit <= 0 {
		return
	}
	h := w.Header()
	h.Set("RateLimit-Limit", strconv.Itoa(d.Limit))
	h.Set("RateLimit-Remaining", strconv.Itoa(d.Remaining))
	h.Set("RateLimit-Reset", strconv.Itoa(d.ResetSeconds()))
}

// ---- bodies ---------------------------------------------------------------------------------------

type aiBodyKey struct{}

// bodyDeadline is the first middleware of every AI route. It gives the client d to deliver the body: the read
// deadline of the connection is set now and lifted ONLY when the body has been read up to its EOF, by the wrapper
// of the body and by nobody else: a handler that stops reading earlier (a refusal, a decoder that stopped at the
// end of its value, a multipart parser that stopped at its closing boundary: see endBody) leaves it armed, so that
// what net/http discards before it answers is bounded and the connection is closed when it fires. This is what
// stops a client that sends the headers and trickles the body, or declares a body longer than the one it sends.
// (A deadline lifted at EOF cannot cancel a stream that outlives it; one lifted earlier would leave the discard
// unbounded.)
// A writer without deadline support (a test recorder) and a request without a body are passed through.
func bodyDeadline(d time.Duration) Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Body != nil && r.Body != http.NoBody {
				if b := armBodyDeadline(w, r, d); b != nil {
					r = r.WithContext(context.WithValue(r.Context(), aiBodyKey{}, b))
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

// aiEpilogueMax is how many bytes may follow the closing boundary of a multipart body (the final CRLF and, at
// most, a short epilogue).
const aiEpilogueMax = 4 << 10

// endBody reads what is left of the body of r up to its EOF, under the deadline that bodyDeadline armed: the
// multipart reader stops at the closing boundary, and a request whose Content-Length declares more than it sent
// must not get through (it is answered only after net/http has discarded the rest, and that would be unbounded
// once the deadline is lifted). More than aiEpilogueMax bytes, or a read that fails, is a 400. Reaching the EOF
// lifts the deadline (the wrapper does it).
func endBody(r *http.Request) error {
	if _, ok := r.Context().Value(aiBodyKey{}).(*aiDeadlineBody); !ok {
		return nil // no deadline armed (a writer that cannot take one): nothing to bound
	}
	n, err := io.Copy(io.Discard, io.LimitReader(r.Body, aiEpilogueMax+1))
	if err != nil {
		return decodeMultipartError(err)
	}
	if n > aiEpilogueMax {
		return protocol.NewError(protocol.CodeAPIBadRequest, "", "Request body has data after the form.")
	}
	return nil
}

// armBodyDeadline sets the read deadline to now+d and wraps the body so that the end of the body lifts it. It
// returns nil when the writer cannot take a deadline.
func armBodyDeadline(w http.ResponseWriter, r *http.Request, d time.Duration) *aiDeadlineBody {
	rc := http.NewResponseController(w)
	if err := rc.SetReadDeadline(time.Now().Add(d)); err != nil {
		return nil
	}
	b := &aiDeadlineBody{ReadCloser: r.Body, rc: rc, w: w}
	r.Body = b
	return b
}

// aiDeadlineBody lifts the read deadline at the end of the body and marks the response "Connection: close" when
// the deadline is what ended it (a client that trickles its body does not keep the connection).
type aiDeadlineBody struct {
	io.ReadCloser
	rc   *http.ResponseController
	w    http.ResponseWriter
	once sync.Once
}

func (b *aiDeadlineBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	switch {
	case errors.Is(err, io.EOF):
		b.lift()
	case errors.Is(err, os.ErrDeadlineExceeded):
		b.w.Header().Set("Connection", "close")
	}
	return n, err
}

func (b *aiDeadlineBody) lift() { b.once.Do(func() { _ = b.rc.SetReadDeadline(time.Time{}) }) }

func aiIsJSON(r *http.Request) bool {
	mt, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	return err == nil && mt == "application/json" && (params["charset"] == "" || strings.EqualFold(params["charset"], "utf-8"))
}

// bodyError turns the errors of the body readers into the answers [04] lists for the AI routes: a body that is
// not JSON is a 400 (no AI route lists a 415 but /transcribe), and where the route lists no 413 (translate, test:
// their text is bounded far below the limit) a body over the limit is a 422.
func bodyError(err error, tooLargeIs413 bool) error {
	switch protocol.CodeOf(err) {
	case protocol.CodeAPIUnsupportedMediaType:
		return protocol.NewError(protocol.CodeAPIBadRequest, "", "Content-Type must be application/json.")
	case protocol.CodeAPIPayloadTooLarge:
		if !tooLargeIs413 {
			return protocol.NewError(protocol.CodeAPIValidationFailed, "", "Request body is too large.")
		}
	}
	return err
}

// readJSON reads the whole JSON body of r under max bytes. The body deadline stays armed on every failure.
func readJSON(w http.ResponseWriter, r *http.Request, max int64) ([]byte, error) {
	if !aiIsJSON(r) {
		return nil, bodyError(protocol.NewError(protocol.CodeAPIUnsupportedMediaType, "", ""), true)
	}
	if err := LimitBody(w, r, max); err != nil {
		return nil, err
	}
	b, err := io.ReadAll(r.Body) // up to the EOF, which lifts the deadline
	if err != nil {
		return nil, decodeError(err)
	}
	return b, nil
}

// decodeAIBody is DecodeJSON with the answers of bodyError. DecodeJSON succeeds only after it has read the body up
// to its EOF (which lifts the deadline); on any failure the deadline stays armed.
func decodeAIBody(w http.ResponseWriter, r *http.Request, dst any, max int64, tooLargeIs413 bool) error {
	if !aiIsJSON(r) {
		return bodyError(protocol.NewError(protocol.CodeAPIUnsupportedMediaType, "", ""), tooLargeIs413)
	}
	if err := DecodeJSON(w, r, dst, max); err != nil {
		return bodyError(err, tooLargeIs413)
	}
	return nil
}

// ---- GET /api/v1/ai/providers ---------------------------------------------------------------------

type aiBYOKInfo struct {
	Enabled                bool     `json:"enabled"`
	AllowHTTP              bool     `json:"allow_http"`
	AllowedBaseURLPatterns []string `json:"allowed_base_url_patterns"`
}

type aiFeatures struct {
	Chat        aiChatFeature       `json:"chat"`
	Translation aiTranslateFeature  `json:"translation"`
	Transcribe  aiTranscribeFeature `json:"transcribe"`
	Summarize   aiSummarizeFeature  `json:"summarize"`
}

type aiChatFeature struct {
	Enabled        bool `json:"enabled"`
	AllowBroadcast bool `json:"allow_broadcast"`
}

type aiTranslateFeature struct {
	Enabled   bool          `json:"enabled"`
	MaxChars  int           `json:"max_chars"`
	Languages []ai.Language `json:"languages"`
}

type aiTranscribeFeature struct {
	Enabled       bool  `json:"enabled"`
	SegmentSecond int   `json:"segment_seconds"`
	MaxAudioBytes int64 `json:"max_audio_bytes"`
}

type aiSummarizeFeature struct {
	Enabled       bool `json:"enabled"`
	PresenterOnly bool `json:"presenter_only"`
}

// AIProvidersResponse is the body of GET /api/v1/ai/providers (schema AIProvidersResponse of [04]). Its
// providers are ai.ProviderInfo, the one representation of a provider that may leave the server: id, name,
// default model, models, whether the server holds a key, capabilities. There is no field that could carry a key
// or an address.
type AIProvidersResponse struct {
	Enabled         bool              `json:"enabled"`
	DefaultProvider *string           `json:"default_provider"`
	BYOK            aiBYOKInfo        `json:"byok"`
	Features        aiFeatures        `json:"features"`
	Providers       []ai.ProviderInfo `json:"providers"`
}

func (a *aiAPI) providers(w http.ResponseWriter, r *http.Request) {
	c := a.begin(w, r, "providers")
	if c == nil {
		return
	}
	ctx := c.withIdentity(r.Context())
	pub := a.Gateway.Public()
	cfg := a.Config()
	maxAudio := cfg.Capabilities.Transcribe.MaxAudioBytes
	if maxAudio <= 0 || maxAudio > ai.TranscribeMaxAudioBytes {
		maxAudio = ai.TranscribeMaxAudioBytes
	}
	maxChars := cfg.Capabilities.Translate.MaxChars
	if maxChars <= 0 {
		maxChars = protocol.TranslateCharsMaxDefault
	}
	resp := AIProvidersResponse{
		Enabled:         pub.Enabled,
		DefaultProvider: pub.DefaultProvider,
		BYOK: aiBYOKInfo{
			Enabled: cfg.BYOK.IsEnabled(), AllowHTTP: cfg.BYOK.AllowHTTP,
			AllowedBaseURLPatterns: append([]string{}, cfg.BYOK.AllowedBaseURLPatterns...),
		},
		Features: aiFeatures{
			Chat: aiChatFeature{Enabled: cfg.Capabilities.Chat.Enabled, AllowBroadcast: cfg.Capabilities.Chat.AllowBroadcast},
			Translation: aiTranslateFeature{
				Enabled: cfg.Capabilities.Translate.Enabled, MaxChars: maxChars,
				Languages: ai.TranslateLanguages(cfg.Capabilities.Translate.Languages),
			},
			Transcribe: aiTranscribeFeature{
				Enabled: cfg.Capabilities.Transcribe.Enabled, SegmentSecond: cfg.Capabilities.Transcribe.SegmentSeconds, MaxAudioBytes: maxAudio,
			},
			Summarize: aiSummarizeFeature{Enabled: cfg.Capabilities.Summarize.Enabled, PresenterOnly: cfg.Capabilities.Summarize.PresenterOnly},
		},
		Providers: pub.Providers,
	}
	if resp.Providers == nil {
		resp.Providers = []ai.ProviderInfo{}
	}
	writeJSON(c.w, c.r, resp)
	c.finish(ctx)
}

// ---- GET /api/v1/ai/providers/{providerId}/models -------------------------------------------------

type aiModel struct {
	ID      string `json:"id"`
	OwnedBy string `json:"owned_by,omitempty"`
}

// AIModelsResponse is the body of GET /api/v1/ai/providers/{providerId}/models (schema ModelsResponse).
type AIModelsResponse struct {
	Provider string    `json:"provider"`
	Source   string    `json:"source"`
	CachedAt string    `json:"cached_at,omitempty"`
	Stale    bool      `json:"stale"`
	Models   []aiModel `json:"models"`
}

func (a *aiAPI) models(w http.ResponseWriter, r *http.Request) {
	c := a.begin(w, r, "models")
	if c == nil {
		return
	}
	ctx := c.withIdentity(r.Context())
	defer c.finish(ctx)
	id := chi.URLParam(r, "providerId")
	if !aiProviderIDRE.MatchString(id) {
		c.code = protocol.CodeAIProviderUnknown
		WriteError(w, c.r, protocol.CodeAIProviderUnknown, "Unknown provider.", nil)
		return
	}
	if id == aiProviderCustom {
		a.customModels(ctx, c)
		return
	}
	c.provider = id
	if _, known := a.Gateway.Registry().Get(id); known {
		c.call.SetProvider(id)
	}
	// A server provider has no capability bucket of its own: only the address is limited.
	d := a.Limiter.Allow(ai.RateRequest{Capability: config.AICapModels, NoCapabilityLimit: true, IP: c.ip, RoomID: c.claims.Room, PeerID: c.claims.PeerID})
	if !d.Allowed {
		c.refuse(d)
		return
	}
	setRateHeaders(w, d)
	ctx, cancel := context.WithTimeout(ctx, aiProbeTimeout)
	defer cancel()
	list, err := a.Gateway.ModelList(ctx, id)
	if err != nil {
		c.fail(ctx, err)
		return
	}
	resp := AIModelsResponse{Provider: id, Source: list.Source, Stale: list.Stale, Models: cleanModels(list.Models)}
	if !list.CachedAt.IsZero() {
		resp.CachedAt = list.CachedAt.UTC().Format(time.RFC3339)
	}
	writeJSON(w, c.r, resp)
}

// customModels lists the models of the caller's own endpoint: never cached, limited with the `test` bucket,
// only while models_probe is on.
func (a *aiAPI) customModels(ctx context.Context, c *aiCall) {
	creds, ok := ai.BYOKFromContext(ctx)
	if !ok {
		c.code = protocol.CodeAPIBadRequest
		WriteError(c.w, c.r, protocol.CodeAPIBadRequest, "The custom endpoint needs the X-Aedes-BYOK-Base-URL header.", map[string]any{"field": ai.HeaderBYOKBaseURL})
		return
	}
	if !a.Config().BYOK.ProbeModels() {
		c.fail(ctx, protocol.NewError(protocol.CodeAICapabilityDisabled, "models", "model probing is disabled"))
		return
	}
	d := a.Limiter.Allow(ai.RateRequest{Capability: ai.RateCapTest, IP: c.ip, RoomID: c.claims.Room, PeerID: c.claims.PeerID})
	if !d.Allowed {
		c.refuse(d)
		return
	}
	setRateHeaders(c.w, d)
	client, err := a.BYOK.NewClient(creds)
	if err != nil {
		c.fail(ctx, err)
		return
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(ctx, aiProbeTimeout)
	defer cancel()
	ms, err := client.Models(ctx)
	if err != nil {
		c.fail(ctx, err)
		return
	}
	writeJSON(c.w, c.r, AIModelsResponse{Provider: aiProviderCustom, Source: ai.ModelsSourceUpstream, Models: cleanModels(ms)})
}

// cleanModels validates what an upstream listed: an id that is empty, over-long, not UTF-8 or carrying control
// or space characters is dropped (never cut: a cut id would name a model that does not exist); the rest is
// deduplicated, sorted by id and capped. The result is never nil.
func cleanModels(in []ai.Model) []aiModel {
	seen := make(map[string]struct{}, len(in))
	out := make([]aiModel, 0, min(len(in), ai.ModelsMaxEntries))
	for _, m := range in {
		if !validModelID(m.ID) {
			continue
		}
		if _, dup := seen[m.ID]; dup {
			continue
		}
		seen[m.ID] = struct{}{}
		out = append(out, aiModel{ID: m.ID, OwnedBy: cleanOwner(m.OwnedBy)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	if len(out) > ai.ModelsMaxEntries {
		out = out[:ai.ModelsMaxEntries]
	}
	return out
}

func validModelID(id string) bool {
	if id == "" || len(id) > ai.ModelIDMaxLen || !utf8.ValidString(id) {
		return false
	}
	return !strings.ContainsFunc(id, func(r rune) bool {
		return unicode.IsControl(r) || unicode.IsSpace(r) || unicode.Is(unicode.Cf, r) || r == utf8.RuneError
	})
}

func cleanOwner(s string) string {
	if !utf8.ValidString(s) {
		return ""
	}
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, s)
	if len(s) > 128 {
		s = strings.ToValidUTF8(s[:128], "")
	}
	return s
}

// ---- POST /api/v1/ai/chat/completions -------------------------------------------------------------

type aiChatUsage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
}

func usageOf(u *ai.Usage) *aiChatUsage {
	if u == nil {
		return nil
	}
	return &aiChatUsage{PromptTokens: u.PromptTokens, CompletionTokens: u.CompletionTokens, TotalTokens: u.TotalTokens}
}

type aiChatCompletion struct {
	ID      string         `json:"id"`
	Object  string         `json:"object"`
	Created int64          `json:"created"`
	Model   string         `json:"model"`
	Choices []aiChatChoice `json:"choices"`
	Usage   *aiChatUsage   `json:"usage,omitempty"`
}

type aiChatChoice struct {
	Index        int           `json:"index"`
	Message      aiChatMessage `json:"message"`
	FinishReason string        `json:"finish_reason"`
}

type aiChatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

func (a *aiAPI) chat(w http.ResponseWriter, r *http.Request) {
	c := a.begin(w, r, "chat")
	if c == nil {
		return
	}
	ctx := c.withIdentity(r.Context())
	defer c.finish(ctx)
	c.label(ai.CapChat, "")             // what a refusal before the body is counted under: the default provider of the capability
	ctx, stop := c.stayWhileMember(ctx) // a peer that leaves ends its stream
	defer stop()
	body, err := readJSON(w, c.r, ai.ChatRequestMaxBytes)
	if err != nil {
		c.reject(err)
		return
	}
	in, stream, err := ai.ParseChatRequest(body)
	if err != nil {
		c.fail(ctx, err)
		return
	}
	c.label(ai.CapChat, in.ProviderID)
	if !c.byokProvider(in.ProviderID, "aedes.provider") {
		return
	}
	in.IP, in.RoomID, in.PeerID, in.RequestID = c.ip, c.claims.Room, c.claims.PeerID, logging.RequestID(ctx)
	run, err := a.Chat.Start(ctx, in)
	if err != nil {
		c.fail(ctx, err)
		return
	}
	defer run.Close() // settles the budget, frees the stream slot, closes the upstream and a custom client
	c.provider, c.model = cmpProvider(c, run.ProviderID()), run.Model()
	if err := run.Open(ctx); err != nil {
		c.fail(ctx, err)
		return
	}
	setRateHeaders(w, run.Rate())

	if stream {
		c.call.StreamStarted()
		res, err := run.Relay(ctx, w, ai.RelayOptions{RequestID: logging.RequestID(ctx), KeepAlive: c.r.ProtoMajor == 1})
		c.call.AddUsage(res.Usage)
		c.call.FirstToken(res.FirstToken)
		if errors.Is(err, ai.ErrStreamingUnsupported) { // nothing was committed
			c.fail(ctx, err)
			return
		}
		if err != nil { // after the first byte the error frame (or the silence of a gone client) is all there is
			c.code = ai.MapError(err).Code
		}
		return
	}
	res, err := run.Drain(ctx, func(string) error { return nil })
	c.call.AddUsage(res.Usage)
	c.call.FirstToken(res.FirstToken)
	if err != nil {
		c.fail(ctx, err)
		return
	}
	finish := res.FinishReason
	if finish == "" {
		finish = "stop"
	}
	writeJSON(w, c.r, aiChatCompletion{
		ID: "aedes-" + logging.NewID(), Object: "chat.completion", Created: time.Now().Unix(), Model: res.Model,
		Choices: []aiChatChoice{{Index: 0, Message: aiChatMessage{Role: "assistant", Content: res.Text}, FinishReason: finish}},
		Usage:   usageOf(res.Usage),
	})
}

// cmpProvider is the provider id for the log and the answers: the server provider's id, "custom" for BYOK.
func cmpProvider(c *aiCall, id string) string {
	if c.byok || id == "" {
		return aiProviderBYOKLabel
	}
	return id
}

// ---- POST /api/v1/ai/test -------------------------------------------------------------------------

// AITestResponse is the body of POST /api/v1/ai/test (schema AITestResponse).
type AITestResponse struct {
	OK              bool       `json:"ok"`
	LatencyMS       int64      `json:"latency_ms"`
	ModelsLatencyMS *int64     `json:"models_latency_ms,omitempty"`
	ChatLatencyMS   *int64     `json:"chat_latency_ms,omitempty"`
	ModelCount      int        `json:"model_count"`
	Models          []string   `json:"models"`
	ModelsSource    string     `json:"models_source,omitempty"`
	Warnings        []string   `json:"warnings"`
	Error           *RESTError `json:"error,omitempty"`
}

type aiTestBody struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
	Probe    string `json:"probe"`
}

const (
	aiProbeModels = "models"
	aiProbeChat   = "chat"
)

func (a *aiAPI) test(w http.ResponseWriter, r *http.Request) {
	c := a.begin(w, r, "test")
	if c == nil {
		return
	}
	ctx := c.withIdentity(r.Context())
	defer c.finish(ctx)
	var body aiTestBody
	if err := decodeAIBody(w, c.r, &body, aiJSONBodyMax, false); err != nil {
		c.reject(err)
		return
	}
	switch body.Probe {
	case "":
		c.reject(protocol.NewError(protocol.CodeAPIBadRequest, "probe", "probe is required (models or chat)."))
		return
	case aiProbeModels, aiProbeChat:
	default:
		c.reject(protocol.NewError(protocol.CodeAPIValidationFailed, "probe", "probe must be models or chat."))
		return
	}
	if !c.byokProvider(body.Provider, "provider") {
		return
	}
	cfg := a.Config()
	creds, byok := ai.BYOKFromContext(ctx)

	// What is probed, and what is refused as a policy failure before any upstream call.
	var (
		listModels func(context.Context) (models []ai.Model, source string, took time.Duration, err error)
		probeChat  func(context.Context, string) error
	)
	if byok {
		if body.Probe == aiProbeModels && !cfg.BYOK.ProbeModels() {
			c.fail(ctx, protocol.NewError(protocol.CodeAICapabilityDisabled, "models", "model probing is disabled"))
			return
		}
		if body.Probe == aiProbeChat && body.Model == "" && !cfg.BYOK.ProbeModels() {
			c.reject(protocol.NewError(protocol.CodeAPIValidationFailed, "model", "model is required with a custom endpoint."))
			return
		}
	} else {
		id := body.Provider
		if id == "" {
			if d := a.Gateway.Registry().Default(); d != nil {
				id = d.Info().ID
			}
		}
		if _, ok := a.Gateway.Registry().Get(id); !ok || !aiProviderIDRE.MatchString(id) || id == aiProviderCustom {
			c.fail(ctx, protocol.NewError(protocol.CodeAIProviderUnknown, "provider", "unknown provider"))
			return
		}
		c.provider = id
		// A connection test must touch the upstream: GET /models goes out whatever the list says (static) or the
		// cache holds, through the client and without writing the shared cache; the list shown is the provider's.
		listModels = func(ctx context.Context) ([]ai.Model, string, time.Duration, error) {
			if p, _ := a.Gateway.Registry().Get(id); p == nil || !p.Has(ai.CapModels) {
				return nil, "", 0, protocol.NewError(protocol.CodeAICapabilityDisabled, "models", "model listing is not offered by the provider")
			}
			t := time.Now()
			if err := a.Gateway.Registry().Probe(ctx, id); err != nil {
				return nil, "", time.Since(t), err
			}
			took := time.Since(t)
			l, err := a.Gateway.ModelList(ctx, id)
			return l.Models, l.Source, took, err
		}
		probeChat = func(ctx context.Context, model string) error {
			resp, err := a.Gateway.Chat(ctx, ai.CapChat, id, aiPingRequest(c, ctx, model))
			_ = resp.Close()
			return err
		}
	}
	d := a.Limiter.Allow(ai.RateRequest{Capability: ai.RateCapTest, IP: c.ip, RoomID: c.claims.Room, PeerID: c.claims.PeerID})
	if !d.Allowed {
		c.refuse(d)
		return
	}
	setRateHeaders(w, d)
	if byok {
		client, err := a.BYOK.NewClient(creds)
		if err != nil {
			c.fail(ctx, err)
			return
		}
		defer client.Close()
		listModels = func(ctx context.Context) ([]ai.Model, string, time.Duration, error) {
			t := time.Now()
			ms, err := client.Models(ctx)
			return ms, ai.ModelsSourceUpstream, time.Since(t), err
		}
		probeChat = func(ctx context.Context, model string) error {
			resp, err := client.Chat(ctx, aiPingRequest(c, ctx, model))
			_ = resp.Close()
			return err
		}
	}

	ctx, cancel := context.WithTimeout(ctx, aiProbeTimeout)
	defer cancel()
	res := AITestResponse{Models: []string{}, Warnings: []string{}}
	started := time.Now()
	ms := func(t time.Time) *int64 { return ptr(time.Since(t).Milliseconds()) }
	var upstreamErr error
	probeModels := !byok || cfg.BYOK.ProbeModels()
	model := body.Model
	if probeModels {
		list, source, took, err := listModels(ctx)
		res.ModelsLatencyMS = ptr(took.Milliseconds())
		if err != nil {
			upstreamErr = err
		} else {
			cleaned := cleanModels(list)
			for _, m := range cleaned {
				res.Models = append(res.Models, m.ID)
			}
			res.ModelCount, res.ModelsSource = len(cleaned), source
			if len(cleaned) == 0 {
				res.Warnings = append(res.Warnings, "The endpoint listed no models.")
			}
			if model == "" && byok && len(res.Models) > 0 {
				model = res.Models[0]
			}
		}
	}
	if upstreamErr == nil && body.Probe == aiProbeChat {
		if model == "" && byok {
			c.reject(protocol.NewError(protocol.CodeAPIValidationFailed, "model", "model is required with a custom endpoint."))
			return
		}
		t0 := time.Now()
		upstreamErr = probeChat(ctx, model)
		res.ChatLatencyMS = ms(t0)
	}
	res.LatencyMS = time.Since(started).Milliseconds()
	if upstreamErr != nil {
		m := ai.MapChatError(upstreamErr)
		if !strings.HasPrefix(string(m.Code), "ai.upstream_") && m.Code != protocol.CodeAIContentRejected {
			c.fail(ctx, upstreamErr) // a policy failure (provider, capability, SSRF, cancelled...): a real status
			return
		}
		c.code = m.Code
		details := map[string]any{}
		var ue *ai.UpstreamError
		if errors.As(upstreamErr, &ue) && ue.Status > 0 {
			details["upstream_status"] = ue.Status
		}
		if m.Reason != "" && m.Code == protocol.CodeAIUpstreamTimeout {
			details["reason"] = m.Reason
		}
		if len(details) == 0 {
			details = nil
		}
		res.Error = &RESTError{Code: m.Code, Message: m.Message, Details: details, RequestID: requestID(w, c.r)}
	} else {
		res.OK = true
	}
	writeJSON(w, c.r, res)
}

func ptr[T any](v T) *T { return &v }

// aiPingRequest is the 1-token probe of the connection tester: a fixed message, no system prompt, not streamed.
func aiPingRequest(c *aiCall, ctx context.Context, model string) ai.ChatRequest {
	return ai.ChatRequest{
		Messages: []ai.Message{{Role: "user", Content: "ping"}},
		Params:   ai.GenParams{Model: model, MaxTokens: 1},
		Meta:     ai.RequestMeta{Capability: ai.CapChat, RoomID: c.claims.Room, PeerID: c.claims.PeerID, RequestID: logging.RequestID(ctx)},
	}
}

// ---- POST /api/v1/ai/translate --------------------------------------------------------------------

type aiTranslateBody struct {
	Text           string `json:"text"`
	TargetLanguage string `json:"targetLanguage"`
	SourceLanguage string `json:"sourceLanguage"`
	Provider       string `json:"provider"`
	Model          string `json:"model"`
}

// AITranslateResponse is the body of POST /api/v1/ai/translate (schema TranslateResponse).
type AITranslateResponse struct {
	Text           string `json:"text"`
	TargetLanguage string `json:"targetLanguage"`
	Provider       string `json:"provider,omitempty"`
	Model          string `json:"model,omitempty"`
}

func (a *aiAPI) translate(w http.ResponseWriter, r *http.Request) {
	c := a.begin(w, r, "translate")
	if c == nil {
		return
	}
	ctx := c.withIdentity(r.Context())
	defer c.finish(ctx)
	c.label(ai.CapTranslate, "") // what a refusal before the body is counted under: the default provider of the capability
	var body aiTranslateBody
	if err := decodeAIBody(w, c.r, &body, aiJSONBodyMax, false); err != nil {
		c.reject(err)
		return
	}
	c.label(ai.CapTranslate, body.Provider)
	if !c.byokProvider(body.Provider, "provider") {
		return
	}
	res, err := a.Translate.Translate(ctx, ai.TranslateInput{
		Text: body.Text, TargetLanguage: body.TargetLanguage, SourceLanguage: body.SourceLanguage,
		ProviderID: body.Provider, Model: body.Model,
		IP: c.ip, RoomID: c.claims.Room, PeerID: c.claims.PeerID, RequestID: logging.RequestID(ctx),
	})
	if err != nil {
		c.failTranslate(ctx, err)
		return
	}
	c.provider, c.model = cmpProvider(c, res.Provider), res.Model
	if u := res.Usage; u != (ai.Usage{}) { // nothing is counted that the upstream did not report
		c.call.AddUsage(&u)
	}
	writeJSON(w, c.r, AITranslateResponse{Text: res.Text, TargetLanguage: res.TargetLanguage, Provider: c.provider, Model: res.Model})
}

// ---- POST /api/v1/ai/summarize --------------------------------------------------------------------

type aiCaptionBody struct {
	SpeakerPeerID string `json:"speaker_peer_id"`
	SpeakerName   string `json:"speaker_name"`
	Text          string `json:"text"`
	TS            int64  `json:"ts"`
}

type aiChatLineBody struct {
	PeerID string `json:"peer_id"`
	Name   string `json:"name"`
	Text   string `json:"text"`
	TS     int64  `json:"ts"`
}

type aiSummarizeBody struct {
	Captions []aiCaptionBody  `json:"captions"`
	Chat     []aiChatLineBody `json:"chat"`
	Language string           `json:"language"`
	Title    string           `json:"title"`
	Stream   *bool            `json:"stream"`
	Provider string           `json:"provider"`
	Model    string           `json:"model"`
}

// Limits of the lists of a summary request ([04] SummarizeRequest).
const (
	aiSummarizeMaxCaptions = 20000
	aiSummarizeMaxChat     = 2000
)

// AISummarizeResponse is the JSON body of POST /api/v1/ai/summarize with stream:false (schema SummarizeResponse).
type AISummarizeResponse struct {
	Markdown string       `json:"markdown"`
	Provider string       `json:"provider"`
	Model    string       `json:"model"`
	Usage    *aiChatUsage `json:"usage,omitempty"`
}

func lineTime(ms int64) (t time.Time) {
	if ms > 0 {
		t = time.UnixMilli(ms).UTC()
	}
	return t
}

func (a *aiAPI) summarize(w http.ResponseWriter, r *http.Request) {
	c := a.begin(w, r, "summarize")
	if c == nil {
		return
	}
	ctx := c.withIdentity(r.Context())
	defer c.finish(ctx)
	c.label(ai.CapSummarize, "")        // what a refusal before the body is counted under: the default provider of the capability
	ctx, stop := c.stayWhileMember(ctx) // a peer that leaves ends its stream
	defer stop()
	// What can be refused without the body is refused before it is decoded (up to 4 MiB of JSON). The role and
	// the names are the live ones of the hub, never those of the token or of the body.
	me, ok := a.Members.LiveMember(c.claims.Room, c.claims.PeerID)
	if !ok || me.Session != c.claims.SessionID {
		c.reject(protocol.NewError(protocol.CodeRoomNotJoined, "", "The session is not a member of this room."))
		return
	}
	sc := a.Config().Capabilities.Summarize
	if !sc.Enabled {
		c.failSummarize(ctx, protocol.NewError(protocol.CodeAICapabilityDisabled, "", "capability disabled"))
		return
	}
	if sc.PresenterOnly && me.Role != protocol.RoleHost && me.Role != protocol.RolePresenter {
		c.failSummarize(ctx, protocol.NewError(protocol.CodeAIRoleNotAllowed, "role", "only hosts and presenters may summarize"))
		return
	}
	// The bucket of the capability is spent before the body is decoded (up to 4 MiB of JSON), like the transcription
	// spends its own before it reads the audio: a refusal must not cost the decoding, and a client that cannot pass the
	// bucket cannot make the server parse megabytes at the pace of the connection. Start takes the decision as it is.
	admitted := a.Limiter.Allow(ai.RateRequest{Capability: config.AICapSummarize, IP: c.ip, RoomID: c.claims.Room, PeerID: c.claims.PeerID})
	if !admitted.Allowed {
		c.refuse(admitted)
		return
	}
	var body aiSummarizeBody
	if err := decodeAIBody(w, c.r, &body, aiSummarizeBodyMax, true); err != nil {
		c.reject(err)
		return
	}
	c.label(ai.CapSummarize, body.Provider)
	if len(body.Captions) > aiSummarizeMaxCaptions {
		c.reject(protocol.NewError(protocol.CodeAPIValidationFailed, "captions", "Too many caption lines."))
		return
	}
	if len(body.Chat) > aiSummarizeMaxChat {
		c.reject(protocol.NewError(protocol.CodeAPIValidationFailed, "chat", "Too many chat lines."))
		return
	}
	if !c.byokProvider(body.Provider, "provider") {
		return
	}
	in := ai.SummarizeInput{
		ProviderID: body.Provider, Model: body.Model, Language: body.Language, Title: body.Title,
		Role: string(me.Role), Participants: map[string]string{c.claims.PeerID: me.Name},
		IP: c.ip, RoomID: c.claims.Room, PeerID: c.claims.PeerID, RequestID: logging.RequestID(ctx), Admitted: &admitted,
	}
	asked := map[string]struct{}{c.claims.PeerID: {}} // the peers looked up: at most one lookup each, and a bounded number
	look := func(id string) {
		if _, done := asked[id]; done || id == "" || len(asked) >= ai.SummarizeMaxParticipants {
			return
		}
		asked[id] = struct{}{}
		if m, ok := a.Members.LiveMember(c.claims.Room, id); ok {
			in.Participants[id] = m.Name
		}
	}
	for _, l := range body.Captions {
		look(l.SpeakerPeerID)
		in.Captions = append(in.Captions, ai.SummarizeLine{SpeakerPeerID: l.SpeakerPeerID, SpeakerName: l.SpeakerName, Text: l.Text, At: lineTime(l.TS)})
	}
	for _, l := range body.Chat {
		look(l.PeerID)
		in.Chat = append(in.Chat, ai.SummarizeLine{SpeakerPeerID: l.PeerID, SpeakerName: l.Name, Text: l.Text, At: lineTime(l.TS)})
	}
	run, err := a.Summarize.Start(ctx, in)
	if err != nil {
		c.failSummarize(ctx, err)
		return
	}
	defer run.Close()
	c.provider, c.model = cmpProvider(c, run.ProviderID()), run.Model()
	setRateHeaders(w, run.Rate())

	if body.Stream != nil && !*body.Stream {
		res, err := run.Complete(ctx)
		if err != nil {
			c.failSummarize(ctx, err)
			return
		}
		c.call.AddUsage(res.Usage)
		c.call.FirstToken(res.FirstToken)
		writeJSON(w, c.r, AISummarizeResponse{Markdown: res.Markdown, Provider: c.provider, Model: res.Model, Usage: usageOf(res.Usage)})
		return
	}
	if !canFlush(w) { // nothing is committed yet
		c.fail(ctx, ai.ErrStreamingUnsupported)
		return
	}
	sse := newAISSE(w, run.Model(), logging.RequestID(ctx), c.r.ProtoMajor == 1, a.pingEvery, a.pingTicker)
	defer sse.stop()
	rctx, cancel := context.WithCancel(ctx)
	defer cancel()
	c.call.StreamStarted()
	if run.Chunks() > 0 { // the map calls take a while: commit now so that the pings keep the connection alive
		if err := sse.start(rctx); err != nil {
			return
		}
	}
	res, err := run.Run(rctx, func(text string) error {
		err := sse.delta(rctx, text)
		if err != nil {
			cancel() // the client is gone or too slow: stop the upstream
		}
		return err
	})
	c.call.AddUsage(res.Usage)
	c.call.FirstToken(res.FirstToken) // from the start of the reduce call, not from the request
	if err != nil {
		m := ai.MapSummarizeError(err)
		if !sse.started() { // still a plain JSON error
			c.failSummarize(ctx, err)
			return
		}
		c.code = m.Code
		sse.fail(m.ErrorMapping, logging.RequestID(ctx))
		return
	}
	finish := res.FinishReason
	if finish == "" {
		finish = "stop"
	}
	_ = sse.finish(rctx, finish, usageOf(res.Usage)) // a failed write means the client is gone
}

// ---- the SSE of the summary -----------------------------------------------------------------------

// aiSSE writes the OpenAI-compatible event stream of the summary ([03] 3.6): ": ok", a role chunk, one frame per
// piece of text, ": ping" after pingEvery of silence, a final chunk with the finish reason and the usage, and
// "data: [DONE]". A failure after the start is one error frame and the end of the stream, without [DONE]. The
// chat relay has its own writer in internal/ai (RelaySSE); the summary produces text, not upstream events, so it
// cannot use it. Writes are serialised: the heartbeat goroutine and the handler share the connection.
type aiSSE struct {
	w         http.ResponseWriter
	rc        *http.ResponseController
	id        string
	model     string
	requestID string
	created   int64
	keepAlive bool
	pingEvery time.Duration
	ticker    func(time.Duration) (<-chan time.Time, func())

	mu        sync.Mutex
	begun     bool
	dead      bool
	lastWrite time.Time
	stopPing  context.CancelFunc
	pingDone  chan struct{}
}

func newAISSE(w http.ResponseWriter, model, requestID string, keepAlive bool, pingEvery time.Duration, ticker func(time.Duration) (<-chan time.Time, func())) *aiSSE {
	if ticker == nil {
		ticker = func(d time.Duration) (<-chan time.Time, func()) {
			t := time.NewTicker(d)
			return t.C, t.Stop
		}
	}
	return &aiSSE{
		w: w, rc: http.NewResponseController(w), id: "aedes-" + logging.NewID(), model: model, requestID: requestID,
		created: time.Now().Unix(), keepAlive: keepAlive, pingEvery: pingEvery, ticker: ticker,
	}
}

type aiSSEChunk struct {
	ID      string        `json:"id"`
	Object  string        `json:"object"`
	Created int64         `json:"created"`
	Model   string        `json:"model"`
	Choices []aiSSEChoice `json:"choices"`
	Usage   *aiChatUsage  `json:"usage,omitempty"`
}

type aiSSEChoice struct {
	Index        int        `json:"index"`
	Delta        aiSSEDelta `json:"delta"`
	FinishReason *string    `json:"finish_reason"`
}

type aiSSEDelta struct {
	Role    string  `json:"role,omitempty"`
	Content *string `json:"content,omitempty"`
}

func (s *aiSSE) started() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.begun
}

// write sends p and flushes, under the write deadline. The caller holds s.mu.
func (s *aiSSE) write(p []byte) error {
	if s.dead {
		return http.ErrAbortHandler
	}
	if err := s.rc.SetWriteDeadline(time.Now().Add(aiSSEWriteTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		s.dead = true
		return err
	}
	if _, err := s.w.Write(p); err != nil {
		s.dead = true
		return err
	}
	if err := s.rc.Flush(); err != nil {
		s.dead = true
		return err
	}
	s.lastWrite = time.Now()
	return nil
}

func (s *aiSSE) frame(c aiSSEChunk) error {
	b, err := json.Marshal(c)
	if err != nil {
		return err
	}
	return s.write(append(append([]byte("data: "), b...), '\n', '\n'))
}

func (s *aiSSE) chunk(d aiSSEDelta, finish *string, u *aiChatUsage) aiSSEChunk {
	return aiSSEChunk{ID: s.id, Object: "chat.completion.chunk", Created: s.created, Model: s.model,
		Choices: []aiSSEChoice{{Delta: d, FinishReason: finish}}, Usage: u}
}

// begin commits the headers, sends ": ok" and the role chunk and starts the heartbeat. The caller holds s.mu.
func (s *aiSSE) begin(ctx context.Context) error {
	if s.begun {
		return nil
	}
	s.begun = true
	h := s.w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache, no-transform")
	h.Set("X-Accel-Buffering", "no")
	if s.keepAlive {
		h.Set("Connection", "keep-alive")
	}
	s.w.WriteHeader(http.StatusOK)
	if err := s.write([]byte(": ok\n\n")); err != nil {
		return err
	}
	empty := ""
	if err := s.frame(s.chunk(aiSSEDelta{Role: "assistant", Content: &empty}, nil, nil)); err != nil {
		return err
	}
	pctx, cancel := context.WithCancel(ctx)
	s.stopPing, s.pingDone = cancel, make(chan struct{})
	go s.heartbeat(pctx, s.pingDone)
	return nil
}

func (s *aiSSE) start(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.begin(ctx)
}

func (s *aiSSE) heartbeat(ctx context.Context, done chan<- struct{}) {
	defer close(done)
	tick, stop := s.ticker(s.pingEvery)
	defer stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick:
			s.mu.Lock()
			if !s.dead && time.Since(s.lastWrite) >= s.pingEvery {
				_ = s.write([]byte(": ping\n\n")) // a failed write marks the stream dead; the next delta reports it
			}
			s.mu.Unlock()
		}
	}
}

func (s *aiSSE) delta(ctx context.Context, text string) error {
	if text == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.begin(ctx); err != nil {
		return err
	}
	return s.frame(s.chunk(aiSSEDelta{Content: &text}, nil, nil))
}

func (s *aiSSE) finish(ctx context.Context, reason string, u *aiChatUsage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.begin(ctx); err != nil {
		return err
	}
	if err := s.frame(s.chunk(aiSSEDelta{}, &reason, u)); err != nil {
		return err
	}
	return s.write([]byte("data: [DONE]\n\n"))
}

// fail sends the error frame of a stream that failed after it started. A cancelled request sends nothing: the
// client is not there.
func (s *aiSSE) fail(m ai.ErrorMapping, requestID string) {
	if m.Code == protocol.CodeAICancelled {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var f struct {
		Error struct {
			Code      protocol.ErrorCode `json:"code"`
			Message   string             `json:"message"`
			Details   map[string]string  `json:"details,omitempty"`
			RequestID string             `json:"requestId,omitempty"`
		} `json:"error"`
	}
	f.Error.Code, f.Error.Message, f.Error.RequestID = m.Code, m.Message, requestID
	if m.Code == protocol.CodeAIUpstreamTimeout && m.Reason != "" {
		f.Error.Details = map[string]string{"reason": m.Reason}
	}
	if b, err := json.Marshal(f); err == nil {
		_ = s.write(append(append([]byte("data: "), b...), '\n', '\n'))
	}
}

// stop ends the heartbeat and waits for it: no write may happen after the handler has returned.
func (s *aiSSE) stop() {
	s.mu.Lock()
	cancel, done := s.stopPing, s.pingDone
	s.mu.Unlock()
	if cancel != nil {
		cancel()
		<-done
	}
}

// canFlush reports whether w, or a writer it wraps (Unwrap() http.ResponseWriter), can flush.
func canFlush(w http.ResponseWriter) bool {
	for range 16 {
		switch w.(type) {
		case http.Flusher, interface{ FlushError() error }:
			return true
		}
		u, ok := w.(interface{ Unwrap() http.ResponseWriter })
		if !ok {
			return false
		}
		w = u.Unwrap()
	}
	return false
}

// ---- POST /api/v1/ai/transcribe -------------------------------------------------------------------

// AITranscribeResponse is the body of POST /api/v1/ai/transcribe (schema TranscribeResponse). A segment that the
// hallucination filter drops is a 200 with an empty text and filtered:true.
type AITranscribeResponse struct {
	Text     string  `json:"text"`
	Language string  `json:"language"`
	Duration float64 `json:"duration,omitempty"`
	Filtered bool    `json:"filtered"`
}

// takeTranscription claims the one transcription a peer may have in flight (a segment holds up to 25 MiB of
// audio in memory). The key is the room and the peer of the verified token.
func (a *aiAPI) takeTranscription(key string) (release func(), ok bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if _, busy := a.transcribing[key]; busy {
		return nil, false
	}
	a.transcribing[key] = struct{}{}
	return func() {
		a.mu.Lock()
		delete(a.transcribing, key)
		a.mu.Unlock()
	}, true
}

// takeUpload claims one of the uploads of audio that may be in memory at once, whatever the peer.
func (a *aiAPI) takeUpload() (release func(), ok bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.uploads >= a.TranscribeMaxInFlight {
		return nil, false
	}
	a.uploads++
	return func() {
		a.mu.Lock()
		a.uploads--
		a.mu.Unlock()
	}, true
}

// busy answers 503 server.busy with a one second retry hint.
func (c *aiCall) busy(w http.ResponseWriter, msg string) {
	c.code = protocol.CodeServerBusy
	WriteError(w, c.r, protocol.CodeServerBusy, msg, nil, WithRetryAfter(time.Second))
}

// readSmallField reads a short text field of the multipart body.
func readSmallField(p io.Reader, field string) (string, error) {
	b, err := io.ReadAll(io.LimitReader(p, aiMaxFieldBytes+1))
	if err != nil {
		return "", decodeError(err)
	}
	if len(b) > aiMaxFieldBytes || !utf8.Valid(b) {
		return "", protocol.NewError(protocol.CodeAPIValidationFailed, field, "The field is too long or not text.")
	}
	return string(b), nil
}

// aiUpload is what the multipart body of /transcribe carried.
type aiUpload struct {
	audio                     []byte
	mime                      string
	language, provider, model string
}

// readUpload parses the multipart body part by part, without ever writing a temporary file: `file` is read
// under the audio cap, the other fields are short texts. Anything else is refused.
func readUpload(r *http.Request, maxAudio int64) (_ *aiUpload, err error) {
	mr, err := r.MultipartReader()
	if err != nil {
		if errors.Is(err, http.ErrNotMultipart) || errors.Is(err, http.ErrMissingBoundary) {
			return nil, protocol.NewError(protocol.CodeAPIUnsupportedMediaType, "", "Content-Type must be multipart/form-data.")
		}
		return nil, protocol.NewError(protocol.CodeAPIBadRequest, "", "Request body is not valid multipart/form-data.")
	}
	up := &aiUpload{}
	defer func() {
		if err != nil { // the audio of a refused upload is not kept
			clear(up.audio)
		}
	}()
	seen := map[string]bool{}
	for i := 0; ; i++ {
		if i >= aiMaxFormParts {
			return nil, protocol.NewError(protocol.CodeAPIBadRequest, "", "Request body has too many parts.")
		}
		p, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, decodeMultipartError(err)
		}
		name := p.FormName()
		if seen[name] {
			return nil, protocol.NewError(protocol.CodeAPIBadRequest, fieldName(name), "Request body repeats a field.")
		}
		seen[name] = true
		switch name {
		case "file":
			up.mime = p.Header.Get("Content-Type")
			if up.audio, err = ai.ReadAudio(p, maxAudio); err != nil {
				return nil, uploadReadError(err)
			}
		case "language", "provider", "model":
			v, err := readSmallField(p, name)
			if err != nil {
				return nil, err
			}
			switch name {
			case "language":
				up.language = v
			case "provider":
				up.provider = v
			default:
				up.model = v
			}
		default:
			return nil, protocol.NewError(protocol.CodeAPIBadRequest, fieldName(name), "Request body has a field that is not accepted.")
		}
	}
	if !seen["file"] {
		return nil, protocol.NewError(protocol.CodeAPIValidationFailed, "file", "The audio file is required.")
	}
	return up, nil
}

// uploadReadError keeps the coded errors of ReadAudio as REST codes (the audio cap is api.payload_too_large here)
// and turns a read failure into the answer decodeError gives.
func uploadReadError(err error) error {
	var ce *protocol.CodedError
	if errors.As(err, &ce) {
		if ce.Code == protocol.CodeProtocolTooLarge {
			return protocol.NewError(protocol.CodeAPIPayloadTooLarge, "file", "The audio file exceeds the maximum size.")
		}
		return err
	}
	return decodeMultipartError(err)
}

func decodeMultipartError(err error) error {
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		return tooLarge(maxErr.Limit)
	}
	return protocol.NewError(protocol.CodeAPIBadRequest, "", "Request body is not valid multipart/form-data.")
}

func (a *aiAPI) transcribe(w http.ResponseWriter, r *http.Request) {
	c := a.begin(w, r, "transcribe")
	if c == nil {
		return
	}
	ctx := c.withIdentity(r.Context())
	defer c.finish(ctx)
	c.label(ai.CapTranscribe, "") // what a refusal before the body is counted under: the default provider of the capability
	if mt, _, err := mime.ParseMediaType(c.r.Header.Get("Content-Type")); err != nil || mt != "multipart/form-data" {
		c.reject(protocol.NewError(protocol.CodeAPIUnsupportedMediaType, "", "Content-Type must be multipart/form-data."))
		return
	}
	// Everything that can refuse the request is decided before the body is read: what holds the memory is the
	// audio, up to 25 MiB per upload, so a request that is going to be refused must not cost it. Order: the
	// capability, the one upload of this peer, the global cap of uploads, the per-peer bucket.
	cfg := a.Config()
	if !cfg.Capabilities.Transcribe.Enabled {
		c.failTranscribe(ctx, protocol.NewError(protocol.CodeTranscribeDisabled, "", "transcription is disabled"))
		return
	}
	releasePeer, ok := a.takeTranscription(c.claims.Room + "/" + c.claims.PeerID)
	if !ok {
		c.busy(w, "A transcription of this session is already running.")
		return
	}
	defer releasePeer()
	releaseUpload, ok := a.takeUpload()
	if !ok {
		c.busy(w, "Too many audio uploads are in progress.")
		return
	}
	defer releaseUpload()
	if d := a.Limiter.Allow(ai.RateRequest{Capability: config.AICapTranscribe, RoomID: c.claims.Room, PeerID: c.claims.PeerID}); !d.Allowed {
		c.refuse(d)
		return
	}

	maxAudio := cfg.Capabilities.Transcribe.MaxAudioBytes
	if maxAudio <= 0 || maxAudio > ai.TranscribeMaxAudioBytes {
		maxAudio = ai.TranscribeMaxAudioBytes
	}
	if err := LimitBody(w, c.r, maxAudio+aiMultipartOverhead); err != nil {
		c.reject(err)
		return
	}
	up, err := readUpload(c.r, maxAudio)
	if up != nil {
		defer clear(up.audio)
	}
	if err != nil {
		c.reject(err) // the body deadline stays armed: what is left of the body is discarded under it
		return
	}
	if err := endBody(c.r); err != nil {
		c.reject(err) // the deadline stays armed
		return
	}
	c.label(ai.CapTranscribe, up.provider)
	if !c.byokProvider(up.provider, "provider") {
		return
	}
	in := ai.TranscribeInput{
		Audio: up.audio, MIMEType: up.mime, Language: up.language, ProviderID: up.provider, Model: up.model,
		Meta: ai.RequestMeta{RoomID: c.claims.Room, PeerID: c.claims.PeerID, RequestID: logging.RequestID(ctx)},
	}
	var res ai.TranscribeResult
	if creds, byok := ai.BYOKFromContext(ctx); byok {
		if in.Model == "" {
			c.reject(protocol.NewError(protocol.CodeAPIValidationFailed, "model", "model is required with a custom endpoint."))
			return
		}
		client, cerr := a.BYOK.NewClient(creds)
		if cerr != nil {
			c.fail(ctx, cerr)
			return
		}
		defer client.Close()
		res, err = a.Transcribe.TranscribeBYOK(ctx, client, in)
	} else {
		c.provider = cmpProviderID(up.provider)
		res, err = a.Transcribe.Transcribe(ctx, in)
	}
	if err != nil {
		c.failTranscribe(ctx, err)
		return
	}
	if res.Filtered {
		c.attrs = append(c.attrs, slog.Bool("filtered", true))
	}
	writeJSON(w, c.r, AITranscribeResponse{Text: res.Text, Language: res.Language, Duration: res.Duration, Filtered: res.Filtered})
}

func cmpProviderID(id string) string {
	if id == "" {
		return "default"
	}
	return id
}

// failTranscribe answers an error of the transcription: the refusals of the limiter and the coded errors of the
// service (transcribe.*, server.busy, the audio cap) as they are, anything else through the AI mapping.
func (c *aiCall) failTranscribe(ctx context.Context, err error) {
	var rr *ai.RateRefusal
	if errors.As(err, &rr) {
		c.refuse(rr.Decision)
		return
	}
	var ce *protocol.CodedError
	if errors.As(err, &ce) && ce.Code != protocol.CodeInternal && ce.Code.Valid() {
		if ce.Code == protocol.CodeProtocolTooLarge {
			ce = protocol.NewError(protocol.CodeAPIPayloadTooLarge, "audio", "The audio file exceeds the maximum size.")
		}
		c.reject(ce)
		return
	}
	c.fail(ctx, err)
}

// ---- END P3-T11 --------------------------------------------------------------------------------
