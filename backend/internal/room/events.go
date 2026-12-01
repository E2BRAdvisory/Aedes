package room

import (
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Event is a domain event emitted after a state transition. Events leave the
// hub through the manager's bounded event queue and reach the EventSink on a
// dedicated goroutine, in publication order. Implementations are immutable
// value types.
type Event interface {
	// EventName is the stable dotted name ("room.created", "peer.left", ...).
	EventName() string
	Room() RoomID
	At() time.Time
}

type eventBase struct {
	room RoomID
	at   time.Time
}

// Room returns the room the event belongs to.
func (e eventBase) Room() RoomID { return e.room }

// At returns the (injected-clock) time of the transition.
func (e eventBase) At() time.Time { return e.at }

// LeaveServerShutdown is the PeerLeft reason used when the process stops.
// It is event-only (webhook "disconnect"): it never appears on the wire, where
// the peers receive session.shutdown and a 4010 close instead.
const LeaveServerShutdown protocol.LeaveReason = "server_shutdown"

// Room close reasons carried by RoomClosed.
const (
	CloseReasonIdle     = "idle"     // reaper: empty for longer than the idle TTL
	CloseReasonShutdown = "shutdown" // ShutdownCmd or manager context cancelled
	// CloseReasonTimeLimit: the reaper closed a room whose time limit was reached (timelimit.go), or a breakout sub-room that
	// was closed with its main room at the end of the grace of that limit; the webhook maps it to "time_limit".
	CloseReasonTimeLimit = "time_limit"
	// CloseReasonBreakout: a breakout sub-room that its main room closed (the session ended); the webhook maps it to "breakout_closed".
	CloseReasonBreakout = "breakout_closed"
)

// RoomCreated: the manager created a hub.
type RoomCreated struct {
	eventBase
	// Breakout is true for a sub-room created with CreateOptions.Parent.
	Breakout bool
}

// EventName implements Event.
func (RoomCreated) EventName() string { return "room.created" }

// RoomClosed: a hub terminated for good.
type RoomClosed struct {
	eventBase
	Reason string // CloseReasonIdle | CloseReasonShutdown | CloseReasonTimeLimit | CloseReasonBreakout
}

// EventName implements Event.
func (RoomClosed) EventName() string { return "room.closed" }

// RoomRebuilt: the hub was rebuilt from its last consistent membership snapshot
// after repeated command panics. Members are kept; the re-announcement of
// room.joined to each of them is the join pipeline's job (P2-T09).
type RoomRebuilt struct {
	eventBase
	Members int
}

// EventName implements Event.
func (RoomRebuilt) EventName() string { return "room.rebuilt" }

// PeerJoined: a membership was committed.
type PeerJoined struct {
	eventBase
	Peer    PeerID
	Session SessionID
	// Member is the profile of the peer as the join committed it (an immutable copy, private data
	// included: address, install id). The consumers of the event (webhook `join`, first-join email,
	// geo lookup) read it from here and not from RoomManager.Member, because the event reaches them
	// asynchronously and a peer that has already left is gone from the member snapshot. It must never
	// be put on the wire.
	Member MemberInfo
}

// EventName implements Event.
func (PeerJoined) EventName() string { return "peer.joined" }

// PeerLeft: a membership ended. Emitted exactly once per membership.
type PeerLeft struct {
	eventBase
	Peer    PeerID
	Session SessionID
	Reason  protocol.LeaveReason
	// disconnectedAt is when the connection of a member that left from its resume grace was lost (zero otherwise).
	disconnectedAt time.Time
}

// EventName implements Event.
func (PeerLeft) EventName() string { return "peer.left" }

// DisconnectedAt is the instant the connection of the member was really lost, for a member that left
// when its resume grace expired (reason timeout) or ended; the event itself fires after the grace. It is
// the zero time for a member that left while online: the webhook then uses At().
func (e PeerLeft) DisconnectedAt() time.Time { return e.disconnectedAt }
