package signaling

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// The router (P2-T09): stages 5 to 10 of the validation pipeline of 02 section 2.8.
//
// Stages 1 to 4 (size by type, JSON shape, envelope, known type) run in the reader loop of the
// handler, which also charges the message and byte buckets before it decodes anything and keeps
// the count of consecutive malformed frames. What it hands to Route is a decoded envelope of a
// known client-to-server type whose senderId is the session's peerId. Route then runs, in
// order, for the connection's frames one at a time (the reader is a single goroutine):
//
//	3  the target rule of the type (targetPeerId required / absent) and the room id grammar of
//	   room.join / room.password.check
//	5  session state: the session is live, the room membership matches the coarse auth level of
//	   the type, roomId equals the room of the session
//	6  dedupe: a duplicate request id gets the cached response again, a duplicate event is dropped
//	8  rate limit by type bucket (before the payload is decoded: a flood of invalid payloads
//	   costs a token each, not a decode); droppable types are dropped silently
//	7  payload: strict decode into the typed struct, Validate, normalisation
//	10 dispatch: a local handler, or the Dispatcher port with a 250 ms submit budget
//
// The authoritative authorization (roles, ownership, room state) is the hub's. Stage 9, the
// abuse accounting, runs wherever a violation (stages 1/2/3/7/8) is found.

// SubmitTimeout is the budget for putting a command into a hub inbox (02 section 3.3, R9);
// past it the request is answered with server.busy.
const SubmitTimeout = 250 * time.Millisecond

const (
	// largeDecodeBytes is the payload size from which a decode takes a slot of the semaphore:
	// decoding allocates 10 to 32 times the frame.
	largeDecodeBytes = protocol.DefaultMessageMaxBytes
	// maxLargeDecodes is the number of such decodes that run at once on the whole server.
	maxLargeDecodes = 4
)

// MessageRouterOptions are the dependencies of the MessageRouter.
type MessageRouterOptions struct {
	// Dispatcher (required) is the stage 10 port.
	Dispatcher Dispatcher
	// Clock drives the submit budget, the response timestamps and the limits; nil = room.RealClock.
	Clock room.Clock
	// Logger; nil discards.
	Logger *slog.Logger
	// Validate returns the limits of the live configuration for payload validation
	// (file size, excerpt lines, translation length); nil = the defaults of the specification.
	Validate func() protocol.ValidateOptions
	// SubmitTimeout overrides the 250 ms submit budget (tests); 0 = SubmitTimeout.
	SubmitTimeout time.Duration
	// ICE, when set, answers session.ice_refresh with fresh ICE servers and ephemeral TURN
	// credentials (02 section 4.9). The WelcomeSource of the handler is one; nil leaves the
	// type to the Dispatcher.
	ICE ICEIssuer
}

// ICEIssuer issues the ICE configuration of a peer, with fresh TURN credentials. It is pure
// CPU (an HMAC) and is called on the reader goroutine.
type ICEIssuer interface {
	ICE(peerID string, now time.Time) protocol.ICEConfig
}

// MessageRouter implements Router (the handler's interface) with the pipeline above.
type MessageRouter struct {
	disp     Dispatcher
	clock    room.Clock
	log      *slog.Logger
	validate func() protocol.ValidateOptions
	submit   time.Duration
	specs    map[protocol.MessageType]protocol.Spec
	decodes  chan struct{}

	mu     sync.RWMutex
	locals map[protocol.MessageType]LocalHandler
}

// ErrMessageRouterOptions marks an invalid MessageRouterOptions.
var ErrMessageRouterOptions = errors.New("signaling: invalid router options")

