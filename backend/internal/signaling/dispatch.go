package signaling

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// HubDispatcher is the Dispatcher over a room.RoomManager (stage 10 of 02 section 2.8). It turns
// room.join and room.leave into JoinCmd and LeaveCmd, owns the membership pointer of the
// session (Session.SetMembership) and completes the requests. The messages that a member sends to its
// room (webrtc.*, peer.*, chat.* and, as their tasks land, the polls, the roles, the access controls, the
// whiteboard, the AI broadcast) take the generic path of dispatch_member.go: one `case` of Dispatch
// that calls a function of the feature's own file. A type that no task has wired yet is refused with
// ErrUnhandledType.
//
// Close and the single answer. Once a command has been accepted by a hub, the hub's own answer is
// the only terminal one: the hub queues the typed response of a join itself, so a dispatcher that is
// closed meanwhile stays silent rather than adding an error of its own. Close refuses new work
// (checked under the lock before the first Submit) and waits for the goroutines that took a slot
// before it.
//
// Lifetime. The submit context the router passes (250 ms on the injected clock) is used only to
// put the first command into a hub inbox. What comes after (waiting for the answer, the second
// half of a move) runs on a goroutine of the dispatcher, bound to the context given to
// NewHubDispatcher: a request in flight when the connection drops is still answered, on the
// connection that resumes the session. Close stops them all.
//
// Serialisation. The membership operations of one session (join, leave, and the leave of
// a session that ended) run strictly one after the other, in arrival order: a session is never in
// two rooms, and a join cannot overtake the leave that precedes it. The first operation of a
// session starts on the caller's goroutine (its Submit error is the Dispatch error); the ones
// that arrive while it runs wait in a short queue.
type HubDispatcher struct {
	rooms  room.RoomManager
	policy func() *auth.AccessPolicy
	limits func() room.RoomLimits
	clock  room.Clock
	log    *slog.Logger
	submit time.Duration

	ctx    context.Context
	cancel context.CancelFunc

	mu     sync.Mutex
	closed bool
	ops    map[*Session]*sessionOps
	wg     sync.WaitGroup
}

// HubDispatcherOptions are the dependencies of the HubDispatcher.
type HubDispatcherOptions struct {
	// Rooms (required) is the room manager.
	Rooms room.RoomManager
	// Policy (required) returns the compiled access policy of the moment; a reload swaps it. A nil
	// policy resolves to the zero room policy, which denies every join (invalid_room).
	Policy func() *auth.AccessPolicy
	// Limits returns the caps of a room created now (room.max_participants); nil: none.
	Limits func() room.RoomLimits
	// Clock measures the submit budget; nil = room.RealClock.
	Clock room.Clock
	// Logger; nil discards.
	Logger *slog.Logger
	// SubmitTimeout overrides the 250 ms submit budget (tests); 0 = SubmitTimeout.
	SubmitTimeout time.Duration
}

// ErrUnhandledType answers a message type that no task has wired to a hub yet (server.unavailable).
var ErrUnhandledType = &protocol.CodedError{Code: protocol.CodeServerUnavailable, Message: "this message type is not handled yet"}

// ErrHubDispatcherOptions marks invalid HubDispatcherOptions.
var ErrHubDispatcherOptions = errors.New("signaling: invalid hub dispatcher options")

// maxQueuedOps bounds the operations of one session waiting behind the running one.
const maxQueuedOps = 8

// The leave of an ended session is retried while the hub is busy, with this backoff (on the injected
// clock, doubling from leaveBackoffMin to leaveBackoffMax), until the dispatcher is closed: a member
// that nobody removes would be a ghost for as long as the room lives.
const (
	leaveBackoffMin = 100 * time.Millisecond
	leaveBackoffMax = 2 * time.Second
)

type sessionOps struct {
	q []func()
}

