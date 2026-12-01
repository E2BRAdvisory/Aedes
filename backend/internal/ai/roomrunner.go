package ai

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// The adapters of the signaling transport (P3-T12, R10, [03] 3.1 and 3.7):
//
//   - RoomRunner implements room.AIRunner: the broadcast "@ai" of a room. The hub hands it a request it has already
//     validated against the room policy (provider and model resolved, excerpt names resolved, thread snapshot) and
//     the runner turns it into a ChatInput for the ChatService, admits it synchronously (limits, prompt assembly:
//     no I/O, so Start never blocks the hub) and streams the answer on a goroutine of its own, handing the hub
//     coalesced deltas through emit and, at the end, one terminal event.
//   - RoomBackend implements signaling.AIBackend: translate.request and transcribe.request, which signaling
//     runs on a worker per connection, outside the hub.
//   - BroadcastPolicy builds the AIPolicy that the hubs show in room.joined and push as ai.policy.
//
// The system prompt is the server's (prompts.go): the runner never forwards a message with a role of the
// client's choosing, the thread and the excerpt reach the model as data, and no key, prompt or answer is logged
// here: the log lines carry ids, codes and sizes only.

// broadcastMaxStream bounds one broadcast answer whatever ai.max_stream_seconds says: a room waits for it with the
// one-run-per-room rule, and the hub has a watchdog of its own just above it.
const broadcastMaxStream = 10 * time.Minute

// RoomRunnerConfig wires a RoomRunner.
type RoomRunnerConfig struct {
	// Chat is the chat service shared with the REST handlers (the same limiter, the same registry).
	Chat *ChatService
	// Config returns the current AI configuration, read-only (a config.Live snapshot).
	Config func() *config.AIConfig
	// Logger; nil discards.
	Logger *slog.Logger
	// MaxStream bounds one answer; 0 is broadcastMaxStream. The smaller of it and ai.max_stream_seconds applies.
	MaxStream time.Duration
	// Metrics receives the metrics of the broadcast answers (transport "ws"); nil counts nothing. Each answer is
	// logged (one INFO line) and then counted.
	Metrics Metrics
}

// RoomRunner is the room.AIRunner over the chat capability. It is safe for concurrent use; Close cancels the
// runs in flight and waits for their goroutines.
type RoomRunner struct {
	c      RoomRunnerConfig
	obs    *Observer
	ctx    context.Context
	cancel context.CancelFunc

	mu     sync.Mutex
	closed bool
	wg     sync.WaitGroup
}

var _ room.AIRunner = (*RoomRunner)(nil)

// NewRoomRunner validates the wiring.
func NewRoomRunner(c RoomRunnerConfig) (*RoomRunner, error) {
	if c.Chat == nil || c.Config == nil {
		return nil, errors.New("ai: room runner needs a chat service and a config source")
	}
	if c.Logger == nil {
		c.Logger = slog.New(slog.DiscardHandler)
	}
	if c.MaxStream <= 0 {
		c.MaxStream = broadcastMaxStream
	}
	r := &RoomRunner{c: c, obs: NewObserver(c.Metrics, WithObserverLogger(c.Logger))}
	r.ctx, r.cancel = context.WithCancel(context.Background())
	return r, nil
}

// Close cancels every run in flight, refuses new ones and waits for the goroutines to end. Idempotent.
func (r *RoomRunner) Close() {
	r.mu.Lock()
	r.closed = true
	r.mu.Unlock()
	r.cancel()
	r.wg.Wait()
}