// NewMessageRouter builds the router. The local handlers of session.ping, session.ice_refresh
// (when an ICE issuer is given) and of the off-hub AI requests are installed; the latter answer translate.disabled / transcribe.disabled until the
// AI task replaces them with Handle.
func NewMessageRouter(opts MessageRouterOptions) (*MessageRouter, error) {
	if opts.Dispatcher == nil {
		return nil, fmt.Errorf("%w: Dispatcher is required", ErrMessageRouterOptions)
	}
	r := &MessageRouter{
		disp: opts.Dispatcher, clock: opts.Clock, log: opts.Logger, validate: opts.Validate, submit: opts.SubmitTimeout,
		specs:   make(map[protocol.MessageType]protocol.Spec),
		decodes: make(chan struct{}, maxLargeDecodes),
		locals:  make(map[protocol.MessageType]LocalHandler),
	}
	if r.clock == nil {
		r.clock = room.RealClock{}
	}
	if r.log == nil {
		r.log = slog.New(slog.DiscardHandler)
	}
	if r.submit <= 0 {
		r.submit = SubmitTimeout
	}
	for _, s := range protocol.Specs(protocol.C2S) {
		r.specs[s.Type] = s
	}
	r.locals["session.ping"] = r.handlePing
	if opts.ICE != nil {
		r.locals["session.ice_refresh"] = func(_ context.Context, in Inbound, reply *Reply) {
			reply.OK(opts.ICE.ICE(in.Session.PeerID(), r.clock.Now()))
		}
	}
	r.locals["translate.request"] = r.disabled(protocol.CodeTranslateDisabled, "translation is not available")
	r.locals["transcribe.request"] = r.disabled(protocol.CodeTranscribeDisabled, "transcription is not available")
	return r, nil
}