// NewHubDispatcher builds the dispatcher. Its goroutines end when ctx is cancelled or Close is called.
func NewHubDispatcher(ctx context.Context, opts HubDispatcherOptions) (*HubDispatcher, error) {
	if opts.Rooms == nil {
		return nil, fmt.Errorf("%w: Rooms is required", ErrHubDispatcherOptions)
	}
	if opts.Policy == nil {
		return nil, fmt.Errorf("%w: Policy is required", ErrHubDispatcherOptions)
	}
	d := &HubDispatcher{
		rooms: opts.Rooms, policy: opts.Policy, limits: opts.Limits, clock: opts.Clock, log: opts.Logger,
		submit: opts.SubmitTimeout, ops: make(map[*Session]*sessionOps),
	}
	if d.clock == nil {
		d.clock = room.RealClock{}
	}
	if d.log == nil {
		d.log = slog.New(slog.DiscardHandler)
	}
	if d.submit <= 0 {
		d.submit = SubmitTimeout
	}
	d.ctx, d.cancel = context.WithCancel(ctx)
	return d, nil
}

// Close refuses new work, cancels the goroutines of the dispatcher and waits for them. A request the
// dispatcher still has to submit is answered server.shutting_down; a join that a hub is processing
// (the command was accepted) gets no answer from the dispatcher at all: the hub's own, if it gives
// one, is the only terminal answer. Idempotent.
//
// Order of shutdown (P2-T26): close the connections and shut the room manager down BEFORE closing
// the dispatcher, so that hubs have answered or are gone when the dispatcher stops waiting for
// them; closing it first would leave in-flight joins unanswered on connections that are still open.
func (d *HubDispatcher) Close() {
	d.mu.Lock()
	d.closed = true
	d.mu.Unlock()
	d.cancel()
	d.wg.Wait()
}

// Dispatch implements Dispatcher.
func (d *HubDispatcher) Dispatch(submit context.Context, in Inbound, reply *Reply) error {
	if d.ctx.Err() != nil {
		return room.ErrServerDraining
	}
	switch in.Env.Type {
	case "room.join":
		return d.dispatchJoin(submit, in, reply)
	case "room.leave":
		return d.dispatchLeave(submit, in, reply)
	case "webrtc.offer", "webrtc.answer", "webrtc.ice", "webrtc.restart", "chat.relay", "chat.room_emoji", "peer.status", "peer.rename":
		return d.dispatchRelay(submit, in, reply) // dispatch_relay.go: member commands, see dispatchMember
	case "moderation.role.set":
		return d.dispatchRoles(submit, in, reply) // dispatch_roles.go (P2-T12)
	case "moderation.mute", "moderation.hide", "moderation.stop_screen", "moderation.noise_suppression", "moderation.kick", "moderation.ban", "moderation.eject_all", "moderation.recording_notice":
		return d.dispatchModeration(submit, in, reply) // dispatch_moderation.go (P2-T15)
	case "wb.snapshot.get", "wb.object.upsert", "wb.object.remove", "wb.pointer", "wb.action":
		return d.dispatchWb(submit, in, reply) // dispatch_wb.go: the whiteboard
	case "poll.create", "poll.vote", "poll.close", "poll.delete", "poll.list":
		return d.dispatchPolls(submit, in, reply) // dispatch_polls.go
	case "room.lock", "room.unlock", "room.joinlock.set", "room.password.check":
		return d.dispatchAccess(submit, in, reply) // dispatch_access.go (P2-T11)
	case "ai.request", "ai.cancel":
		return d.dispatchAI(submit, in, reply) // dispatch_ai.go: the broadcast AI of the room
	case "lobby.set", "lobby.accept", "lobby.reject", "lobby.accept_all", "lobby.reject_all":
		return d.dispatchLobby(submit, in, reply) // dispatch_lobby.go (P2-T16)
	case "annotate.permissions", "annotate.stroke", "annotate.laser", "annotate.shape.create", "annotate.shape.restore", "annotate.shape.move",
		"annotate.shape.delete", "annotate.shape.clear", "annotate.text.draft", "annotate.text.create", "annotate.text.restore", "annotate.text.update",
		"annotate.text.move", "annotate.text.delete", "annotate.text.clear":
		return d.dispatchAnnotate(submit, in, reply) // dispatch_annotate.go (P2-T21)
	case "caption.request_start", "caption.stop", "caption.consent", "caption.relay":
		return d.dispatchCaptions(submit, in, reply) // dispatch_captions.go (P2-T22)
	case "file.meta", "file.abort", "file.receive_abort":
		return d.dispatchFiles(submit, in, reply) // dispatch_files.go (P2-T22)
	case "player.open", "player.close":
		return d.dispatchPlayer(submit, in, reply) // dispatch_player.go (P2-T22)
	case "geo.request", "geo.grant", "geo.deny":
		return d.dispatchGeo(submit, in, reply) // dispatch_geo.go (P2-T22)
	case "session.token.refresh":
		return d.dispatchSession(submit, in, reply) // dispatch_session.go (P2-T14)
	case "breakout.state", "breakout.open", "breakout.close", "breakout.move", "breakout.join", "breakout.return", "breakout.broadcast", "breakout.help":
		return d.dispatchBreakout(submit, in, reply) // dispatch_breakout.go (P2-T19)
	}
	return ErrUnhandledType
}