// Start implements room.AIRunner. Everything that can fail for a reason of the request (the provider, the
// model, the limits, the size of the prompt) fails here, synchronously and without touching the network, as a
// *protocol.CodedError that the hub puts in the ack. ctx ends with the room: the run stops with it.
func (r *RoomRunner) Start(ctx context.Context, req room.AIRunRequest, emit func(room.AIEvent)) (cancelRun func(), err error) {
	call := r.obs.Begin("chat", TransportWS)
	call.SetProvider(r.c.Chat.c.Registry.ProviderIDFor(CapChat, req.ProviderID))
	defer func() {
		if err != nil { // refused at admission: the answer never starts, so this is where it is counted
			call.Finish(callContext(ctx, req), protocol.CodeOf(err))
		}
	}()
	cfg := r.c.Config()
	if cfg == nil {
		return nil, protocol.NewError(protocol.CodeAIDisabled, "", "AI is disabled")
	}
	if ctx.Err() != nil {
		return nil, protocol.NewError(protocol.CodeServerShuttingDown, "", "the room is closing")
	}
	if err := r.noNetwork(req); err != nil {
		return nil, err
	}
	run, err := r.c.Chat.Start(ctx, chatInputOf(cfg, req))
	if err != nil {
		return nil, startError(err)
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		run.Close()
		return nil, protocol.NewError(protocol.CodeServerShuttingDown, "", "the server is shutting down")
	}
	r.wg.Add(1)
	r.mu.Unlock()

	limit := r.c.MaxStream
	if s := time.Duration(cfg.MaxStreamSeconds) * time.Second; s > 0 && s < limit {
		limit = s
	}
	rctx, cancel := context.WithTimeout(ctx, limit)
	stop := context.AfterFunc(r.ctx, cancel) //nolint:contextcheck // the runner's own context: Close ends the run too, whatever the room does
	go func() {
		defer r.wg.Done()
		defer cancel()
		defer stop()
		defer run.Close()
		r.stream(rctx, run, req, call, emit)
	}()
	return cancel, nil
}

// noNetwork refuses, before the chat service sees the request, a provider/model pair that admission could only check
// over the network: a provider without a static model list and without allow_any_model whose model is not its
// default has to be looked up in GET /models (Registry.ResolveContext), and Start runs on the goroutine of the hub,
// which never waits for the network. The hub only asks for the default model or one of the static list, so this
// matters when the policy of the hub is one step ahead of the registry (a reload in progress) or a caller leaves
// the provider or the model empty: the request fails with ai.model_not_allowed, with no request to the provider. The
// check reads the registry's own snapshot, no I/O.
func (r *RoomRunner) noNetwork(req room.AIRunRequest) error {
	if req.ProviderID == "" {
		return protocol.NewError(protocol.CodeAIProviderUnknown, "provider", "unknown provider")
	}
	p, ok := r.c.Chat.c.Registry.Get(req.ProviderID)
	if !ok {
		return nil // unknown provider: the chat service says so without any I/O
	}
	if op, ok := p.(*openAIProvider); ok && len(op.models) == 0 && !op.anyModel && req.Model != op.info.DefaultModel {
		return protocol.NewError(protocol.CodeAIModelNotAllowed, "model", "model not allowed")
	}
	return nil
}

// stream runs one answer to its end: deltas through emit (the coalescing is the chat run's: 50 ms or 1 KiB), then
// exactly one terminal event.
//
// The request is logged and counted (call.Finish) BEFORE the terminal event goes out: whoever sees the end of the
// answer finds the counter.
func (r *RoomRunner) stream(ctx context.Context, run *ChatRun, req room.AIRunRequest, call *Call, emit func(room.AIEvent)) {
	id := req.RequestID
	defer func() {
		if p := recover(); p != nil { // a bug here must not take the process down: the room is told the run failed
			r.c.Logger.Error("ai room runner panicked", "request", id, "panic_type", fmt.Sprintf("%T", p))
			call.Finish(callContext(ctx, req), protocol.CodeInternal) // no-op when the answer was counted already
			emit(room.AIEvent{RequestID: id, Err: &protocol.ErrorBody{Code: protocol.CodeInternal, Message: "Internal error."}})
		}
	}()
	if err := run.Open(ctx); err != nil {
		body := failureBody(err)
		call.Finish(callContext(ctx, req), body.Code)
		emit(room.AIEvent{RequestID: id, Err: body})
		return
	}
	call.StreamStarted()
	res, err := run.Drain(ctx, func(delta string) error {
		emit(room.AIEvent{RequestID: id, Delta: delta})
		return nil
	})
	call.AddUsage(res.Usage)
	call.FirstToken(res.FirstToken)
	if err != nil {
		body := failureBody(err)
		call.Finish(callContext(ctx, req), body.Code)
		emit(room.AIEvent{RequestID: id, Err: body})
		return
	}
	call.Finish(callContext(ctx, req), "")
	ev := room.AIEvent{RequestID: id, Done: true, Text: res.Text, FinishReason: finishReasonOf(res.FinishReason)}
	if u := res.Usage; u != nil {
		ev.Usage = &protocol.AIUsage{PromptTokens: u.PromptTokens, CompletionTokens: u.CompletionTokens}
	}
	emit(ev)
}