// Handle registers (or replaces) the local handler of a client-to-server type: the router
// then answers it itself and never calls the Dispatcher for it. It panics on a type that is not
// in the client-to-server registry. Safe to call while the router serves.
func (r *MessageRouter) Handle(typ protocol.MessageType, h LocalHandler) {
	if _, ok := r.specs[typ]; !ok {
		panic("signaling: Handle for an unregistered type " + string(typ))
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if h == nil {
		delete(r.locals, typ)
		return
	}
	r.locals[typ] = h
}

func (r *MessageRouter) local(typ protocol.MessageType) LocalHandler {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.locals[typ]
}

func (r *MessageRouter) handlePing(_ context.Context, _ Inbound, reply *Reply) {
	reply.Typed("session.pong", "", protocol.SessionPong{ServerTime: r.clock.Now().UnixMilli()})
}

func (r *MessageRouter) disabled(code protocol.ErrorCode, msg string) LocalHandler {
	return func(_ context.Context, _ Inbound, reply *Reply) {
		reply.Fail(protocol.ErrorBody{Code: code, Message: msg})
	}
}

// Route implements the Router interface of the handler: stages 3 to 10 for one frame.
func (r *MessageRouter) Route(ctx context.Context, s *Session, c room.PeerConn, env protocol.Envelope) {
	log := logging.FromContext(ctx, r.log)
	pipe := pipeFrom(ctx, r.clock)
	spec, ok := r.specs[env.Type]
	if !ok { // the handler checks the registry before it routes: this is defence in depth
		pipe.failFrame(c, env, false, protocol.NewError(protocol.CodeProtocolUnknownType, "", "unknown message type").Body())
		return
	}
	request := spec.Class == protocol.ClassRequest
	// The server's word, whatever the client wrote (02 section 2.2).
	env.SenderID = s.PeerID()
	env.Timestamp = r.clock.Now().UnixMilli()

	refuse := func(body protocol.ErrorBody, violation bool) {
		log.Debug("signaling: message refused", logging.MsgType(string(env.Type)), logging.ErrCode(body.Code))
		pipe.failFrame(c, env, request, body)
		if violation && pipe.violation() {
			pipe.abuse(c)
		}
	}

	// Stage 3 (the part that needs the type): the target rule.
	if body := targetViolation(spec, env); body != nil {
		refuse(*body, true)
		return
	}
	// The room a join or a password check is about is the envelope's roomId: its grammar is the
	// router's to check (RoomJoin.Validate leaves it out), the existence of the room the hub's.
	if body := joinTargetViolation(env); body != nil {
		if env.Type == "room.join" {
			// 02 section 5.3.1 step 1 and 01 section 3.6 step 0: a join of an invalid room is a
			// typed room.denied, not an error (the client has a dedicated branch for it). This
			// departs from 02 section 2.3, which names room.invalid_id for the WebSocket join too.
			log.Debug("signaling: join refused", logging.ErrCode(protocol.CodeRoomInvalidID))
			(&Reply{rt: r, sess: s, pipe: pipe, id: env.ID, typ: env.Type, request: true, typed: spec.Responses}).
				Typed("room.denied", "", protocol.RoomDenied{Reason: protocol.DenyInvalidRoom})
			if pipe.violation() {
				pipe.abuse(c)
			}
			return
		}
		refuse(*body, true)
		return
	}
	// Stage 5: session state.
	if body := stateViolation(spec, s, env); body != nil {
		refuse(*body, false)
		return
	}
	// Stage 6: dedupe. Claim is atomic: the old and the new connection of a session that
	// retry the same id at the same time cannot both get through. The claim is given up (Forget)
	// by every refusal below, so that a message that was refused is evaluated, and charged, again
	// when it is retried.
	resp, claim := s.Dedupe().Claim(env.ID)
	switch claim {
	case ClaimSeen:
		if resp != nil && request {
			if b, ok := restamp(r.clock, resp); ok {
				c.Send(room.OutboundFrame{Bytes: b})
			}
		}
		return // an event, or a request still in flight: the original answer is on its way
	case ClaimFull:
		// Too many requests of this session are running: not claimed, not a violation.
		refuse(protocol.ErrorBody{Code: protocol.CodeServerBusy, Message: "too many requests in flight"}, false)
		return
	}
	// A refusal after the claim is answered on the connection the session has NOW: a retry of
	// this id on a newer connection (after a resume) was dropped as a duplicate of this claim, so
	// the answer must reach that one, not the connection of this reader, which is going away.
	// The abuse accounting stays with this reader's connection.
	refuseClaimed := func(body protocol.ErrorBody, violation bool) {
		s.Dedupe().Forget(env.ID)
		log.Debug("signaling: message refused", logging.MsgType(string(env.Type)), logging.ErrCode(body.Code))
		if cur := s.Conn(); cur != nil {
			pipe.failFrame(cur, env, request, body)
		}
		if violation && pipe.violation() {
			pipe.abuse(c)
		}
	}
	// Stage 8: rate limit, before the payload is decoded.
	if ok, retry := pipe.allow(spec, env.TargetPeerID); !ok {
		if spec.Droppable {
			s.Dedupe().Forget(env.ID)
			return // over its limit a droppable message just vanishes: no answer, no violation
		}
		refuseClaimed(protocol.ErrorBody{Code: protocol.CodeRateLimited, Message: "rate limit exceeded", RetryAfterMs: retryAfterMs(retry)}, true)
		return
	}
	// Stage 7: payload.
	payload, violation, err := r.decode(ctx, spec, env)
	if err != nil {
		refuseClaimed(protocol.BodyOf(err), violation)
		return
	}
	env.Payload = nil // relays re-encode from the struct, never from the client's bytes

	if !request {
		s.Dedupe().Remember(env.ID, nil) // an event has nothing to wait for: settled at once
	} // a request stays pending until its response is remembered (Reply.deliver)
	defer func() {
		// A panic below ends the connection with 1011 (the handler recovers it) and the request
		// is never answered: forget the id so that its retry after the resume runs instead of
		// being taken for a request still in flight.
		if p := recover(); p != nil {
			s.Dedupe().Forget(env.ID)
			panic(p)
		}
	}()
	reply := &Reply{rt: r, sess: s, pipe: pipe, id: env.ID, typ: env.Type, request: request, typed: spec.Responses}
	reply.tracked.Store(true)
	in := Inbound{Spec: spec, Env: env, Payload: payload, Session: s, Conn: c}

	// Stage 10: a local handler, or the hub through the Dispatcher port.
	if h := r.local(env.Type); h != nil {
		h(ctx, in, reply)
		return
	}
	sctx, stop := r.submitContext(ctx)
	err = r.disp.Dispatch(sctx, in, reply)
	stop()
	if err != nil {
		// Nothing was accepted, so nothing was executed: forget the id (a retry must run, not
		// be answered with a cached "busy") and answer without caching.
		reply.tracked.Store(false)
		s.Dedupe().Forget(env.ID)
		reply.Err(err)
	}
}

// decode is stage 7. violation tells whether a failure counts towards the abuse threshold
// (a payload that does not validate does; a decode that was abandoned because the connection
// is going away does not).
func (r *MessageRouter) decode(ctx context.Context, spec protocol.Spec, env protocol.Envelope) (p protocol.Payload, violation bool, err error) {
	if len(env.Payload) > largeDecodeBytes {
		select {
		case r.decodes <- struct{}{}:
			defer func() { <-r.decodes }()
		case <-ctx.Done():
			return nil, false, protocol.NewError(protocol.CodeServerBusy, "", "server is busy")
		}
	}
	var opts protocol.ValidateOptions
	if r.validate != nil {
		opts = r.validate()
	}
	p, err = spec.DecodePayload(env.Payload, opts)
	if err != nil {
		return nil, true, err
	}
	return p, false, nil
}

// submitContext is the 250 ms budget of the submit, measured on the injected clock (a
// context.WithTimeout would read the wall clock and make the budget untestable).
func (r *MessageRouter) submitContext(parent context.Context) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	t := r.clock.AfterFunc(r.submit, cancel)
	return ctx, func() { t.Stop(); cancel() }
}