// Leave removes the session from the room it is in, as a fire-and-forget operation ordered after
// whatever membership operation is running (SessionEnded, P2-T14/P2-T26). It retries a busy hub
// with backoff on the injected clock until the hub takes the command or the dispatcher is closed
// (leaveBackoffMin to leaveBackoffMax); it gives up, and logs without any identity, only on an
// error that retrying cannot cure.
func (d *HubDispatcher) Leave(s *Session, reason protocol.LeaveReason) {
	op := func(sub context.Context) (func(), error) { return d.leaveOp(sub, s, reason, nil) }
	run := func() { d.detached(op) }
	started, _, closed := d.acquire(s, run, false)
	if closed {
		return // shutting down: every room is closed with its members
	}
	if started {
		go func() { // the slot reserved by acquire belongs to this goroutine
			defer d.wg.Done()
			run()
			d.drain(s)
		}()
	}
}

// ---- serialisation ----

// acquire takes the membership slot of s (started) or queues fn behind the running operation
// (queued). A full queue (bounded only) reports neither. A closed dispatcher reports closed and
// takes nothing, so no command is submitted after Close. Taking the slot also reserves one place
// in the wait group, which the goroutine that ends the operation releases (handOver, or the
// continuation goroutine): a Close that comes later waits for it, and none can come in between.
func (d *HubDispatcher) acquire(s *Session, fn func(), bounded bool) (started, queued, closed bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return false, false, true
	}
	so := d.ops[s]
	if so == nil {
		d.ops[s] = &sessionOps{}
		d.wg.Add(1)
		return true, false, false
	}
	if bounded && len(so.q) >= maxQueuedOps {
		return false, false, false
	}
	so.q = append(so.q, fn)
	return false, true, false
}

// next pops the next queued operation; when there is none the session's entry goes away (the slot is free).
func (d *HubDispatcher) next(s *Session) func() {
	d.mu.Lock()
	defer d.mu.Unlock()
	so := d.ops[s]
	if so == nil || len(so.q) == 0 {
		delete(d.ops, s)
		return nil
	}
	f := so.q[0]
	so.q[0] = nil
	so.q = so.q[1:]
	return f
}

// drain runs the queued operations of s in order, then frees the slot.
func (d *HubDispatcher) drain(s *Session) {
	for f := d.next(s); f != nil; f = d.next(s) {
		f()
	}
}

// membershipOp is one membership operation: start does what must happen under the submit context
// (the first Submit) and returns the continuation, which waits for the hub and completes the
// request; a nil continuation means the operation is complete already.
type membershipOp func(submit context.Context) (cont func(), err error)

