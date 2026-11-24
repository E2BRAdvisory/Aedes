package room

import (
	"context"
	"errors"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The state of the broadcast AI of a room (P3-T12, R10, 03 section 3.7): the one run in flight, the
// shared thread of past exchanges and the bridge that brings the events of an AIRunner back into the
// hub. The commands that use them are in ai.go.
//
// Everything here except aiEmitter is touched only by the hub goroutine. The emitter runs on the
// goroutine of the runner and reaches the hub only through Submit, so it holds no pointer to the
// state of the room.

// AIThreadTurns is the number of user/assistant exchanges the hub keeps as the context of the next
// broadcast request (03 section 1.2: a bounded ring, discarded with the room). The runner trims it
// further to ai.max_context_messages.
const AIThreadTurns = 20

// FormerParticipant labels a peer id of an excerpt that is not a member of the room (03 section 3.7).
const FormerParticipant = "Former participant"

const (
	// aiThreadEntryMax bounds the bytes kept of one turn of the thread (a turn that is longer is cut on
	// a character boundary): 40 entries of at most 8 KiB are 320 KiB per room.
	aiThreadEntryMax = 8 << 10
	// aiSnapshotMax bounds the text the hub keeps of the run in flight, to catch up a member that comes
	// in mid-stream. 128 KiB cannot exceed the 1 MiB of a frame whatever the escaping; past it the
	// snapshot is only the header and ai.done carries the rest.
	aiSnapshotMax = 128 << 10
	// aiPendingMax bounds the chunks the emitter holds while the hub does not take them, and the delta of one
	// ai.chunk (128 KiB cannot exceed the 1 MiB of a frame whatever the escaping): the excess is dropped, the
	// whole answer is in ai.done.
	aiPendingMax = 128 << 10
	// aiRunWatchdog ends a run whose runner never reports an end (a bug of the runner: the adapter
	// of internal/ai has its own, shorter limits). One run per room, so one timer.
	aiRunWatchdog = 15 * time.Minute
	// aiMessageMax bounds the text of an ai.error that came from the runner.
	aiMessageMax = 256
)

// aiSubmitTimeout is the budget of one Submit of the emitter (R10: 250 ms).
const aiSubmitTimeout = 250 * time.Millisecond

// timerAIRun (declared with the other timer kinds in hub.go) is the watchdog of the run in flight.

// aiState is the AI part of roomState. nil until the room first uses it (aiSt).
type aiState struct {
	// run is the one broadcast in flight, nil when none.
	run *aiRun
	// thread is the shared thread, oldest first, at most 2*AIThreadTurns entries. It grows only when a run ends
	// with ai.done: a failed or cancelled run leaves no turn.
	thread []AIThreadEntry
	// submit is the budget of the Submit of the emitters started from now on.
	submit time.Duration
}

// aiRun is the run in flight.
type aiRun struct {
	id string
	// by is the requester (a peer id: it may have left, the run goes on), byName its display name when asked.
	by     PeerID
	byName string
	// provider is the display name of the provider, model the model of the ack.
	provider, model string
	// prompt is the question as accepted.
	prompt string
	// seq is the seq of the next chunk; the header took 0.
	seq int
	// text is what was streamed so far, up to aiSnapshotMax; overflow says it was cut.
	text     strings.Builder
	overflow bool
	cancel   func()
}

// aiSt returns the AI state of the hub, creating it (and its watchdog handler and closer) on first use.
func (h *hub) aiSt() *aiState {
	if h.st.ai == nil {
		h.st.ai = &aiState{submit: aiSubmitTimeout}
		h.st.handlers[timerAIRun] = h.aiWatchdog
		h.st.closers = append(h.st.closers, h.aiClose)
	}
	return h.st.ai
}

// aiEnd ends the bookkeeping of run (the hub no longer expects its events): the watchdog is stopped and the
// runner cancelled (a no-op when it ended by itself).
func (h *hub) aiEnd(run *aiRun) {
	if st := h.st.ai; st != nil && st.run == run {
		st.run = nil
	}
	h.cancelTimer(timerAIRun)
	run.cancel()
}

// aiClose runs when the hub finishes (a closer): the run is cancelled so that no goroutine of the runner
// outlives the room. When the hub is being rebuilt the members are still here, and the successor knows
// nothing of the run: they are told it was interrupted, so that their placeholder does not wait forever.
// When the room closes the members were closed before the closers ran, and nobody is told.
func (h *hub) aiClose() {
	st := h.st.ai
	if st == nil || st.run == nil {
		return
	}
	run := st.run
	h.aiEnd(run)
	if len(h.st.peers) > 0 {
		h.aiSend(run, "ai.error", aiErrorPayload(run, &protocol.ErrorBody{
			Code: protocol.CodeAICancelled, Message: "The AI answer was interrupted.",
		}), false)
	}
}

// aiWatchdog is the handler of timerAIRun.
func (h *hub) aiWatchdog() {
	st := h.st.ai
	if st == nil || st.run == nil {
		return
	}
	run := st.run
	h.log.Warn("ai_run_watchdog", "request", run.id)
	h.aiEnd(run)
	h.aiSend(run, "ai.error", aiErrorPayload(run, &protocol.ErrorBody{
		Code: protocol.CodeAIUpstreamTimeout, Message: "The AI answer took too long.",
	}), false)
}

// appendTurn adds the exchange of a run that ended with ai.done and drops the oldest turns past the bound.
func (st *aiState) appendTurn(run *aiRun, answer string) {
	st.thread = append(st.thread,
		AIThreadEntry{Role: "user", Name: run.byName, Content: cutUTF8(run.prompt, aiThreadEntryMax)},
		AIThreadEntry{Role: "assistant", Name: run.provider, Content: cutUTF8(answer, aiThreadEntryMax)})
	if over := len(st.thread) - 2*AIThreadTurns; over > 0 {
		st.thread = append([]AIThreadEntry(nil), st.thread[over:]...)
	}
}

// snapshot is a copy of the thread, oldest first: nothing of the state leaves the hub by reference.
func (st *aiState) snapshot() []AIThreadEntry { return append([]AIThreadEntry(nil), st.thread...) }

// cutUTF8 cuts s to at most n bytes without splitting a character.
func cutUTF8(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// note adds streamed text to the snapshot of the run, up to aiSnapshotMax.
func (r *aiRun) note(delta string) {
	if r.overflow {
		return
	}
	if r.text.Len()+len(delta) > aiSnapshotMax {
		r.overflow = true
		r.text.Reset()
		return
	}
	r.text.WriteString(delta)
}

// aiSend encodes a server frame of run and fans it out to every member, in peer-id order. A chunk (intermediate)
// is droppable for every member but the requester: a slow peer loses it and converges on ai.done (02 section
// 1.7); a member in its resume grace gets none (it is caught up on the way back, see aiCatchUp). Everything else
// goes through relayTo, the one place where the grace buffer of a relay hooks in, and is never dropped.
func (h *hub) aiSend(run *aiRun, typ protocol.MessageType, payload any, intermediate bool) {
	var frame []byte
	var err error
	if done, ok := payload.(protocol.AIDone); ok {
		frame, err = h.encodeAIDone(done)
	} else {
		frame, err = h.encode(typ, payload)
	}
	if err != nil {
		h.log.Error("ai_encode", "type", string(typ), "err", err)
		return
	}
	ids := make([]PeerID, 0, len(h.st.peers))
	for id := range h.st.peers {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for _, id := range ids {
		p := h.st.peers[id]
		if intermediate && p.id != run.by {
			if p.connState() == protocol.ConnReconnecting {
				continue
			}
			h.sendTo(p, OutboundFrame{Bytes: frame, Droppable: true})
			continue
		}
		h.relayTo(p, OutboundFrame{Bytes: frame})
	}
}

// encodeAIDone encodes ai.done. The text of the runner is already cut to fit a frame; this is the hub's own check
// (the answer of a different adapter must not make a frame the connection would refuse): a text that does not
// fit is cut on a character boundary and the finish reason becomes "length".
func (h *hub) encodeAIDone(d protocol.AIDone) ([]byte, error) {
	for range 16 {
		b, err := h.encode("ai.done", d)
		if err != nil || len(b) <= protocol.OutboundEnvelopeMaxBytes {
			return b, err
		}
		d.Text = cutUTF8(d.Text, len(d.Text)*3/4)
		d.FinishReason = protocol.AIFinishLength
	}
	d.Text = ""
	return h.encode("ai.done", d)
}

// aiCatchUp brings a member that was not there for the start of the run in flight (a resume, a join
// mid-stream) up to date: one ai.chunk with seq 0 that carries the header of the question, as every member got it,
// and the text streamed so far as its delta (empty when it was too long to keep: ai.done converges anyway).
// The chunks that follow carry their own seq; a gap is harmless (02 section 5.17). Nothing happens when no run is
// in flight. It is the hook of the resume (P2-T14) and of the join: call it on the hub goroutine, after the
// frame that makes p a member again (room.joined) is queued. A member in its grace is not served (it is not
// connected), and the requester of the run gets its chunks through the grace buffer instead (relayTo).
func (h *hub) aiCatchUp(p *peer) {
	st := h.st.ai
	if st == nil || st.run == nil || p == nil || p.connState() == protocol.ConnReconnecting {
		return
	}
	run := st.run
	chunk := aiHeaderChunk(run)
	if !run.overflow {
		chunk.Delta = run.text.String()
	}
	b, err := h.encode("ai.chunk", chunk)
	if err != nil {
		h.log.Error("ai_encode", "type", "ai.chunk", "err", err)
		return
	}
	h.sendTo(p, OutboundFrame{Bytes: b})
}

func aiHeaderChunk(run *aiRun) protocol.AIChunk {
	return protocol.AIChunk{
		RequestID: run.id, Seq: 0, RequestedBy: string(run.by),
		RequesterName: run.byName, ProviderName: run.provider, Model: run.model, Prompt: run.prompt,
	}
}

func aiErrorPayload(run *aiRun, e *protocol.ErrorBody) protocol.AIError {
	return protocol.AIError{RequestID: run.id, Code: e.Code, Message: e.Message, RequestedBy: string(run.by)}
}

// ---- the bridge from the runner to the hub ----

// aiEmitter is the emit function of one run: it turns the events of the runner into commands and Submits them
// (R10). It runs on the goroutine of the runner, one call at a time, and never blocks the hub:
//
//   - a chunk is Submitted with the budget of the router (250 ms). When the hub does not take it in time the text
//     is kept and merged into the next chunk, so nothing is lost and the command rate stays bounded;
//   - a terminal event (done, error) is retried until the hub takes it or ends: it is never dropped. A hub
//     that ended (the room closed, or it was rebuilt: the successor knows nothing of the run) ends the retry.
//
// It holds only what it needs to Submit: no pointer to the state of the room.
type aiEmitter struct {
	h      *hub
	id     string
	submit time.Duration

	mu      sync.Mutex
	pending string
	ended   bool
	// attempts counts the Submit calls of terminal events (tests wait on it to know a retry happened).
	attempts atomic.Int64
}

func newAIEmitter(h *hub, id string, submit time.Duration) *aiEmitter {
	return &aiEmitter{h: h, id: id, submit: submit}
}

// emit implements the emit parameter of AIRunner.Start. Events after the terminal one are ignored.
func (e *aiEmitter) emit(ev AIEvent) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.ended {
		return
	}
	switch {
	case ev.Err != nil:
		e.ended, e.pending = true, ""
		err := *ev.Err
		e.terminal(AIErrorCmd{RequestID: e.id, Err: err})
	case ev.Done:
		e.ended, e.pending = true, ""
		e.terminal(AIDoneCmd{RequestID: e.id, Text: ev.Text, FinishReason: ev.FinishReason, Usage: ev.Usage})
	default:
		e.chunk(ev.Delta)
	}
}

// chunk submits the pending text plus delta, or keeps it for the next call.
func (e *aiEmitter) chunk(delta string) {
	if delta == "" && e.pending == "" {
		return
	}
	if len(e.pending)+len(delta) <= aiPendingMax {
		e.pending += delta
	} // else the excess is dropped: ai.done carries the whole answer
	ctx, cancel := context.WithTimeout(context.Background(), e.submit)
	err := e.h.Submit(ctx, AIChunkCmd{RequestID: e.id, Delta: e.pending})
	cancel()
	switch {
	case err == nil:
		e.pending = ""
	case errors.Is(err, ErrHubClosed):
		e.ended, e.pending = true, ""
	} // ErrHubBusy: kept, merged into the next chunk
}

// terminal submits a command that must arrive: it retries while the hub is busy and stops when the hub has ended.
func (e *aiEmitter) terminal(c Command) {
	for {
		ctx, cancel := context.WithTimeout(context.Background(), e.submit)
		e.attempts.Add(1)
		err := e.h.Submit(ctx, c)
		cancel()
		if err == nil || errors.Is(err, ErrHubClosed) {
			return
		}
	}
}
