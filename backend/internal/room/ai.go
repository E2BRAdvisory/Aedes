package room

import (
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The broadcast AI of a room (P3-T12, R10, 02 section 5.17, 03 section 3.7): ai.request and ai.cancel are
// member commands (member.go); the events of the runner come back as AIChunkCmd, AIDoneCmd and AIErrorCmd, plain
// executors that no session sends. The hub never waits for the runner: Start returns at once (the adapter of
// internal/ai spawns its own goroutine), the chunks re-enter through Submit (aiEmitter), and the hub assigns the
// monotonic seq, keeps the thread and fans the frames out.
//
// What the hub decides itself, from its own tables and never from the payload: whether the policy allows a
// broadcast, which provider and model, who may cancel (the requester or a presenter-level member), how the lines
// of the excerpt are attributed (the display name of a member, "Former participant" for anybody else) and what
// the runner gets as context (the thread of the room). The prompt, the excerpt and the answers are user content:
// no command of this file renders them (String, GoString and LogValue show sizes) and no log line carries them.

// ---- ai.request ----

// AIRequestCmd is ai.request: a broadcast question to the AI of the room. It is a request: the ack is
// AIRequestResult{requestId, providerId, model}, queued BEFORE the first ai.chunk (the seq 0 header that every member,
// the requester included, gets so that all of them open the same bubble).
type AIRequestCmd struct {
	MemberCmd
	// Req is the decoded, validated and normalised payload. The hub only reads it. (Not named Request: that would
	// hide MemberCmd.Request, the flag that tells a request from an event.)
	Req protocol.AIRequest
}

// String, GoString and LogValue show the size of the question, never the question.
func (c AIRequestCmd) String() string {
	return fmt.Sprintf("room.AIRequestCmd{session=%s id=%s prompt_chars=%d excerpt=%d}",
		c.Session, c.ID, utf8.RuneCountInString(c.Req.Prompt), len(c.Req.Excerpt))
}

// GoString implements fmt.GoStringer.
func (c AIRequestCmd) GoString() string { return c.String() }

// LogValue implements slog.LogValuer.
func (c AIRequestCmd) LogValue() slog.Value {
	return slog.GroupValue(slog.String("session", string(c.Session)), slog.String("id", c.ID),
		slog.Int("prompt_chars", utf8.RuneCountInString(c.Req.Prompt)), slog.Int("excerpt", len(c.Req.Excerpt)))
}

var (
	errAIDisabled      = &protocol.ErrorBody{Code: protocol.CodeAIDisabled, Message: "AI is disabled"}
	errAIBroadcastOff  = &protocol.ErrorBody{Code: protocol.CodeAICapabilityDisabled, Message: "broadcast answers are not allowed in this room"}
	errAIQuota         = &protocol.ErrorBody{Code: protocol.CodeAIQuotaExceeded, Message: "an AI answer is already being written in this room"}
	errAIUnavailable   = &protocol.ErrorBody{Code: protocol.CodeServerUnavailable, Message: "AI is not available"}
	errAISummarizeOnWS = &protocol.ErrorBody{Code: protocol.CodeAICapabilityDisabled, Message: "summaries are not available to the room, use the summary endpoint", Field: "/payload/capability"}
)

func (c AIRequestCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	req := &c.Req
	if req.RequestID != "" && req.RequestID != c.ID { // the id of the request is the id of the envelope
		h.refuse(&c.MemberCmd, &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Field: "/payload/requestId", Message: "requestId must equal the envelope id"})
		return
	}
	pol := h.aiPolicy()
	switch {
	case !pol.Enabled:
		h.refuse(&c.MemberCmd, errAIDisabled)
		return
	case !pol.BroadcastAllowed:
		h.refuse(&c.MemberCmd, errAIBroadcastOff)
		return
	case req.Capability == protocol.AICapabilitySummarize:
		h.refuse(&c.MemberCmd, errAISummarizeOnWS)
		return
	case h.ai == nil:
		h.refuse(&c.MemberCmd, errAIUnavailable)
		return
	}
	st := h.aiSt()
	if st.run != nil { // one active broadcast per room
		h.refuse(&c.MemberCmd, errAIQuota)
		return
	}
	prov, model, e := aiResolve(pol, req.ProviderID, req.Model)
	if e != nil {
		h.refuse(&c.MemberCmd, e)
		return
	}
	excerpt, e := h.aiExcerpt(req.Excerpt)
	if e != nil {
		h.refuse(&c.MemberCmd, e)
		return
	}
	run := &aiRun{id: c.ID, by: from.id, byName: from.name, provider: prov.Name, model: model, prompt: req.Prompt, seq: 1}
	rr := AIRunRequest{
		RequestID: c.ID, RoomID: h.id, RequestedBy: from.id, RequesterName: from.name, IP: from.ip,
		Prompt: req.Prompt, ProviderID: prov.ID, Model: model, Excerpt: excerpt, Context: st.snapshot(),
	}
	if p := req.Params; p != nil { // copies: the runner must not hold pointers into the command
		if p.Temperature != nil {
			t := *p.Temperature
			rr.Temperature = &t
		}
		if p.MaxTokens != nil {
			rr.MaxTokens = *p.MaxTokens
		}
	}
	// ctx ends with the hub (the room closing, a rebuild); Start returns at once, the run goes on in the goroutine of the runner.
	cancel, err := h.ai.Start(h.ctx, rr, newAIEmitter(h, c.ID, st.submit).emit)
	if err != nil {
		h.refuse(&c.MemberCmd, h.aiStartBody(err))
		return
	}
	if cancel == nil {
		cancel = func() {}
	}
	run.cancel = cancel
	st.run = run
	h.schedule(timerAIRun, aiRunWatchdog)
	// The ack first, then the header: a client sees the answer to its request before the first chunk.
	h.respond(&c.MemberCmd, from, protocol.AIRequestResult{RequestID: c.ID, ProviderID: prov.ID, Model: model})
	h.aiSend(run, "ai.chunk", aiHeaderChunk(run), false)
}