// runOp runs op for session s: at once on the caller's goroutine when the session has no
// operation running (its error is returned: nothing was accepted), else queued.
func (d *HubDispatcher) runOp(s *Session, sctx context.Context, reply *Reply, op membershipOp) error {
	queuedRun := func() { //nolint:contextcheck // runs later, off the caller's goroutine: its context is the life of the dispatcher, not the submit context
		sub, stop := d.submitContext(d.ctx)
		cont, err := op(sub)
		stop()
		if err != nil {
			reply.Err(err)
			return
		}
		if cont != nil {
			cont()
		}
	}
	started, queued, closed := d.acquire(s, queuedRun, true)
	if closed {
		return room.ErrServerDraining // before any Submit: nothing was accepted
	}
	if !started {
		if !queued {
			return protocol.NewError(protocol.CodeServerBusy, "", "too many membership requests in flight")
		}
		return nil
	}
	cont, err := op(sctx)
	if err != nil || cont == nil {
		d.handOver(s)
		return err
	}
	go func() { // the slot reserved by acquire belongs to this goroutine: no spawn can fail after the Submit
		defer d.wg.Done()
		cont()
		d.drain(s)
	}()
	return nil
}

// handOver ends the operation that holds the slot of s without a continuation: the slot is freed,
// or, when operations are queued behind it, the reservation passes to a goroutine that runs them.
func (d *HubDispatcher) handOver(s *Session) {
	d.mu.Lock()
	so := d.ops[s]
	if so == nil || len(so.q) == 0 {
		delete(d.ops, s)
		d.mu.Unlock()
		d.wg.Done()
		return
	}
	d.mu.Unlock()
	go func() {
		defer d.wg.Done()
		d.drain(s)
	}()
}

// sleep waits dur on the injected clock; false when the dispatcher was closed first.
func (d *HubDispatcher) sleep(dur time.Duration) bool {
	ch := make(chan struct{})
	t := d.clock.AfterFunc(dur, func() { close(ch) })
	defer t.Stop()
	select {
	case <-ch:
		return true
	case <-d.ctx.Done():
		return false
	}
}

// submitContext is the 250 ms budget of a submit, on the injected clock.
func (d *HubDispatcher) submitContext(parent context.Context) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	t := d.clock.AfterFunc(d.submit, cancel)
	return ctx, func() { t.Stop(); cancel() }
}

// waitErr maps what Await returns when the dispatcher itself was stopped.
func (d *HubDispatcher) waitErr(err error) error {
	if d.ctx.Err() != nil && errors.Is(err, context.Canceled) {
		return room.ErrServerDraining
	}
	return err
}

// ---- room.join ----

// roomMembership is the Membership the session points at.
type roomMembership struct {
	room    string
	waiting bool
}

// RoomID implements Membership.
func (m roomMembership) RoomID() string { return m.room }

// Waiting implements Membership.
func (m roomMembership) Waiting() bool { return m.waiting }

func (d *HubDispatcher) dispatchJoin(sctx context.Context, in Inbound, reply *Reply) error {
	rj, ok := in.Payload.(*protocol.RoomJoin)
	if !ok {
		return protocol.NewError(protocol.CodeInternal, "", "internal error")
	}
	s := in.Session
	return d.runOp(s, sctx, reply, func(sub context.Context) (func(), error) {
		if s.Ended() {
			return nil, protocol.NewError(protocol.CodeProtocolNotReady, "", "session is over")
		}
		target := in.Env.RoomID
		if cur := s.Membership(); cur != nil && cur.RoomID() != target {
			return d.moveOp(sub, in, rj, reply, cur)
		}
		return d.enterOp(sub, in, rj, reply)
	})
}

