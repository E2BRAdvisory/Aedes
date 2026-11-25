package room

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Errors returned by Submit/TrySubmit and the manager. They are Go sentinels for
// callers (the signaling router maps them to stable protocol codes); they never
// reach a client verbatim.
var (
	// ErrHubClosed: from Submit/TrySubmit, the hub has terminated and the command was
	// NOT enqueued (safe to retry via GetOrCreate, see SubmitToRoom). From Await it means
	// the hub ended for good without answering: the command may have been lost.
	ErrHubClosed = errors.New("room: hub closed")
	// ErrRoomGone: the room was closed for inactivity while the command was queued; the
	// command was NOT executed. Retry on a fresh room (see Request).
	ErrRoomGone = errors.New("room: closed while idle, retry")
	// ErrHubBusy: the command queue stayed full until the caller's context expired
	// (signaling maps it to server.busy).
	ErrHubBusy = errors.New("room: hub busy")
	// ErrNilCommand: Submit was given a nil command.
	ErrNilCommand = errors.New("room: nil command")
	// ErrRoomNotFound: the room does not exist and creation was not allowed.
	ErrRoomNotFound = errors.New("room: not found")
	// ErrTooManyRooms: room.max_active_rooms reached.
	ErrTooManyRooms = errors.New("room: too many active rooms")
	// ErrServerDraining: the manager is shutting down.
	ErrServerDraining = errors.New("room: server draining")
)

// Command is the sealed input type of a hub. Every concrete command is declared
// in this package; the hub dispatches with a type switch.
//
// Delivery contract: once Submit returns nil the hub either processes the
// command, or (if it terminates first) answers it with an error reply when it
// carries one. A command can still be left unanswered if it lands in the queue
// in the instant the hub finishes terminating, so a caller waiting for a reply
// must use Await (or select on RoomHub.Done itself).
type Command interface{ isCommand() }

// Reply is the answer to a request-style command. The caller creates the
// channel with NewReply (capacity 1) so the hub never blocks answering.
type Reply[T any] struct {
	Value T
	Err   *protocol.ErrorBody // stable code, non-nil on failure
}

// NewReply makes a reply channel of capacity 1.
func NewReply[T any]() chan Reply[T] { return make(chan Reply[T], 1) }

func send[T any](ch chan Reply[T], r Reply[T]) {
	if ch == nil {
		return
	}
	select {
	case ch <- r:
	default: // caller broke the cap-1 contract or already got an answer: never block
	}
}

func sendErr[T any](ch chan Reply[T], e *protocol.ErrorBody) { send(ch, Reply[T]{Err: e}) }

// Await waits for the reply of a submitted command. It follows a hub that was
// rebuilt to its successor (the command queue is shared, so the successor answers
// once). It returns ErrRoomGone if the room closed for inactivity before running the
// command, ErrHubClosed if the hub ended for good without answering, and ctx.Err()
// if ctx ends first.
func Await[T any](ctx context.Context, h RoomHub, ch <-chan Reply[T]) (Reply[T], error) {
	for {
		select {
		case r := <-ch:
			return awaited(r)
		case <-ctx.Done():
			return Reply[T]{}, ctx.Err()
		case <-h.Done():
			select { // the hub may have answered just before finishing
			case r := <-ch:
				return awaited(r)
			default:
			}
			if f, ok := h.(interface{ next() RoomHub }); ok {
				if n := f.next(); n != nil {
					h = n
					continue
				}
			}
			return Reply[T]{}, ErrHubClosed
		}
	}
}

func awaited[T any](r Reply[T]) (Reply[T], error) {
	if r.Err == errRoomGone {
		return Reply[T]{}, ErrRoomGone
	}
	return r, nil
}

// failer is implemented by commands that carry a reply channel, so the hub can
// answer them with an error when it panics or terminates.
type failer interface{ fail(e *protocol.ErrorBody) }

