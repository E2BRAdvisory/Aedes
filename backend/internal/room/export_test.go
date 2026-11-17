package room

import (
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Test-only access to the hub internals for the external room_test package.
// Everything here runs on the hub goroutine (through ExecCmd), exactly like
// production handlers; none of it is compiled into the binary.

// TimerUser is the first TimerKind tests may use.
const TimerUser = timerUserBase

// HubAccess is the hub-goroutine view handed to an ExecCmd function.
type HubAccess struct{ h *hub }

// AddPeer commits a membership for session on conn.
func (a HubAccess) AddPeer(id PeerID, session SessionID, conn PeerConn) {
	a.h.addPeer(peer{id: id, session: session, conn: conn})
}

// RemovePeer ends a membership.
func (a HubAccess) RemovePeer(id PeerID, reason protocol.LeaveReason) bool {
	return a.h.removePeer(id, reason)
}

// Broadcast sends f to every member.
func (a HubAccess) Broadcast(f OutboundFrame) { a.h.broadcast(f, "") }

// SetLobby and SetChildren set the idle-relevant counters.
func (a HubAccess) SetLobby(n int)    { a.h.st.lobbyWaiting = n }
func (a HubAccess) SetChildren(n int) { a.h.st.liveChildren = n }

// Members is the current member count.
func (a HubAccess) Members() int { return len(a.h.st.peers) }

// Handle registers fn as the handler of timer kind.
func (a HubAccess) Handle(kind TimerKind, fn func()) { a.h.st.handlers[kind] = fn }

// Schedule and Cancel drive a logical timer.
func (a HubAccess) Schedule(kind TimerKind, d time.Duration) { a.h.schedule(kind, d) }
func (a HubAccess) Cancel(kind TimerKind)                    { a.h.cancelTimer(kind) }

// OnClose registers a cleanup run when the hub finishes.
func (a HubAccess) OnClose(fn func()) { a.h.st.closers = append(a.h.st.closers, fn) }

type execCmd struct {
	fn    func(HubAccess)
	reply chan Reply[struct{}]
}

func (execCmd) isCommand() {}
func (c execCmd) exec(h *hub) {
	c.fn(HubAccess{h})
	send(c.reply, Reply[struct{}]{})
}
func (c execCmd) fail(e *protocol.ErrorBody) { sendErr(c.reply, e) }

// ExecCmd returns a command that runs fn on the hub goroutine and answers on the
// returned channel (an error reply if fn panics or the hub closes first).
func ExecCmd(fn func(HubAccess)) (Command, chan Reply[struct{}]) {
	r := NewReply[struct{}]()
	return execCmd{fn: fn, reply: r}, r
}

// UnknownCmd is a command the dispatcher does not know (it must answer `internal`).
type UnknownCmd struct{ Reply chan Reply[struct{}] }

func (UnknownCmd) isCommand()                   {}
func (c UnknownCmd) fail(e *protocol.ErrorBody) { sendErr(c.Reply, e) }

// QueueLen is the number of commands waiting in h's queue (h must come from NewManager).
func QueueLen(h RoomHub) int { return len(h.(*hub).cmds) }

// RoomCount is the number of hubs in the manager's map.
func RoomCount(m RoomManager) int {
	mm := m.(*manager)
	mm.mu.RLock()
	defer mm.mu.RUnlock()
	return len(mm.rooms)
}

// ReapNow runs one reaper pass synchronously.
func ReapNow(m RoomManager) { m.(*manager).reapOnce() }

// ExecCmdReply is ExecCmd with a caller-supplied reply channel (for room.Request).
func ExecCmdReply(fn func(HubAccess), reply chan Reply[struct{}]) Command {
	return execCmd{fn: fn, reply: reply}
}