// aiResolve picks the provider and the model of a request from the policy of the room: the provider must be
// one of the broadcast providers (the first one when the request names none), the model the default one of that
// provider or one of its listed models. A model outside that set is refused even if the provider would take it
// (a provider that discovers its models lists none: only its default is allowed, so that admitting a request never waits
// for the network).
func aiResolve(pol protocol.AIPolicy, providerID, model string) (protocol.AIPolicyProvider, string, *protocol.ErrorBody) {
	var prov protocol.AIPolicyProvider
	switch {
	case len(pol.BroadcastProviders) == 0:
		return prov, "", &protocol.ErrorBody{Code: protocol.CodeAIProviderUnknown, Message: "no provider is available for the room", Field: "/payload/providerId"}
	case providerID == "":
		prov = pol.BroadcastProviders[0]
	default:
		i := slices.IndexFunc(pol.BroadcastProviders, func(p protocol.AIPolicyProvider) bool { return p.ID == providerID })
		if i < 0 {
			return prov, "", &protocol.ErrorBody{Code: protocol.CodeAIProviderUnknown, Message: "unknown provider", Field: "/payload/providerId"}
		}
		prov = pol.BroadcastProviders[i]
	}
	if model == "" {
		model = prov.DefaultModel
	}
	if model != prov.DefaultModel && !slices.Contains(prov.Models, model) {
		return prov, "", &protocol.ErrorBody{Code: protocol.CodeAIModelNotAllowed, Message: "model not allowed", Field: "/payload/model"}
	}
	return prov, model, nil
}

// aiExcerpt resolves the lines of the excerpt: the hub's own display name of the member whose peer id it is,
// FormerParticipant for any other id, so that a client cannot put words in a forged name. The limits
// are those of the specification (R11: 20 lines, 16 KiB of text); the router checked them with the
// configured values, and a request that got here with more is refused again.
func (h *hub) aiExcerpt(lines []protocol.AIExcerptLine) ([]AIExcerptEntry, *protocol.ErrorBody) {
	bad := func(msg string) *protocol.ErrorBody {
		return &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Field: "/payload/excerpt", Message: msg}
	}
	if len(lines) > protocol.AIExcerptLinesMaxDefault {
		return nil, bad("too many excerpt lines")
	}
	out := make([]AIExcerptEntry, 0, len(lines))
	total := 0
	for _, l := range lines {
		if total += len(l.Text); total > protocol.AIExcerptMaxBytes {
			return nil, bad("excerpt too large")
		}
		name := FormerParticipant
		if p := h.peerByID(PeerID(l.PeerID)); p != nil {
			name = p.name
		}
		out = append(out, AIExcerptEntry{Name: name, At: time.UnixMilli(l.At).UTC(), Text: l.Text})
	}
	return out, nil
}