// executor is the extension point for command handlers that live outside the
// dispatch switch (later tasks add their commands here, tests inject probes):
// exec runs on the hub goroutine with full access to the room state.
type executor interface {
	Command
	exec(h *hub)
}

var (
	errRoomGone     = &protocol.ErrorBody{Code: protocol.CodeInternal, Message: "room closed while idle"} // identity-compared, never sent to clients
	errShuttingDown = &protocol.ErrorBody{Code: protocol.CodeServerShuttingDown, Message: "room is closing"}
	errInternal     = &protocol.ErrorBody{Code: protocol.CodeInternal, Message: "internal error"}
	errRebuilt      = &protocol.ErrorBody{Code: protocol.CodeServerBusy, Message: "room restarted, retry"}
)

// Sync returns after every command submitted before it was processed and every
// timer firing already queued (a FakeClock.Advance before it is fully applied).
// Tests use it instead of sleeping; the zero Reply means "done".
type Sync struct{ Reply chan Reply[struct{}] }

func (Sync) isCommand()                   {}
func (c Sync) fail(e *protocol.ErrorBody) { sendErr(c.Reply, e) }

// SnapshotQuery asks for an immutable RoomSummary (REST meetings/stats).
type SnapshotQuery struct{ Reply chan Reply[RoomSummary] }

func (SnapshotQuery) isCommand()                   {}
func (c SnapshotQuery) fail(e *protocol.ErrorBody) { sendErr(c.Reply, e) }

// CloseIfIdle asks the hub to close itself if it has been idle (no members,
// including those in resume grace, no lobby waiters, no live breakout children)
// for at least TTL. The hub decides; Reply carries true when it terminated.
type CloseIfIdle struct {
	TTL   time.Duration // zero: the configured idle TTL
	Reply chan Reply[bool]
}

func (CloseIfIdle) isCommand()                   {}
func (c CloseIfIdle) fail(e *protocol.ErrorBody) { sendErr(c.Reply, e) }

// ShutdownCmd starts the graceful close of one room (01 section 3.9): members get
// session.shutdown now and a 4010 close one flush interval later, then the hub
// terminates. Observe completion with RoomHub.Done.
type ShutdownCmd struct {
	Reason  protocol.ShutdownReason // zero: restart
	Message string                  // plain text, cut to protocol.ShutdownMessageMaxLen code points
}

func (ShutdownCmd) isCommand() {}

// JoinCmd runs the join pipeline of 02 section 5.3.1 (steps 2 to 17) for one session on the
// hub goroutine. It is answered exactly once on Reply: a JoinResult for the three typed
// outcomes (room.joined, lobby.waiting, room.denied), whose frame the hub has already queued
// on Session.Conn, or an error body for the plain failures (room.already_joined,
// room.name_taken, server.*).
//
// The hub queues the typed response itself, in the FIFO of the joiner's connection, so that no
// push that follows the commit can overtake it; the caller completes the request with
// JoinResult.Frame (signaling.Reply.Delivered).
//
// A caller that retries on another hub after ErrRoomGone/ErrHubClosed builds a new
// command with a new reply channel; the join is idempotent per session (a session that is
// already a member is answered room.already_joined, never added twice).
type JoinCmd struct {
	// JoinID is the id of the room.join envelope: the ackOf of the typed response and the key
	// of a parked join (P2-T11).
	JoinID  string
	Session SessionRef
	// Identity is the verified identity of the session (connect ticket). The hub clones what it keeps.
	Identity auth.ConnectIdentity
	// Join is the validated, normalised payload. Its Password and BreakoutTicket are secrets: the
	// command is never logged (String/GoString/LogValue are redacted).
	Join protocol.RoomJoin
	// Committed, when set, runs ON THE HUB GOROUTINE as soon as the session is a member
	// (waiting=false) or waits in the lobby (waiting=true), before the response frame is queued.
	// It must not block and must not touch the hub: the signaling layer uses it to point
	// the session at its room before the client can see the answer.
	Committed func(waiting bool)
	// Remember, when set, runs ON THE HUB GOROUTINE with the typed response frame just before the
	// hub queues it on the connection (room.joined, lobby.waiting and room.denied alike). The
	// signaling layer stores it in the dedupe cache of the session, so that the answer is
	// retrievable by a retry of the same id from the moment the client can see it: a frame that
	// is on the wire before it is cached leaves a window in which the retry is taken for a request
	// still in flight and gets nothing. It must be short and never block (the dedupe cache is a
	// mutex-guarded map: no I/O) and must not touch the hub or keep the slice for writing.
	Remember func(frame []byte)
	// Released, when set, runs ON THE HUB GOROUTINE when a session that waits in the lobby leaves it without
	// becoming a member: the presenter rejected it, its wait timed out, the admission re-check refused it, or
	// it was ejected (lobby.go). The signaling layer uses it to clear the membership pointer of the session,
	// which Committed(true) pointed at the lobby. It must not block and must not touch the hub. It is not
	// called when the session leaves of its own accord (LeaveCmd: the caller clears the pointer) nor when the
	// room closes (the connection is closed with it).
	//
	// Why it is needed: a pointer that still says "waiting" after the hub has dropped the waiter is a lie the
	// session believes. Once the resume of a session exists (P2-T14), the first loss of the connection of such
	// a session routes a ConnLost to the lobby of its room, which answers room.not_joined and ends the
	// session as "not a member". (SetMembership(nil) does not re-arm the 10-minute no-join timer: only the
	// handshake does, so that is not what Released is for.)
	Released func()
	Reply    chan Reply[JoinResult]
}

