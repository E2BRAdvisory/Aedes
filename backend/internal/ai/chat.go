package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The chat capability ([03] 5.1, 4.2): `@ai` in chat over REST (private) and over the room
// runner (broadcast). ChatService validates and bounds the request, assembles the server-owned
// prompt, takes the rate limits, calls the provider and hands the stream back through a ChatRun.
//
// Typical use (REST):
//
//	in, wantStream, err := ai.ParseChatRequest(body)       // structure, forbidden fields
//	run, err := svc.Start(ctx, in)                         // limits, prompt, resolve; no upstream call yet
//	defer run.Close()                                      // always: settles the budget, frees the slot
//	err = run.Open(ctx)                                    // upstream call; errors are still plain JSON
//	res, err := run.Relay(ctx, w, ai.RelayOptions{...})    // SSE, after the headers are committed
//
// and for the room runner `run.Drain(ctx, emit)`. Every error can be turned into an answer
// with MapChatError. Start performs the capability rate-limit check (Allow), the stream
// semaphore and the output reservation itself: callers must not call Allow again for the same
// request.

// Limits with a fixed value.
const (
	// ChatRequestMaxBytes is the body limit of POST /api/v1/ai/chat/completions ([03] 4.2).
	ChatRequestMaxBytes = 64 << 10
	// ChatExcerptMaxBytes is the total size of an excerpt ([05] R11).
	ChatExcerptMaxBytes = 16 << 10
	// DoneTextMaxBytes bounds ai.done.text so that the whole JSON-encoded envelope stays below
	// protocol.OutboundEnvelopeMaxBytes (1 MiB) with room for the other fields.
	DoneTextMaxBytes = protocol.OutboundEnvelopeMaxBytes - 16<<10
	// DefaultChatMaxTokens applies when neither the request nor the provider says.
	DefaultChatMaxTokens = 1000
	// ChatMaxTokensCeiling is V9's upper bound for max_tokens.
	ChatMaxTokensCeiling = 131072
)

// ChatInput is a chat request after the transport has decoded it. Messages are the client's
// history plus the question; Instructions, Excerpt and Requester are the contributions of
// the signaling side. Everything here is untrusted and is validated by ChatService.Start.
type ChatInput struct {
	ProviderID string
	Model      string
	// Messages: roles user/assistant only, the last one user, at most max_context_messages+1.
	Messages     []Message
	Temperature  *float64
	TopP         *float64
	MaxTokens    int
	Instructions string
	// Broadcast marks a room-wide answer: server providers only (a BYOK context is refused),
	// Excerpt and Requester apply.
	Broadcast bool
	// Excerpt is honoured only for Broadcast and room_context ai_thread_and_excerpts.
	Excerpt []ExcerptLine
	// Requester is the hub's display name of the asker (Broadcast attribution).
	Requester string
	// IP, RoomID, PeerID key the rate limits; RequestID goes to the upstream as X-Request-Id.
	IP, RoomID, PeerID, RequestID string
}

// forbiddenChatFields are rejected with 422 ai.field_not_allowed ([03] 4.2, 1.2).
var forbiddenChatFields = map[string]bool{
	"tools": true, "tool_choice": true, "functions": true, "function_call": true,
	"response_format": true, "logprobs": true, "top_logprobs": true, "logit_bias": true, "user": true,
}

var allowedChatFields = map[string]bool{
	"model": true, "messages": true, "stream": true, "temperature": true, "top_p": true,
	"max_tokens": true, "aedes": true, "n": true, "stream_options": true,
}

func fieldNotAllowed(field string) error {
	return protocol.NewError(protocol.CodeAIFieldNotAllowed, field, "field not allowed")
}

func validationFailed(field, msg string) error {
	return protocol.NewError(protocol.CodeAPIValidationFailed, field, msg)
}

