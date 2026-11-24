package signaling

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// The off-hub AI requests of the router (P3-T12, 02 section 5.17, 03 section 3.1): translate.request and
// transcribe.request need no room state beyond membership (the router already refused a session that is not a
// member), so they never reach a hub. RegisterAIHandlers installs their local handlers on a MessageRouter.
//
// A handler runs on the reader goroutine of the connection and so does no work itself: it takes a slot of the
// session and starts a worker goroutine that calls the AIBackend and finishes the request through the Reply. The
// worker is bound to the lifetime of AIHandlers (not to the connection: a request in flight when the connection
// drops is still answered, on the connection the session resumes on), and the request has its budget from the
// registry (30 s translate, 35 s transcribe, Spec.AckTimeout, on the injected clock): when it runs out the
// client gets ai.upstream_timeout at once, whatever the backend does, and the context of the call is cancelled.
// Exactly one terminal answer is given (the Reply takes the first one).
//
// Limits of one session: translate.request runs at most aiMaxTranslate at a time and transcribe.request
// aiMaxTranscribe (a transcription holds the audio of a segment in memory; the global cap belongs to the
// service); past them the request is refused with server.busy. The per-peer rate is the limiter's (the service).
// The error of the backend is passed to the client as it is when it is a *protocol.CodedError (ai.*, translate.*,
// transcribe.*, rate.limited, server.busy) and as internal otherwise: no text of an error reaches the client.
// The text, the audio and the answers are never logged.

const (
	aiMaxTranslate  = 2 // translate.request in flight per session
	aiMaxTranscribe = 1 // transcribe.request in flight per session
)

var (
	errAIWorkerBusy = protocol.ErrorBody{Code: protocol.CodeServerBusy, Message: "a request of this kind is already running"}
	errAITimedOut   = protocol.ErrorBody{Code: protocol.CodeAIUpstreamTimeout, Message: "The request took too long."}
)

// AIHandlerOptions configure RegisterAIHandlers.
type AIHandlerOptions struct {
	// Context bounds the lifetime of the workers; nil is context.Background. Close ends them too.
	Context context.Context
	// Logger; nil is the logger of the router.
	Logger *slog.Logger
}

// AIHandlers owns the workers of translate.request and transcribe.request.
type AIHandlers struct {
	rt      *MessageRouter
	backend AIBackend
	log     *slog.Logger
	ctx     context.Context
	cancel  context.CancelFunc

	mu       sync.Mutex
	closed   bool
	inflight map[*Session]*[2]int // per session: translate, transcribe
	wg       sync.WaitGroup
}

// ErrAIHandlerOptions marks invalid arguments of RegisterAIHandlers.
var ErrAIHandlerOptions = errors.New("signaling: invalid AI handler options")

// RegisterAIHandlers installs the handlers of translate.request and transcribe.request on r, replacing the ones
// that answer translate.disabled / transcribe.disabled. cmd/server calls it when it builds the router (P2-T26) with
// the AIBackend of internal/ai. Close stops the workers.
func RegisterAIHandlers(r *MessageRouter, backend AIBackend, opts AIHandlerOptions) (*AIHandlers, error) {
	if r == nil || backend == nil {
		return nil, fmt.Errorf("%w: a router and a backend are required", ErrAIHandlerOptions)
	}
	parent := opts.Context
	if parent == nil {
		parent = context.Background()
	}
	h := &AIHandlers{rt: r, backend: backend, log: opts.Logger, inflight: make(map[*Session]*[2]int)}
	if h.log == nil {
		h.log = r.log
	}
	h.ctx, h.cancel = context.WithCancel(parent)
	r.Handle("translate.request", h.translate)
	r.Handle("transcribe.request", h.transcribe)
	return h, nil
}

// Close refuses new requests, cancels the workers in flight (each answers server.shutting_down) and waits for them.
// Idempotent. Close it before the router is dropped, after the connections were closed.
func (h *AIHandlers) Close() {
	h.mu.Lock()
	h.closed = true
	h.mu.Unlock()
	h.cancel()
	h.wg.Wait()
}

