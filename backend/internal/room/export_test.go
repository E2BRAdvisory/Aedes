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

// SetConnection sets the connection state of a member (the field P2-T14 maintains) and publishes it.
func (a HubAccess) SetConnection(id PeerID, st protocol.ConnState) {
	if p := a.h.st.peers[id]; p != nil {
		p.connection = st
		a.h.publishMembers()
	}
}

// MemberProbe is the view of the member-command helpers (member.go) that a ProbeMemberCmd function
// gets, on the hub goroutine. The helpers that refuse have answered the command when they report failure.
type MemberProbe struct {
	h    *hub
	c    *MemberCmd
	from *peer
}

// Sender resolves the member behind the session (room.not_joined when there is none).
func (p *MemberProbe) Sender() bool { p.from = p.h.sender(p.c); return p.from != nil }

// Target resolves a member other than the sender; "" when refused (peer.not_found / peer.self_target).
func (p *MemberProbe) Target(id PeerID) PeerID {
	if t := p.h.target(p.c, p.from, id); t != nil {
		return t.id
	}
	return ""
}

// NeedPresenter and NeedHost check the role of the sender in the hub's table.
func (p *MemberProbe) NeedPresenter() bool { return p.h.needPresenter(p.c, p.from) }
func (p *MemberProbe) NeedHost() bool      { return p.h.needHost(p.c, p.from) }

// Respond, RespondTyped, Refuse and Complete end the command as the handlers do.
func (p *MemberProbe) Respond(result any, pushes ...func()) {
	p.h.respond(p.c, p.from, result, pushes...)
}

// RespondTyped answers with a typed response.
func (p *MemberProbe) RespondTyped(typ protocol.MessageType, payload any, pushes ...func()) {
	p.h.respondTyped(p.c, p.from, typ, payload, pushes...)
}

// Refuse fails the command.
func (p *MemberProbe) Refuse(e *protocol.ErrorBody) { p.h.refuse(p.c, e) }

// Complete ends an event.
func (p *MemberProbe) Complete() { p.h.complete(p.c) }

// Push queues frame bytes on every member (a "push the request caused").
func (p *MemberProbe) Push(b []byte) { p.h.broadcast(OutboundFrame{Bytes: b}, "") }

// ProbeMemberCmd is a member command whose handler is a test function.
type ProbeMemberCmd struct {
	MemberCmd
	Fn func(*MemberProbe)
}

func (c ProbeMemberCmd) exec(h *hub) { c.Fn(&MemberProbe{h: h, c: &c.MemberCmd}) }

// Defer declares the answer of the command deferred and returns the command to answer later.
func (p *MemberProbe) Defer() MemberCmd { return p.h.deferReply(p.c) }

// Other is the probe of another (saved) member command on the same hub, as a re-entry command would use it.
func (p *MemberProbe) Other(c MemberCmd) *MemberProbe { return &MemberProbe{h: p.h, c: &c} }

// DeferredCount is the number of deferred replies the hub holds.
func (a HubAccess) DeferredCount() int { return len(a.h.st.deferred) }

// Resume is the gate of the re-entry of a deferred answer.
func (p *MemberProbe) Resume() bool { return p.h.resumeDeferred(p.c) }

// Probe is the probe of a saved member command, for the later answer of a deferred reply (run it from ExecCmd).
func (a HubAccess) Probe(c MemberCmd) *MemberProbe { return &MemberProbe{h: a.h, c: &c} }