// callContext carries the room and the peer of a request to the redacting log handler (room ids are hashed there).
// The id of the broadcast request is the request_id of its line (translate and transcribe have none).
func callContext(ctx context.Context, req room.AIRunRequest) context.Context {
	ctx = logging.WithPeerID(logging.WithRoomID(context.WithoutCancel(ctx), string(req.RoomID)), string(req.RequestedBy))
	if req.RequestID != "" {
		ctx = logging.WithRequestID(ctx, req.RequestID)
	}
	return ctx
}

func finishReasonOf(s string) protocol.AIFinishReason {
	switch r := protocol.AIFinishReason(s); r {
	case protocol.AIFinishLength, protocol.AIFinishContentFilter:
		return r
	}
	return protocol.AIFinishStop
}

// failureBody is the terminal error of a run that failed after it started: a fixed message per code, never the text
// of the upstream.
func failureBody(err error) *protocol.ErrorBody {
	m := MapChatError(err)
	return &protocol.ErrorBody{Code: m.Code, Message: m.Message}
}

// startError turns an error of ChatService.Start into the *protocol.CodedError of the ack. The codes that mean
// "the request in itself is wrong" (api.validation_failed, the REST code) become protocol.invalid_payload, the one
// the WebSocket clients know for it.
func startError(err error) error {
	m := MapChatError(err)
	code, field := m.Code, ""
	if code == protocol.CodeAPIValidationFailed {
		code = protocol.CodeProtocolInvalidPayload
		switch {
		case m.Field == "excerpt":
			field = "/payload/excerpt"
		case strings.HasPrefix(m.Field, "messages"):
			field = "/payload/prompt"
		}
	}
	return &protocol.CodedError{Code: code, Message: m.Message, Field: field, RetryAfterMs: retryAfterMs(m.RetryAfter)}
}

func retryAfterMs(d time.Duration) int64 {
	if d <= 0 {
		return 0
	}
	return (d.Nanoseconds() + int64(time.Millisecond) - 1) / int64(time.Millisecond)
}

// chatInputOf builds the ChatInput of a hub request. The thread is the room's context: it is dropped when
// ai.capabilities.chat.room_context is none, trimmed to ai.max_context_messages (whole exchanges, oldest first
// out) and each turn is cut to ai.max_message_chars; the question of a participant carries its (sanitised) name.
// The excerpt is the hub's, with the names it resolved; ChatService itself ignores it unless room_context is
// ai_thread_and_excerpts.
func chatInputOf(cfg *config.AIConfig, req room.AIRunRequest) ChatInput {
	in := ChatInput{
		ProviderID: req.ProviderID, Model: req.Model, Temperature: req.Temperature, MaxTokens: req.MaxTokens,
		Broadcast: true, Requester: req.RequesterName,
		RoomID: string(req.RoomID), PeerID: string(req.RequestedBy), RequestID: req.RequestID,
	}
	if req.IP.IsValid() {
		in.IP = req.IP.String()
	}
	if cfg.Capabilities.Chat.RoomContext != config.AIRoomContextNone {
		in.Messages = threadMessages(cfg, req.Context)
	}
	in.Messages = append(in.Messages, Message{Role: "user", Content: req.Prompt})
	for _, l := range req.Excerpt {
		in.Excerpt = append(in.Excerpt, ExcerptLine{Name: l.Name, At: l.At, Text: l.Text})
	}
	return in
}

// threadMessages turns the room thread (user/assistant pairs, oldest first) into the history of a request.
func threadMessages(cfg *config.AIConfig, thread []room.AIThreadEntry) []Message {
	maxChars := cfg.MaxMessageChars
	var out []Message
	for i := 0; i+1 < len(thread); i += 2 {
		u, a := thread[i], thread[i+1]
		if u.Role != "user" || a.Role != "assistant" {
			continue
		}
		prefix := "Question from " + SanitizeLabel(u.Name, MaxLabelRunes, "a participant") + ":\n"
		q, ok1 := cleanText(prefix+cutRunes(u.Content, max(maxChars-utf8.RuneCountInString(prefix), 0)), maxChars, true, 1)
		ans, ok2 := cleanText(cutRunes(a.Content, maxChars), maxChars, true, 1)
		if ok1 && ok2 {
			out = append(out, Message{Role: "user", Content: q}, Message{Role: "assistant", Content: ans})
		}
	}
	if keep := cfg.MaxContextMessages &^ 1; len(out) > keep { // whole exchanges only
		out = out[len(out)-keep:]
	}
	return out
}