func (h *AIHandlers) translate(_ context.Context, in Inbound, reply *Reply) {
	req, ok := in.Payload.(*protocol.TranslateRequest)
	if !ok {
		reply.Fail(internalBody)
		return
	}
	r := *req
	h.start(0, in, reply, func(ctx context.Context) (any, error) { //nolint:contextcheck // the worker is bound to AIHandlers, not to the reader that called us
		return h.backend.Translate(ctx, in.Env.RoomID, in.Session.PeerID(), r)
	})
}

func (h *AIHandlers) transcribe(_ context.Context, in Inbound, reply *Reply) {
	req, ok := in.Payload.(*protocol.TranscribeRequest)
	if !ok {
		reply.Fail(internalBody)
		return
	}
	r := *req
	h.start(1, in, reply, func(ctx context.Context) (any, error) { //nolint:contextcheck // the worker is bound to AIHandlers, not to the reader that called us
		return h.backend.Transcribe(ctx, in.Env.RoomID, in.Session.PeerID(), r)
	})
}

// start takes a slot of the session and runs call on a worker. kind is 0 (translate) or 1 (transcribe).
func (h *AIHandlers) start(kind int, in Inbound, reply *Reply, call func(context.Context) (any, error)) {
	limit := [2]int{aiMaxTranslate, aiMaxTranscribe}[kind]
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		reply.Err(room.ErrServerDraining)
		return
	}
	n := h.inflight[in.Session]
	if n == nil {
		n = new([2]int)
		h.inflight[in.Session] = n
	}
	if n[kind] >= limit {
		if *n == [2]int{} {
			delete(h.inflight, in.Session)
		}
		h.mu.Unlock()
		reply.Fail(errAIWorkerBusy)
		return
	}
	n[kind]++
	h.wg.Add(1)
	h.mu.Unlock()

	ctx, cancel := context.WithCancel(h.ctx)
	var timedOut atomic.Bool
	timer := h.rt.clock.AfterFunc(in.Spec.AckTimeout(), func() {
		timedOut.Store(true)
		reply.Fail(errAITimedOut) // the client is told at its own deadline, whatever the backend is doing
		cancel()
	})
	typ := in.Env.Type
	go func() {
		defer h.wg.Done()
		defer h.release(in.Session, kind)
		defer cancel()
		defer timer.Stop()
		res, err := h.call(ctx, typ, call)
		if timedOut.Load() {
			return // answered at the deadline
		}
		if err != nil {
			reply.Err(h.failure(ctx, typ, err))
			return
		}
		reply.OK(res)
	}()
}

// call runs the backend; a panic of it is an internal error of the request, not of the process.
func (h *AIHandlers) call(ctx context.Context, typ protocol.MessageType, call func(context.Context) (any, error)) (res any, err error) {
	defer func() {
		if p := recover(); p != nil {
			h.log.Error("signaling: AI backend panicked", logging.MsgType(string(typ)), slog.String("panic_type", fmt.Sprintf("%T", p)))
			res, err = nil, errors.New("backend panicked")
		}
	}()
	return call(ctx)
}

func (h *AIHandlers) release(s *Session, kind int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if n := h.inflight[s]; n != nil {
		n[kind]--
		if *n == [2]int{} {
			delete(h.inflight, s)
		}
	}
}

// failure is the error the client gets: a coded error as it is, server.shutting_down when the workers were
// cancelled by Close, and whatever Reply.Err makes of anything else (internal, with the type of the error logged).
func (h *AIHandlers) failure(ctx context.Context, typ protocol.MessageType, err error) error {
	if codedOf(err) != nil {
		h.log.Debug("signaling: AI request failed", logging.MsgType(string(typ)), logging.ErrCode(codedOf(err).Code))
		return err
	}
	if h.ctx.Err() != nil && ctx.Err() != nil {
		return room.ErrServerDraining
	}
	return err
}
