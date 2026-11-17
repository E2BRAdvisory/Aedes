package room

import (
	"context"
	"errors"
	"time"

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