// aiStartBody is the failure of AIRunner.Start as the ack carries it: the code of a *protocol.CodedError (rate
// limit, quota, budget, provider, model: the adapter decided it synchronously, nothing was started), internal for
// anything else, whose text is never sent nor logged (an error of an upstream may carry what a user typed).
func (h *hub) aiStartBody(err error) *protocol.ErrorBody {
	var ce *protocol.CodedError
	if errors.As(err, &ce) {
		b := ce.Body()
		return &b
	}
	h.log.Error("ai_start_failed", "error_type", fmt.Sprintf("%T", err))
	return errInternal
}

// ---- ai.cancel ----

// AICancelCmd is ai.cancel: the requester, or any presenter-level member (the host included), cancels the run in
// flight. Anybody else gets auth.forbidden. The run ends with ai.error{ai.cancelled} to every member, pushed before
// the ack, and a chunk or a done that the runner still delivers is dropped (the id is no longer the one in
// flight). A request that is not in flight any more (it ended a moment ago, the id is stale) is a success: there
// is nothing left to cancel and nobody learns anything from the answer.
type AICancelCmd struct {
	MemberCmd
	RequestID string
}

func (c AICancelCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	var run *aiRun
	if st := h.st.ai; st != nil && st.run != nil && st.run.id == c.RequestID {
		run = st.run
	}
	if run == nil {
		h.respond(&c.MemberCmd, from, struct{}{})
		return
	}
	if from.id != run.by && !from.role.PresenterLevel() {
		h.refuse(&c.MemberCmd, errForbidden)
		return
	}
	h.aiEnd(run)
	h.respond(&c.MemberCmd, from, struct{}{}, func() {
		h.aiSend(run, "ai.error", aiErrorPayload(run, &protocol.ErrorBody{Code: protocol.CodeAICancelled, Message: "The request was cancelled."}), false)
	})
}

// ---- the events of the runner ----

// AIChunkCmd carries the text the runner streamed since the last one (already merged under contention by
// the emitter). The hub gives it the next seq and fans out ai.chunk; a chunk of a run that is not the one in flight
// (cancelled, ended, unknown) is dropped. It is a plain executor: no session sends it.
type AIChunkCmd struct {
	RequestID string
	Delta     string
}

func (AIChunkCmd) isCommand() {}

// String, GoString and LogValue show the size, never the text.
func (c AIChunkCmd) String() string {
	return fmt.Sprintf("room.AIChunkCmd{request=%s chars=%d}", c.RequestID, utf8.RuneCountInString(c.Delta))
}

// GoString implements fmt.GoStringer.
func (c AIChunkCmd) GoString() string { return c.String() }

// LogValue implements slog.LogValuer.
func (c AIChunkCmd) LogValue() slog.Value {
	return slog.GroupValue(slog.String("request", c.RequestID), slog.Int("chars", utf8.RuneCountInString(c.Delta)))
}

func (c AIChunkCmd) exec(h *hub) {
	run := h.aiRunOf(c.RequestID)
	if run == nil || c.Delta == "" {
		return
	}
	delta := cutUTF8(c.Delta, aiPendingMax) // the emitter bounds it already; the frame must fit whoever sent it
	run.note(delta)
	seq := run.seq
	run.seq++
	h.aiSend(run, "ai.chunk", protocol.AIChunk{RequestID: run.id, Seq: seq, Delta: delta, RequestedBy: string(run.by)}, true)
}

// AIDoneCmd ends the run in flight with the whole answer. The hub appends the exchange to the thread (only now:
// a run that failed or was cancelled leaves nothing) and fans out ai.done, which is never droppable: every member
// converges on Text, whatever chunks it lost or whether it joined mid-stream.
type AIDoneCmd struct {
	RequestID    string
	Text         string
	FinishReason protocol.AIFinishReason
	Usage        *protocol.AIUsage
}

func (AIDoneCmd) isCommand() {}

// String, GoString and LogValue show the size, never the answer.
func (c AIDoneCmd) String() string {
	return fmt.Sprintf("room.AIDoneCmd{request=%s chars=%d}", c.RequestID, utf8.RuneCountInString(c.Text))
}

// GoString implements fmt.GoStringer.
func (c AIDoneCmd) GoString() string { return c.String() }