// cutRunes cuts s to at most n code points.
func cutRunes(s string, n int) string {
	if n <= 0 {
		return ""
	}
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n])
}

// ---- the room policy ----

// BroadcastPolicy is the AI policy that the hubs show in room.joined and push as ai.policy, derived from the
// configuration alone (the same for every room): who may use the broadcast, which server providers (never a
// key, never a URL) and which models. A provider takes part when it declares the chat capability; the one of the
// capability comes first, so that it is the default of a request that names none. The models of a provider are
// its static list; a provider that discovers its models lists none, and only its default model is allowed for
// the room: admitting a broadcast request must never wait for GET /models. The default model of the provider
// of the chat capability is the capability's own model when that can be checked without the network (a static
// list, allow_any_model, or the provider's default), otherwise the provider's default.
func BroadcastPolicy(cfg *config.AIConfig) protocol.AIPolicy {
	pol := protocol.AIPolicy{BroadcastProviders: []protocol.AIPolicyProvider{}}
	if cfg == nil || !cfg.Enabled || len(cfg.Providers) == 0 {
		return pol
	}
	pol.Enabled = true
	pol.BYOKAllowed = cfg.BYOK.IsEnabled()
	chat := cfg.Capabilities.Chat
	if !chat.Enabled {
		return pol
	}
	chatProvider := cfg.CapabilityProviderID(config.AICapChat)
	for i := range cfg.Providers {
		p := &cfg.Providers[i]
		if !p.HasCapability(config.AICapChat) {
			continue
		}
		e := protocol.AIPolicyProvider{ID: p.ID, Name: p.Name, DefaultModel: p.DefaultModel, Models: append([]string{}, p.Models...)}
		if e.Name == "" {
			e.Name = p.ID
		}
		if p.ID == chatProvider && chat.Model != "" && (len(p.Models) > 0 || p.AllowAnyModel || chat.Model == p.DefaultModel) {
			e.DefaultModel = chat.Model
		}
		if p.ID == chatProvider {
			pol.BroadcastProviders = append([]protocol.AIPolicyProvider{e}, pol.BroadcastProviders...)
		} else {
			pol.BroadcastProviders = append(pol.BroadcastProviders, e)
		}
	}
	pol.PrivateAllowed = len(pol.BroadcastProviders) > 0
	pol.BroadcastAllowed = chat.AllowBroadcast && pol.PrivateAllowed
	return pol
}

// Policy is BroadcastPolicy of the current configuration: the function the room manager calls (room.Deps.AIPolicy).
func (r *RoomRunner) Policy() protocol.AIPolicy { return BroadcastPolicy(r.c.Config()) }

// ---- translate.request and transcribe.request ----

// RoomBackend implements signaling.AIBackend over the translate and the transcribe services. Both are optional: a
// nil service answers translate.disabled / transcribe.disabled. Every error it returns is a *protocol.CodedError
// with a fixed message, so that signaling can pass it to the client as it is; nothing of the text, the audio or
// the upstream's answer is in it, and nothing of them is logged here.
type RoomBackend struct {
	translate  *TranslateService
	transcribe *TranscribeService
	obs        *Observer
}

// BackendOption customizes NewRoomBackend.
type BackendOption func(*RoomBackend)

// WithBackendMetrics makes the backend log and count its requests (capabilities translate and transcribe,
// transport "ws"). A request is logged (one INFO line, no text, no audio) and then counted.
func WithBackendMetrics(m Metrics, l *slog.Logger) BackendOption {
	return func(b *RoomBackend) { b.obs = NewObserver(m, WithObserverLogger(l)) }
}

// NewRoomBackend wires the backend.
func NewRoomBackend(translate *TranslateService, transcribe *TranscribeService, opts ...BackendOption) *RoomBackend {
	b := &RoomBackend{translate: translate, transcribe: transcribe}
	for _, o := range opts {
		o(b)
	}
	return b
}

func backendContext(ctx context.Context, roomID, peerID string) context.Context {
	return logging.WithPeerID(logging.WithRoomID(context.WithoutCancel(ctx), roomID), peerID)
}