// ParseChatRequest decodes the body of POST /api/v1/ai/chat/completions. It is strict: a
// forbidden or unknown field (top level, in a message or in `aedes`), `n` other than 1 and
// content that is not a string are refused. Roles and sizes are checked by Start. The second
// result is the request's `stream` flag (default true); the capability always streams from
// the upstream, a non-streaming REST answer is the handler's to assemble via Drain.
func ParseChatRequest(body []byte) (ChatInput, bool, error) {
	var in ChatInput
	if len(body) > ChatRequestMaxBytes {
		return in, false, protocol.NewError(protocol.CodeAPIPayloadTooLarge, "", "request body too large")
	}
	var top map[string]json.RawMessage
	if err := strictUnmarshal(body, &top); err != nil || top == nil {
		return in, false, validationFailed("", "body is not a JSON object")
	}
	for k := range top {
		switch {
		case forbiddenChatFields[k], !allowedChatFields[k]:
			return in, false, fieldNotAllowed(k)
		}
	}
	stream := true
	if err := optional(top, "stream", &stream); err != nil {
		return in, false, err
	}
	if raw, ok := top["stream_options"]; ok { // accepted and ignored: the server sets it upstream itself
		var so map[string]json.RawMessage
		if err := json.Unmarshal(raw, &so); err != nil || (so == nil && !bytes.Equal(bytes.TrimSpace(raw), []byte("null"))) {
			return in, false, validationFailed("stream_options", "stream_options must be an object")
		}
	}
	if raw, ok := top["n"]; ok {
		var n float64
		if err := json.Unmarshal(raw, &n); err != nil || n != 1 {
			return in, false, fieldNotAllowed("n")
		}
	}
	for _, f := range []struct {
		name string
		dst  any
	}{{"model", &in.Model}, {"temperature", &in.Temperature}, {"top_p", &in.TopP}, {"max_tokens", &in.MaxTokens}} {
		if err := optional(top, f.name, f.dst); err != nil {
			return in, false, err
		}
	}
	rawMsgs, ok := top["messages"]
	if !ok {
		return in, false, validationFailed("messages", "messages are required")
	}
	var list []json.RawMessage
	if err := json.Unmarshal(rawMsgs, &list); err != nil {
		return in, false, validationFailed("messages", "messages must be an array")
	}
	for i, raw := range list {
		field := fmt.Sprintf("messages[%d]", i)
		var m map[string]json.RawMessage
		if err := strictUnmarshal(raw, &m); err != nil || m == nil {
			return in, false, validationFailed(field, "message must be an object")
		}
		for k := range m {
			if k != "role" && k != "content" {
				return in, false, fieldNotAllowed(field + "." + k)
			}
		}
		var msg Message
		if err := optional(m, "role", &msg.Role); err != nil {
			return in, false, validationFailed(field+".role", "role must be a string")
		}
		if err := optional(m, "content", &msg.Content); err != nil || m["content"] == nil || bytes.Equal(bytes.TrimSpace(m["content"]), []byte("null")) {
			return in, false, validationFailed(field+".content", "content must be a string")
		}
		in.Messages = append(in.Messages, msg)
	}
	if raw, ok := top["aedes"]; ok {
		var ae map[string]json.RawMessage
		if err := strictUnmarshal(raw, &ae); err != nil || ae == nil {
			return in, false, validationFailed("aedes", "aedes must be an object")
		}
		for k := range ae {
			if k != "provider" && k != "instructions" {
				return in, false, fieldNotAllowed("aedes." + k)
			}
		}
		if err := optional(ae, "provider", &in.ProviderID); err != nil {
			return in, false, validationFailed("aedes.provider", "provider must be a string")
		}
		if err := optional(ae, "instructions", &in.Instructions); err != nil {
			return in, false, validationFailed("aedes.instructions", "instructions must be a string")
		}
	}
	return in, stream, nil
}

func strictUnmarshal(b []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(b))
	if err := dec.Decode(dst); err != nil {
		return err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return errors.New("trailing data")
	}
	return nil
}

func optional(m map[string]json.RawMessage, key string, dst any) error {
	raw, ok := m[key]
	if !ok || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return validationFailed(key, key+" has the wrong type")
	}
	return nil
}

// ---------------------------------------------------------------------------------------------
// Service