// targetViolation checks the targetPeerId rule of the type (02 section 2.1).
func targetViolation(spec protocol.Spec, env protocol.Envelope) *protocol.ErrorBody {
	var e *protocol.CodedError
	switch {
	case spec.Target == protocol.TargetRequired && env.TargetPeerID == "":
		e = protocol.NewError(protocol.CodeProtocolInvalidEnvelope, "/targetPeerId", "targetPeerId is required for this type")
	case spec.Target == protocol.TargetNone && env.TargetPeerID != "":
		e = protocol.NewError(protocol.CodeProtocolInvalidEnvelope, "/targetPeerId", "targetPeerId must be absent for this type")
	default:
		return nil
	}
	b := e.Body()
	return &b
}

// joinTargetViolation checks the grammar of the roomId of room.join and room.password.check, which
// name the room to enter (a main room, or a breakout room for a join with a ticket): room.invalid_id
// when it is not a valid id or is a reserved one (02 section 2.3).
func joinTargetViolation(env protocol.Envelope) *protocol.ErrorBody {
	if env.Type != "room.join" && env.Type != "room.password.check" {
		return nil
	}
	if protocol.IsRoomID(env.RoomID) {
		return nil
	}
	b := protocol.NewError(protocol.CodeRoomInvalidID, "/roomId", "invalid room id").Body()
	return &b
}

// stateViolation is stage 5, the cheap pre-filter of what the hub decides authoritatively:
// the session is live, a type that needs a room is sent by a member (or, for the types that
// admit it, by a waiting session) of the room named by roomId.
func stateViolation(spec protocol.Spec, s *Session, env protocol.Envelope) *protocol.ErrorBody {
	var e *protocol.CodedError
	switch spec.Auth {
	case protocol.AuthPre:
		// session.hello and session.resume are consumed by the handshake: one that reaches the router is a second one.
		e = protocol.NewError(protocol.CodeProtocolDuplicateHandshake, "", "handshake already completed")
	case protocol.AuthSession, protocol.AuthNone:
		if s.Ended() {
			e = protocol.NewError(protocol.CodeProtocolNotReady, "", "session is over")
		}
	default:
		m := s.Membership()
		switch {
		case s.Ended():
			e = protocol.NewError(protocol.CodeProtocolNotReady, "", "session is over")
		case m == nil || (m.Waiting() && spec.Auth != protocol.AuthLobbyOrMember):
			e = protocol.NewError(protocol.CodeRoomNotJoined, "", "not a member of a room")
		case env.RoomID != m.RoomID():
			e = protocol.NewError(protocol.CodeRoomMismatch, "/roomId", "roomId is not the room of this session")
		}
	}
	if e == nil {
		return nil
	}
	b := e.Body()
	return &b
}

// ---- error mapping ----

func codedOf(err error) *protocol.CodedError {
	var ce *protocol.CodedError
	if errors.As(err, &ce) {
		return ce
	}
	return nil
}

// roomErrorCode maps the sentinels of package room (and an expired submit) to registry codes.
func roomErrorCode(err error) (protocol.ErrorCode, bool) {
	switch {
	case errors.Is(err, room.ErrHubBusy), errors.Is(err, room.ErrRoomGone),
		errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
		return protocol.CodeServerBusy, true
	case errors.Is(err, room.ErrServerDraining), errors.Is(err, room.ErrHubClosed):
		return protocol.CodeServerShuttingDown, true
	}
	return "", false
}

func roomErrorMessage(code protocol.ErrorCode) string {
	if code == protocol.CodeServerShuttingDown {
		return "server is shutting down"
	}
	return "server is busy"
}