// moveOp is a join of a session that is in another room: it leaves that room (reason moved)
// first and joins the new one when the leave is done, so the session is never in two rooms. A
// join that then fails leaves it in no room: the client is told by the room.denied or the error and
// goes on from there (the breakout flow re-joins the main room with its ticket).
func (d *HubDispatcher) moveOp(sub context.Context, in Inbound, rj *protocol.RoomJoin, reply *Reply, cur Membership) (func(), error) {
	s := in.Session
	old, ok := d.rooms.Get(room.RoomID(cur.RoomID()))
	if !ok {
		s.SetMembership(nil) // the old room is gone: nothing to leave
		return d.enterOp(sub, in, rj, reply)
	}
	lr := room.NewReply[struct{}]()
	if err := old.Submit(sub, room.LeaveCmd{Session: room.SessionID(s.ID()), Reason: protocol.LeaveMoved, Reply: lr}); err != nil {
		if errors.Is(err, room.ErrHubClosed) {
			s.SetMembership(nil)
			return d.enterOp(sub, in, rj, reply)
		}
		return nil, err
	}
	return func() { //nolint:contextcheck // the continuation waits on the life of the dispatcher, never on the submit context
		rep, err := room.Await(d.ctx, old, lr)
		switch {
		case errors.Is(err, room.ErrRoomGone), errors.Is(err, room.ErrHubClosed):
			// the old room closed: there is nothing left to leave
		case err != nil:
			reply.Err(d.waitErr(err))
			return
		case rep.Err != nil && rep.Err.Code != protocol.CodeRoomNotJoined:
			reply.Fail(*rep.Err)
			return
		}
		s.SetMembership(nil)
		sub2, stop := d.submitContext(d.ctx)
		cont, err := d.enterOp(sub2, in, rj, reply)
		stop()
		if err != nil {
			reply.Err(err)
			return
		}
		if cont != nil {
			cont()
		}
	}, nil
}

// createOptions are the options of a room created for id: its access policy resolved on the
// very key the manager uses, and the caps of the moment.
func (d *HubDispatcher) createOptions(id room.RoomID) room.CreateOptions {
	var pol *auth.AccessPolicy
	if d.policy != nil {
		pol = d.policy()
	}
	opts := room.CreateOptions{Policy: pol.Resolve(string(id))}
	if d.limits != nil {
		opts.Limits = d.limits()
	}
	return opts
}

// enterOp submits the JoinCmd. Only a main room is ever created for a client: a breakout room
// exists because its parent made it, and a client that names one without a room behind it is
// refused like a bad ticket.
func (d *HubDispatcher) enterOp(sub context.Context, in Inbound, rj *protocol.RoomJoin, reply *Reply) (func(), error) {
	s := in.Session
	target := room.RoomID(in.Env.RoomID)
	allowCreate := protocol.IsMainRoomID(in.Env.RoomID)
	opts := d.createOptions(target)
	if allowCreate {
		if _, exists := d.rooms.Get(target); !exists {
			// Do not create a room only to refuse the joiner (a host-protected deployment would
			// otherwise grow an empty hub per probe). The hub redoes this check on its own state.
			if dn, denied := auth.Evaluate(s.Identity().Principal, opts.Policy, true).Denial(); denied {
				reply.Typed("room.denied", in.Env.RoomID, dn)
				return nil, nil
			}
		}
	}
	call, err := d.submitJoin(sub, in, rj, target, allowCreate, opts, reply)
	if err != nil {
		return d.joinSubmitFailure(in, reply, err)
	}
	return func() { d.awaitJoin(in, rj, reply, target, allowCreate, opts, call) }, nil //nolint:contextcheck // see moveOp
}

// joinSubmitFailure turns a failed submit into the answer of the request.
func (d *HubDispatcher) joinSubmitFailure(in Inbound, reply *Reply, err error) (func(), error) {
	switch {
	case errors.Is(err, room.ErrRoomNotFound): // a breakout room nobody opened
		reply.Typed("room.denied", in.Env.RoomID, protocol.RoomDenied{Reason: protocol.DenyUnauthorized, Detail: "breakout_ticket"})
		return nil, nil
	case errors.Is(err, room.ErrTooManyRooms):
		return nil, &protocol.CodedError{Code: protocol.CodeServerBusy, Message: "too many active rooms", RetryAfterMs: 1000}
	}
	return nil, err
}

// joinCall is a JoinCmd that a hub has accepted.
type joinCall struct {
	hub room.RoomHub
	ch  chan room.Reply[room.JoinResult]
	// conn is the connection the hub queues the response on.
	conn room.PeerConn
}