// ChatServiceConfig wires a ChatService.
type ChatServiceConfig struct {
	Registry *Registry
	Limiter  *RateLimiter
	// BYOK builds the client of a BYOK request; nil refuses BYOK.
	BYOK *BYOK
	// Config returns the current AI configuration, read-only (config.Live snapshot).
	Config func() *config.AIConfig
	Logger *slog.Logger
	// Clock drives the stream timers and the coalescer; nil is the system clock.
	Clock StreamClock
	// Rand is the nonce source; nil is crypto/rand.
	Rand io.Reader
}

// ChatService runs chat requests. It is safe for concurrent use.
type ChatService struct{ c ChatServiceConfig }

// NewChatService validates the wiring.
func NewChatService(c ChatServiceConfig) (*ChatService, error) {
	if c.Registry == nil || c.Limiter == nil || c.Config == nil {
		return nil, errors.New("ai: chat service needs a registry, a limiter and a config source")
	}
	if c.Logger == nil {
		c.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &ChatService{c: c}, nil
}

// RateLimitError is a refusal by the rate limiter (bucket, semaphore or budget).
type RateLimitError struct{ Decision RateDecision }

func (e *RateLimitError) Error() string { return "ai: rate limited: " + string(e.Decision.Scope) }

// ChatResult is what a finished run produced.
type ChatResult struct {
	// Text is the collected answer (Drain only), cut to DoneTextMaxBytes.
	Text string
	// FinishReason is the upstream's, "length" when Text was cut here.
	FinishReason string
	Usage        *Usage
	Model        string
	// Truncated is true when Text was cut to DoneTextMaxBytes.
	Truncated bool
	// OutputChars is the content produced; ChargedTokens what was settled on the room budget.
	OutputChars   int
	ChargedTokens int
	// FirstToken is the time from the call to the upstream to the first token of its answer; zero when no token came.
	FirstToken time.Duration
}

// ChatRun is one admitted chat request. Use it from one goroutine; Close may be called late
// and twice.
type ChatRun struct {
	s         *ChatService
	req       ChatRequest
	client    *Client
	ownClient bool // BYOK: closed with the run
	secrets   []string
	provider  string
	model     string
	maxTokens int
	rate      RateDecision
	release   func()
	hold      *OutputHold
	idle, max time.Duration
	es        *EventStream
	settled   bool
	charged   int
	sum       StreamSummary
	// partial accounting, for a sink that panics before the stream summary exists
	emitted, attempt int
	// opened is when the upstream call began, on the clock of the stream (the origin of the time to first token)
	opened time.Time
}

// Model is the resolved model name.
func (r *ChatRun) Model() string { return r.model }

// ProviderID is the server provider id ("" for BYOK).
func (r *ChatRun) ProviderID() string { return r.provider }

// MaxTokens is the effective output cap.
func (r *ChatRun) MaxTokens() int { return r.maxTokens }

// Rate is the limiter's decision (for the RateLimit-* headers).
func (r *ChatRun) Rate() RateDecision { return r.rate }

// Start validates in, resolves the provider and model, assembles the prompt and takes the
// limits. It does not contact the upstream. On error nothing is held. The returned run must be
// closed.
func (s *ChatService) Start(ctx context.Context, in ChatInput) (run *ChatRun, err error) {
	cfg := s.c.Config()
	if cfg == nil || !cfg.Enabled {
		return nil, protocol.NewError(protocol.CodeAIDisabled, "", "AI is disabled")
	}
	if !cfg.Capabilities.Chat.Enabled {
		return nil, protocol.NewError(protocol.CodeAICapabilityDisabled, "", "capability disabled")
	}
	creds, byok := BYOKFromContext(ctx)
	if byok && in.Broadcast {
		return nil, protocol.NewError(protocol.CodeAIBYOKDisabled, "", "BYOK is not available for room-wide answers")
	}
	if byok && s.c.BYOK == nil {
		return nil, protocol.NewError(protocol.CodeAIBYOKDisabled, "", "BYOK is disabled")
	}
	if err := checkParams(&in); err != nil {
		return nil, err
	}
	nonce, err := NewNonce(s.c.Rand)
	if err != nil {
		return nil, err
	}

	run = &ChatRun{s: s, release: func() {}, idle: time.Duration(cfg.StreamIdleTimeoutSeconds) * time.Second,
		max: time.Duration(cfg.MaxStreamSeconds) * time.Second}
	defer func() {
		if err != nil {
			run.Close()
			run = nil
		}
	}()

	var operatorPrompt string
	provCap := 0
	if byok {
		if in.Model == "" {
			return nil, validationFailed("model", "model is required with a custom endpoint")
		}
		c, cerr := s.c.BYOK.NewClient(creds)
		if cerr != nil {
			return nil, fmt.Errorf("ai: byok client: %w", cerr)
		}
		run.client, run.ownClient, run.model = c, true, in.Model
	} else {
		p, model, rerr := s.c.Registry.ResolveContext(ctx, CapChat, in.ProviderID, in.Model)
		if rerr != nil {
			return nil, rerr
		}
		op, ok := p.(*openAIProvider)
		if !ok {
			return nil, errors.New("ai: unsupported provider implementation")
		}
		run.client, run.model, run.provider = op.client, model, op.Info().ID
		if pc, found := cfg.Provider(run.provider); found {
			operatorPrompt, provCap = pc.SystemPrompt, pc.MaxTokens
		}
	}
	run.secrets = run.client.secretLiterals()

	msgs, err := buildChatMessages(in, cfg, operatorPrompt, nonce)
	if err != nil {
		return nil, err
	}
	run.maxTokens = effectiveMaxTokens(in.MaxTokens, provCap)
	run.req = ChatRequest{
		Messages: msgs,
		Params:   GenParams{Model: run.model, Temperature: in.Temperature, TopP: in.TopP, MaxTokens: run.maxTokens},
		Stream:   true,
		Meta:     RequestMeta{Capability: CapChat, RoomID: in.RoomID, PeerID: in.PeerID, RequestID: in.RequestID},
	}

	lim := s.c.Limiter
	run.rate = lim.Allow(RateRequest{Capability: config.AICapChat, IP: in.IP, RoomID: in.RoomID, PeerID: in.PeerID})
	if !run.rate.Allowed {
		return nil, &RateLimitError{Decision: run.rate}
	}
	rel, d := lim.AcquireStream(in.RoomID, in.PeerID)
	run.release = rel
	if !d.Allowed {
		return nil, &RateLimitError{Decision: d}
	}
	if !byok { // the room budget bounds the operator's cost; a BYOK request spends the user's own
		hold, d := lim.ReserveOutput(in.RoomID, run.maxTokens)
		run.hold = hold
		if !d.Allowed {
			return nil, &RateLimitError{Decision: d}
		}
	}
	return run, nil
}

func effectiveMaxTokens(requested, providerCap int) int {
	n := requested
	if n <= 0 {
		n = providerCap
	}
	if n <= 0 {
		n = DefaultChatMaxTokens
	}
	if providerCap > 0 && n > providerCap {
		n = providerCap
	}
	return min(n, ChatMaxTokensCeiling)
}

// checkParams validates the numeric parameters (V9 ranges).
func checkParams(in *ChatInput) error {
	if t := in.Temperature; t != nil && (math.IsNaN(*t) || *t < 0 || *t > 2) {
		return validationFailed("temperature", "temperature must be between 0 and 2")
	}
	if p := in.TopP; p != nil && (math.IsNaN(*p) || *p <= 0 || *p > 1) {
		return validationFailed("top_p", "top_p must be above 0 and at most 1")
	}
	if in.MaxTokens < 0 || in.MaxTokens > ChatMaxTokensCeiling {
		return validationFailed("max_tokens", "max_tokens is out of range")
	}
	return nil
}

// cleanText normalises untrusted text: NFC, no control or bidi characters, bounded.
func cleanText(s string, maxChars int, multiline bool, minChars int) (string, bool) {
	out, err := protocol.NormalizeText(s, protocol.TextOpts{Min: minChars, Max: maxChars, Multiline: multiline})
	return out, err == nil
}

// buildChatMessages validates the client's messages and assembles the upstream list: exactly
// one system message (from prompts.go), then the history, then the final user turn.
func buildChatMessages(in ChatInput, cfg *config.AIConfig, operatorPrompt, nonce string) ([]Message, error) {
	if n := len(in.Messages); n == 0 || n > cfg.MaxContextMessages+1 {
		return nil, validationFailed("messages", "wrong number of messages")
	}
	clean := make([]Message, 0, len(in.Messages))
	for i, m := range in.Messages {
		field := fmt.Sprintf("messages[%d]", i)
		if m.Role != "user" && m.Role != "assistant" {
			return nil, protocol.NewError(protocol.CodeAIRoleNotAllowed, field+".role", "message role not allowed")
		}
		text, ok := cleanText(m.Content, cfg.MaxMessageChars, true, 1)
		if !ok {
			return nil, validationFailed(field+".content", "message content is empty, too long or not text")
		}
		clean = append(clean, Message{Role: m.Role, Content: text})
	}
	last := len(clean) - 1
	if clean[last].Role != "user" {
		return nil, protocol.NewError(protocol.CodeAPIValidationFailed, "messages", "the last message must be from the user")
	}
	var instr string
	if strings.TrimSpace(in.Instructions) != "" {
		var ok bool
		if instr, ok = cleanText(in.Instructions, cfg.MaxMeetingInstructionsChars, true, 1); !ok {
			return nil, validationFailed("aedes.instructions", "instructions are too long or not text")
		}
	}
	excerpt, err := checkExcerpt(in, cfg)
	if err != nil {
		return nil, err
	}
	requester := ""
	if in.Broadcast {
		requester = in.Requester
	}
	sys, err := ChatSystemPrompt(operatorPrompt, instr, nonce)
	if err != nil {
		return nil, err
	}
	turn, err := ChatUserTurn(clean[last].Content, requester, excerpt, nonce)
	if err != nil {
		return nil, err
	}
	for i := range clean {
		clean[i].Content = NeutralizeDelimiters(clean[i].Content)
	}
	clean[last].Content = turn
	return append([]Message{{Role: "system", Content: sys}}, clean...), nil
}

// checkExcerpt returns the excerpt to use: none unless the request is a broadcast and the room
// context is ai_thread_and_excerpts; over the limits it is an error.
func checkExcerpt(in ChatInput, cfg *config.AIConfig) ([]ExcerptLine, error) {
	if !in.Broadcast || cfg.Capabilities.Chat.RoomContext != config.AIRoomContextThreadAndExcerpts || len(in.Excerpt) == 0 {
		return nil, nil
	}
	if len(in.Excerpt) > cfg.Capabilities.Chat.MaxExcerptMessages {
		return nil, validationFailed("excerpt", "too many excerpt lines")
	}
	total := 0
	out := make([]ExcerptLine, 0, len(in.Excerpt))
	for _, l := range in.Excerpt {
		text, ok := cleanText(l.Text, cfg.MaxMessageChars, false, 0)
		if !ok {
			return nil, validationFailed("excerpt", "excerpt line is not text")
		}
		total += len(text)
		if total > ChatExcerptMaxBytes {
			return nil, validationFailed("excerpt", "excerpt is too large")
		}
		out = append(out, ExcerptLine{Name: l.Name, At: l.At, Text: text})
	}
	return out, nil
}

// ---------------------------------------------------------------------------------------------
// Run

// Open calls the upstream and takes ownership of its stream. Failures here (and only here)
// happen before any byte is sent to the client, so they are still plain JSON errors.
func (r *ChatRun) Open(ctx context.Context) error {
	if r.es != nil {
		return errors.New("ai: chat run already open")
	}
	r.opened = r.now()
	resp, err := r.client.Chat(ctx, r.req)
	if err != nil {
		return err
	}
	if resp == nil || !resp.Stream || resp.Body == nil {
		_ = resp.Close()
		return &UpstreamError{Code: protocol.CodeAIUpstreamBadResponse}
	}
	r.es = NewEventStream(resp.Body, StreamOptions{
		IdleTimeout: r.idle, MaxDuration: r.max, PingInterval: DefaultStreamPing,
		Secrets: r.secrets, Clock: r.s.c.Clock,
	})
	return nil
}

// now reads the clock the stream runs on.
func (r *ChatRun) now() time.Time {
	if r.s.c.Clock != nil {
		return r.s.c.Clock.Now()
	}
	return time.Now()
}

// Relay forwards the stream as OpenAI-compatible SSE (REST); see RelaySSE. Model, content cap
// and request id are filled in from the run.
func (r *ChatRun) Relay(ctx context.Context, w http.ResponseWriter, o RelayOptions) (ChatResult, error) {
	if r.es == nil {
		return ChatResult{}, errors.New("ai: chat run not open")
	}
	o.Model = r.model
	o.MaxContentBytes = ContentCap(r.maxTokens)
	if o.RequestID == "" {
		o.RequestID = r.req.Meta.RequestID
	}
	if o.Clock == nil {
		o.Clock = r.s.c.Clock
	}
	cw := &countingWriter{ResponseWriter: w}
	finished := false
	defer func() {
		if !finished { // the writer panicked: charge what went out (an upper bound), let the panic go on
			r.sum.OutputChars = cw.n
			r.settle()
		}
	}()
	sum, err := RelaySSE(ctx, cw, r.es, o)
	finished = true
	return r.finish(ctx, sum, err), err
}

// countingWriter counts the bytes a Relay wrote. It does not implement http.Flusher itself:
// flushing and write deadlines reach the real writer through Unwrap.
type countingWriter struct {
	http.ResponseWriter
	n int
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.ResponseWriter.Write(p)
	c.n += n
	return n, err
}

func (c *countingWriter) Unwrap() http.ResponseWriter { return c.ResponseWriter }

// Drain consumes the stream for the room runner: emit receives coalesced text (50 ms / 1 KiB;
// an error from emit keeps the text for the next window), and the result carries the whole
// text, cut to DoneTextMaxBytes with FinishReason "length" when it was cut.
func (r *ChatRun) Drain(ctx context.Context, emit func(string) error) (ChatResult, error) {
	if r.es == nil {
		return ChatResult{}, errors.New("ai: chat run not open")
	}
	counted := func(s string) error {
		n := utf8.RuneCountInString(s)
		r.attempt = n
		err := emit(s)
		if err == nil {
			r.emitted += n
		}
		r.attempt = 0
		return err
	}
	co := NewChunkCoalescer(r.s.c.Clock, 0, 0, counted)
	finished := false
	defer func() {
		if !finished { // emit panicked: charge what was produced so far, let the panic go on
			r.sum.OutputChars = r.emitted + r.attempt
			r.settle()
		}
	}()
	sum, err := DrainStream(ctx, r.es, co, ContentCap(r.maxTokens))
	finished = true
	return r.finish(ctx, sum, err), err
}

func (r *ChatRun) finish(ctx context.Context, sum StreamSummary, err error) ChatResult {
	r.sum = sum
	r.settle()
	res := ChatResult{Text: sum.Text, FinishReason: sum.FinishReason, Usage: sum.Usage, Model: r.model,
		OutputChars: sum.OutputChars, ChargedTokens: r.charged}
	if text, cut := TruncateDoneText(sum.Text); cut {
		res.Text, res.Truncated, res.FinishReason = text, true, "length"
	}
	if !sum.FirstTokenAt.IsZero() && !r.opened.IsZero() {
		res.FirstToken = max(sum.FirstTokenAt.Sub(r.opened), time.Nanosecond)
	}
	// the model of a custom endpoint is the caller's own and is never logged (a BYOK run has no provider id)
	attrs := []any{"provider", providerForLog(r.provider)}
	if r.provider != "" {
		attrs = append(attrs, "model", r.model)
	}
	attrs = append(attrs, "output_chars", sum.OutputChars, "charged_tokens", r.charged)
	if err != nil {
		attrs = append(attrs, "code", string(MapError(err).Code))
	}
	r.s.c.Logger.LogAttrs(context.WithoutCancel(ctx), slog.LevelDebug, "ai chat finished", slog.Group("chat", attrs...))
	return res
}

// settle charges what was produced and frees the slots; once.
func (r *ChatRun) settle() {
	if r.settled {
		return
	}
	r.settled = true
	r.charged = r.hold.Settle(r.sum.OutputUsage()) // nil-safe
	r.release()
}

// Close ends the run whatever happened: the stream (and with it the upstream request) is
// closed, the reservation is settled with what was produced (nothing when it never ran), the
// stream slot is released and a BYOK client is closed. Idempotent.
func (r *ChatRun) Close() {
	if r == nil {
		return
	}
	if r.es != nil {
		_ = r.es.Close()
	}
	r.settle()
	if r.ownClient && r.client != nil {
		r.client.Close()
		r.ownClient = false
	}
}

// TruncateDoneText cuts text so that its JSON encoding (worst case: HTML-escaped) stays within
// DoneTextMaxBytes, on a rune boundary. The bool is true when something was cut.
func TruncateDoneText(text string) (string, bool) {
	if len(text) <= DoneTextMaxBytes/6 { // cannot exceed the budget even at 6 bytes per byte
		return text, false
	}
	size := 0
	for i, r := range text {
		size += jsonCost(r)
		if size > DoneTextMaxBytes {
			return text[:i], true
		}
	}
	return text, false
}

func jsonCost(r rune) int {
	switch {
	case r == '"' || r == '\\' || r == '\n' || r == '\t' || r == '\r':
		return 2
	case r < 0x20 || r == '<' || r == '>' || r == '&' || r == 0x2028 || r == 0x2029 || r == utf8.RuneError:
		return 6
	}
	return utf8.RuneLen(r)
}

// ---------------------------------------------------------------------------------------------
// Errors

// ChatErrorMapping is MapChatError's answer: the ErrorMapping plus the offending field and,
// for a limiter refusal, the scope and the decision.
type ChatErrorMapping struct {
	ErrorMapping
	Field string
	Scope string
	Rate  *RateDecision
}

var codedStatus = map[protocol.ErrorCode]int{
	protocol.CodeAIDisabled:           http.StatusServiceUnavailable,
	protocol.CodeAICapabilityDisabled: http.StatusServiceUnavailable, // as the registry of the REST errors and [04] ServiceUnavailable
	protocol.CodeAIBYOKDisabled:       http.StatusForbidden,
	protocol.CodeAIProviderUnknown:    http.StatusNotFound,
	protocol.CodeAIModelNotAllowed:    http.StatusUnprocessableEntity,
	protocol.CodeAIRoleNotAllowed:     http.StatusUnprocessableEntity,
	protocol.CodeAIFieldNotAllowed:    http.StatusUnprocessableEntity,
	protocol.CodeAPIValidationFailed:  http.StatusUnprocessableEntity,
	protocol.CodeAPIPayloadTooLarge:   http.StatusRequestEntityTooLarge,
}

// MapChatError maps any error of Start, Open, Relay or Drain to a fixed answer: limiter
// refusals (429 with the retry hint), the validation and policy errors of this capability, and
// everything else through MapError. Upstream or internal text never appears in it.
func MapChatError(err error) ChatErrorMapping {
	var rl *RateLimitError
	if errors.As(err, &rl) {
		d := rl.Decision
		body := d.ErrorBody()
		m := ErrorMapping{HTTPStatus: http.StatusTooManyRequests, RetryAfter: d.RetryAfter}
		if body != nil {
			m.Code, m.Message = body.Code, body.Message
		} else {
			m.Code, m.Message = protocol.CodeRateLimited, "AI request rate exceeded"
		}
		return ChatErrorMapping{ErrorMapping: m, Scope: d.DetailsScope(), Rate: &d}
	}
	var ce *protocol.CodedError
	if errors.As(err, &ce) {
		if st, ok := codedStatus[ce.Code]; ok {
			return ChatErrorMapping{ErrorMapping: ErrorMapping{HTTPStatus: st, Code: ce.Code, Message: ce.Message}, Field: ce.Field}
		}
	}
	return ChatErrorMapping{ErrorMapping: MapError(err)}
}