// Translate implements signaling.AIBackend. The per-peer bucket and the room are the limiter's; the text and the
// language are validated again by the service (the router checked the shape and the length).
func (b *RoomBackend) Translate(ctx context.Context, roomID, peerID string, req protocol.TranslateRequest) (protocol.TranslateResult, error) {
	call := b.obs.Begin("translate", TransportWS)
	if b.translate == nil {
		call.Finish(backendContext(ctx, roomID, peerID), protocol.CodeTranslateDisabled)
		return protocol.TranslateResult{}, protocol.NewError(protocol.CodeTranslateDisabled, "", "translation is not available")
	}
	call.SetProvider(b.translate.c.Registry.ProviderIDFor(CapTranslate, ""))
	res, err := b.translate.Translate(ctx, TranslateInput{Text: req.Text, TargetLanguage: req.TargetLanguage, RoomID: roomID, PeerID: peerID})
	if err != nil {
		cerr := translateError(err)
		call.Finish(backendContext(ctx, roomID, peerID), protocol.CodeOf(cerr))
		return protocol.TranslateResult{}, cerr
	}
	if u := res.Usage; u != (Usage{}) {
		call.AddUsage(&u)
	}
	call.Finish(backendContext(ctx, roomID, peerID), "")
	return protocol.TranslateResult{Text: res.Text, TargetLanguage: res.TargetLanguage}, nil
}

// Transcribe implements signaling.AIBackend. The audio is decoded, checked and sent by the service and never kept.
func (b *RoomBackend) Transcribe(ctx context.Context, roomID, peerID string, req protocol.TranscribeRequest) (protocol.TranscribeResult, error) {
	call := b.obs.Begin("transcribe", TransportWS)
	if b.transcribe == nil {
		call.Finish(backendContext(ctx, roomID, peerID), protocol.CodeTranscribeDisabled)
		return protocol.TranscribeResult{}, protocol.NewError(protocol.CodeTranscribeDisabled, "", "transcription is not available")
	}
	call.SetProvider(b.transcribe.ProviderIDFor(""))
	res, err := b.transcribe.Transcribe(ctx, TranscribeInput{
		Base64: req.Audio, MIMEType: req.MimeType, Language: req.Language, DurationMs: req.DurationMs,
		Meta: RequestMeta{RoomID: roomID, PeerID: peerID},
	})
	if err != nil {
		cerr := transcribeError(err)
		call.Finish(backendContext(ctx, roomID, peerID), protocol.CodeOf(cerr))
		return protocol.TranscribeResult{}, cerr
	}
	call.Finish(backendContext(ctx, roomID, peerID), "")
	return protocol.TranscribeResult{Text: res.Text, Language: res.Language}, nil
}

func translateError(err error) error {
	m := MapTranslateError(err)
	return &protocol.CodedError{Code: m.Code, Message: m.Message, Field: m.Field, RetryAfterMs: retryAfterMs(m.RetryAfter)}
}

func transcribeError(err error) error {
	var rr *RateRefusal
	if errors.As(err, &rr) {
		if b := rr.Decision.ErrorBody(); b != nil {
			return &protocol.CodedError{Code: b.Code, Message: b.Message, RetryAfterMs: b.RetryAfterMs}
		}
	}
	var ce *protocol.CodedError
	if errors.As(err, &ce) {
		return ce // transcribe.*, protocol.too_large, server.busy: fixed messages of the service
	}
	m := MapChatError(err)
	return &protocol.CodedError{Code: m.Code, Message: m.Message, RetryAfterMs: retryAfterMs(m.RetryAfter)}
}

// ---- start-up probe ----

// Probe asks provider id for its model list over the network, whatever its configuration says (a provider with
// a static list answers Models without any I/O, so it could not tell the operator that its host is gone). The
// result is discarded: only the error matters, and it is one of the client: it carries no key. cmd/server
// calls it once per provider at start-up and logs a WARN for each that fails.
func (r *Registry) Probe(ctx context.Context, id string) error {
	p, ok := r.Get(id)
	if !ok {
		return protocol.NewError(protocol.CodeAIProviderUnknown, "provider", "unknown provider")
	}
	op, ok := p.(*openAIProvider)
	if !ok {
		return errors.New("ai: unsupported provider implementation")
	}
	if _, err := op.client.Models(ctx); err != nil {
		return fmt.Errorf("ai: probe: %w", err)
	}
	return nil
}