func (d *HubDispatcher) submitJoin(sub context.Context, in Inbound, rj *protocol.RoomJoin, target room.RoomID, allowCreate bool, opts room.CreateOptions, reply *Reply) (joinCall, error) {
	s := in.Session
	conn := s.Conn()
	if conn == nil {
		return joinCall{}, protocol.NewError(protocol.CodeProtocolNotReady, "", "no connection")
	}
	ch := room.NewReply[room.JoinResult]()
	cmd := room.JoinCmd{
		JoinID: in.Env.ID,
		Session: room.SessionRef{
			ID: room.SessionID(s.ID()), PeerID: room.PeerID(s.PeerID()), Conn: conn, ClientUUID: rj.ClientUUID,
		},
		Identity: s.Identity(),
		Join:     *rj,
		// Runs on the hub goroutine just before the response frame is queued: the router must see
		// the membership by the time the client can answer.
		Committed: func(waiting bool) { s.SetMembership(roomMembership{room: string(target), waiting: waiting}) },
		// Runs on the hub goroutine when a waiter leaves the lobby without joining (rejected, timed out, refused at
		// the admission): the session is no longer waiting. A pointer that moved on (the session left or joined elsewhere) stays.
		Released: func() {
			if m := s.Membership(); m != nil && m.Waiting() && m.RoomID() == string(target) {
				s.SetMembership(nil)
			}
		},
		// Runs on the hub goroutine just before the frame is queued: the answer is in the dedupe
		// cache by the time the client can see it, so a retry of the same id never finds a gap.
		Remember: reply.Remember,
		Reply:    ch,
	}
	hub, err := room.SubmitToRoom(sub, d.rooms, target, allowCreate, opts, cmd)
	if err != nil {
		return joinCall{}, err
	}
	return joinCall{hub: hub, ch: ch, conn: conn}, nil
}

// awaitJoin waits for the answer of the hub and completes the request. A room the reaper closed
// while the command was queued is retried on a fresh one (the join is idempotent per session).
func (d *HubDispatcher) awaitJoin(in Inbound, rj *protocol.RoomJoin, reply *Reply, target room.RoomID, allowCreate bool, opts room.CreateOptions, call joinCall) {
	s := in.Session
	for attempt := 0; ; attempt++ {
		rep, err := room.Await(d.ctx, call.hub, call.ch)
		if err != nil && d.ctx.Err() != nil && errors.Is(err, context.Canceled) {
			// Closed while the hub holds the command: its answer, if it gives one, is the only one.
			select {
			case r := <-call.ch:
				rep, err = r, nil
			default:
				d.log.Debug("signaling: dispatcher closed while a join was with the hub")
				return
			}
		}
		if err != nil {
			if attempt < 2 && (errors.Is(err, room.ErrRoomGone) || errors.Is(err, room.ErrHubClosed)) {
				sub, stop := d.submitContext(d.ctx)
				var serr error
				call, serr = d.submitJoin(sub, in, rj, target, allowCreate, opts, reply)
				stop()
				if serr != nil {
					_, cerr := d.joinSubmitFailure(in, reply, serr)
					if cerr != nil {
						reply.Err(d.waitErr(cerr))
					}
					return
				}
				continue
			}
			reply.Err(d.waitErr(err))
			return
		}
		if rep.Err != nil {
			reply.Fail(*rep.Err)
			return
		}
		res := rep.Value
		reply.Delivered(res.Type, res.Frame, call.conn)
		if res.Type != "room.denied" && s.Ended() {
			// The session ended while the join was in flight. Its membership pointer cannot be set
			// any more (SetMembership ignores an ended session), so the leave that follows the end
			// would find none: leave the room that was just joined, by name.
			d.leaveRoom(target, s)
		}
		return
	}
}

// ---- room.leave ----