func (JoinCmd) isCommand() {}

func (c JoinCmd) fail(e *protocol.ErrorBody) { sendErr(c.Reply, e) }

// String keeps the password, the breakout ticket and the client uuid out of any rendering.
func (c JoinCmd) String() string { return "room.JoinCmd{session=" + string(c.Session.ID) + "}" }

// GoString implements fmt.GoStringer.
func (c JoinCmd) GoString() string { return c.String() }

// LogValue implements slog.LogValuer: only the ids are logged.
func (c JoinCmd) LogValue() slog.Value {
	return slog.GroupValue(slog.String("session", string(c.Session.ID)), slog.String("peer", string(c.Session.PeerID)))
}

// JoinResult is the outcome of a JoinCmd that the hub answered with a typed response.
type JoinResult struct {
	// Type is room.joined, lobby.waiting or room.denied.
	Type protocol.MessageType
	// Frame is the encoded response (ackOf = JoinID) that the hub has queued on the session's
	// connection. The caller re-sends it only if the session has moved to another connection.
	Frame []byte
	// Peer is the peer id of the session (the membership, or the lobby entry).
	Peer PeerID
	// Denied is the payload of a room.denied response (nil otherwise).
	Denied *protocol.RoomDenied
}

// LeaveCmd ends the membership (or the lobby wait) of a session: room.leave (reason left), the end
// of a session, or the first half of an atomic move between rooms (reason moved). The members get
// room.peer.left{reason}. The answer is an empty reply, or room.not_joined when the session is
// neither a member nor a waiter (a stale pointer: callers treat a leave as idempotent).
type LeaveCmd struct {
	Session SessionID
	// Reason is the wire reason; an unknown value is sent as left.
	Reason protocol.LeaveReason
	Reply  chan Reply[struct{}]
}

func (LeaveCmd) isCommand()                   {}
func (c LeaveCmd) fail(e *protocol.ErrorBody) { sendErr(c.Reply, e) }

// RoomSummary is the immutable view of a room handed to REST. It never contains
// secrets (lock hashes, tickets).
type RoomSummary struct {
	ID        RoomID
	Members   int
	Lobby     int
	Children  int
	Breakout  bool
	CreatedAt time.Time
	// IdleSince is the zero time while the room is occupied.
	IdleSince time.Time
	// Busy is set by RoomManager.Snapshot when the hub did not answer in time;
	// all other fields except ID are then zero.
	Busy bool
}