// LogValue implements slog.LogValuer.
func (c AIDoneCmd) LogValue() slog.Value {
	return slog.GroupValue(slog.String("request", c.RequestID), slog.Int("chars", utf8.RuneCountInString(c.Text)))
}

func (c AIDoneCmd) exec(h *hub) {
	run := h.aiRunOf(c.RequestID)
	if run == nil {
		return
	}
	reason := c.FinishReason
	switch reason {
	case protocol.AIFinishStop, protocol.AIFinishLength, protocol.AIFinishContentFilter:
	default:
		reason = protocol.AIFinishStop
	}
	h.aiEnd(run)
	h.st.ai.appendTurn(run, c.Text)
	h.aiSend(run, "ai.done", protocol.AIDone{
		RequestID: run.id, FinishReason: reason, Text: c.Text, Usage: c.Usage, RequestedBy: string(run.by),
	}, false)
}

// AIErrorCmd ends the run in flight with a failure, for every member. The thread does not change. A code that is
// not an ai.* code of the registry (02 section 5.17) is reported as ai.upstream_unavailable with a fixed
// message: whatever the runner wrote in the message is not trusted, only cut.
type AIErrorCmd struct {
	RequestID string
	Err       protocol.ErrorBody
}

func (AIErrorCmd) isCommand() {}

// String, GoString and LogValue show the code only.
func (c AIErrorCmd) String() string {
	return fmt.Sprintf("room.AIErrorCmd{request=%s code=%s}", c.RequestID, c.Err.Code)
}

// GoString implements fmt.GoStringer.
func (c AIErrorCmd) GoString() string { return c.String() }

// LogValue implements slog.LogValuer.
func (c AIErrorCmd) LogValue() slog.Value {
	return slog.GroupValue(slog.String("request", c.RequestID), slog.String("code", string(c.Err.Code)))
}

func (c AIErrorCmd) exec(h *hub) {
	run := h.aiRunOf(c.RequestID)
	if run == nil {
		return
	}
	e := c.Err
	if !strings.HasPrefix(string(e.Code), "ai.") {
		e = protocol.ErrorBody{Code: protocol.CodeAIUpstreamUnavailable, Message: "The AI request failed."}
	} else if r := []rune(e.Message); len(r) > aiMessageMax {
		e.Message = string(r[:aiMessageMax])
	}
	h.aiEnd(run)
	h.aiSend(run, "ai.error", aiErrorPayload(run, &e), false)
}

// aiRunOf is the run in flight when its id is id, nil otherwise (the event is stale: dropped).
func (h *hub) aiRunOf(id string) *aiRun {
	if st := h.st.ai; st != nil && st.run != nil && st.run.id == id {
		return st.run
	}
	h.log.Debug("ai_event_dropped", "request", id)
	return nil
}

// ---- ai.policy ----

// AIPolicyCmd makes the hub push its current AI policy to every member (ai.policy), after the configuration
// was reloaded (02 section 5.17: the policy is pushed whenever it changes). The run in flight, if any, goes on.
type AIPolicyCmd struct{}

func (AIPolicyCmd) isCommand() {}

func (AIPolicyCmd) exec(h *hub) {
	b, err := h.encode("ai.policy", h.aiPolicy())
	if err != nil {
		h.log.Error("ai_policy_encode", "err", err)
		return
	}
	h.broadcast(OutboundFrame{Bytes: b}, "")
}

// PushAIPolicy tells every room of m to push its AI policy to its members, and returns how many rooms could not
// be told because their queue was full (they still have the old policy until the next change or join). It only
// enqueues: it never waits for a hub. Only the manager of this package is supported: any other implementation of
// RoomManager has no rooms to reach from here and gets 0.
func PushAIPolicy(m RoomManager) (skipped int) {
	mm, ok := m.(*manager)
	if !ok {
		return 0
	}
	mm.mu.RLock()
	hubs := make([]*hub, 0, len(mm.rooms))
	for _, h := range mm.rooms {
		hubs = append(hubs, h)
	}
	mm.mu.RUnlock()
	for _, h := range hubs {
		if err := h.TrySubmit(AIPolicyCmd{}); err != nil && !errors.Is(err, ErrHubClosed) {
			skipped++
		}
	}
	return skipped
}

var (
	_ executor = AIRequestCmd{}
	_ executor = AICancelCmd{}
	_ executor = AIChunkCmd{}
	_ executor = AIDoneCmd{}
	_ executor = AIErrorCmd{}
	_ executor = AIPolicyCmd{}
)