func (d *HubDispatcher) dispatchLeave(sctx context.Context, in Inbound, reply *Reply) error {
	s := in.Session
	return d.runOp(s, sctx, reply, func(sub context.Context) (func(), error) {
		if m := s.Membership(); m != nil && m.RoomID() != in.Env.RoomID {
			reply.Fail(protocol.NewError(protocol.CodeRoomMismatch, "/roomId", "roomId is not the room of this session").Body())
			return nil, nil
		}
		return d.leaveOp(sub, s, protocol.LeaveLeft, reply)
	})
}

// leaveOp submits the LeaveCmd of the room the session points at. With a reply it completes the
// request (a leave is idempotent: a stale pointer or a closed room is a success); without one it
// retries a busy hub and gives up with a log line.
func (d *HubDispatcher) leaveOp(sub context.Context, s *Session, reason protocol.LeaveReason, reply *Reply) (func(), error) {
	done := func() {
		s.SetMembership(nil)
		if reply != nil {
			reply.OK(nil)
		}
	}
	m := s.Membership()
	if m == nil {
		done()
		return nil, nil
	}
	hub, ok := d.rooms.Get(room.RoomID(m.RoomID()))
	if !ok {
		done()
		return nil, nil
	}
	lr := room.NewReply[struct{}]()
	if err := hub.Submit(sub, room.LeaveCmd{Session: room.SessionID(s.ID()), Reason: reason, Reply: lr}); err != nil {
		if errors.Is(err, room.ErrHubClosed) {
			done()
			return nil, nil
		}
		return nil, err
	}
	return func() {
		rep, err := room.Await(d.ctx, hub, lr)
		switch {
		case errors.Is(err, room.ErrRoomGone), errors.Is(err, room.ErrHubClosed):
		case err != nil:
			if reply != nil {
				reply.Err(d.waitErr(err))
			}
			return
		case rep.Err != nil && rep.Err.Code != protocol.CodeRoomNotJoined:
			if reply != nil {
				reply.Fail(*rep.Err)
			}
			return
		}
		done()
	}, nil
}

// leaveRoom removes the session from the named room and waits for the hub, retrying a busy one
// with backoff until it is removed or the dispatcher is closed. It is the leave of a session that
// ended while its join was in flight.
func (d *HubDispatcher) leaveRoom(target room.RoomID, s *Session) {
	backoff := leaveBackoffMin
	for {
		hub, ok := d.rooms.Get(target)
		if !ok || d.ctx.Err() != nil {
			return
		}
		lr := room.NewReply[struct{}]()
		sub, stop := d.submitContext(d.ctx)
		err := hub.Submit(sub, room.LeaveCmd{Session: room.SessionID(s.ID()), Reason: protocol.LeaveLeft, Reply: lr})
		stop()
		switch {
		case err == nil:
			_, _ = room.Await(d.ctx, hub, lr) // not_joined and a closed room are as good as a success
			return
		case errors.Is(err, room.ErrHubClosed):
			return
		case !errors.Is(err, room.ErrHubBusy):
			d.log.Warn("signaling: leave of an ended session failed", logging.ErrCode(string(protocol.BodyOf(err).Code)))
			return
		}
		if !d.sleep(backoff) {
			return
		}
		backoff = min(backoff*2, leaveBackoffMax)
	}
}

// detached runs a leave that nobody waits for (the end of a session), retrying a busy hub with
// backoff until it is accepted or the dispatcher is closed.
func (d *HubDispatcher) detached(op membershipOp) {
	backoff := leaveBackoffMin
	for d.ctx.Err() == nil {
		sub, stop := d.submitContext(d.ctx)
		cont, err := op(sub)
		stop()
		switch {
		case err == nil:
			if cont != nil {
				cont()
			}
			return
		case !errors.Is(err, room.ErrHubBusy):
			d.log.Warn("signaling: leave of an ended session failed", logging.ErrCode(string(protocol.BodyOf(err).Code)))
			return
		}
		if !d.sleep(backoff) {
			return
		}
		backoff = min(backoff*2, leaveBackoffMax)
	}
}
