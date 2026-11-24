package room

import (
	"encoding/json"
	"fmt"
	"log/slog"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The member-command base: the one way a request or an event that a member's session sends
// to its room reaches the hub (P2-T13). A feature adds a command type that EMBEDS MemberCmd and
// implements `exec(h *hub)`; nothing has to change in the switch of hub.dispatch (the command is an
// executor and a member command, see execMember). The signaling layer builds it with
// HubDispatcher.dispatchMember (signaling/dispatch_member.go). Only the types a MEMBER sends use this
// path (auth level member and above): a message of a session that is not a member yet
// (room.password.check) needs a path of its own, modelled on dispatchJoin. A command that no session sends
// (a timer, the result of a worker, an AI chunk) is a plain executor, not a MemberCmd.
//
// 1. The basic recipe. A handler is a function of the form
//
//	func (c XCmd) exec(h *hub) {
//		from := h.sender(&c.MemberCmd)                        // not a member: room.not_joined, already answered
//		if from == nil { return }
//		if !h.needPresenter(&c.MemberCmd, from) { return }    // auth.forbidden, already answered
//		to := h.target(&c.MemberCmd, from, c.Target)          // peer.not_found / peer.self_target
//		if to == nil { return }
//		... change the state, then publishMembers() ...
//		h.respond(&c.MemberCmd, from, result, func() { h.broadcast(push, "") })   // a request
//		h.complete(&c.MemberCmd)                                                    // an event
//	}
//
// Answer EXACTLY ONCE on EVERY branch: respond, respondTyped or refuse for a request, complete or
// refuse for an event. A handler that returns without answering (and without deferring, see 2) is a bug the
// hub catches: it logs member_unanswered (the command type, the session and the id, never the payload)
// and answers internal, so that no request is left running or "in flight" in the dedupe cache. respond
// and respondTyped are for REQUESTS only: on an event they queue nothing and fail the command with
// internal (and a log line).
//
// Targets. h.target resolves a member of THIS room other than the sender; the sender itself is
// peer.self_target, so a type whose target may be the sender (moderation.role.set) uses h.peerByID
// instead. A waiter of the lobby is not a member and so never a target: a lobby action looks the
// waiter up in the lobby itself. Authorization is read from the hub's own member table (the role of
// the peer behind Session), never from the payload (02 section 2.8 stage 10).
//
// Rules the helpers implement, so that a handler cannot get them wrong:
//
//   - The pushes that the request caused are queued BEFORE the answer, on the FIFO of each connection
//     (02 section 3.6 rule 6): pass them to respond as functions, they run first, in order.
//   - The success answer is encoded and queued by the hub on the connection of the sender, after
//     Remember has put it in the dedupe cache: from the instant the client can see it, a retry of the
//     same id finds it (the scheme of the join answer). A failure is returned in Reply.Err and the
//     signaling layer queues it (it never causes a push, so no order is at stake).
//   - Nothing blocks: every frame goes through the bounded queue of a connection (hub.sendTo closes a
//     slow client with 4008).
//
// 2. Deferred answer (work that must not run on the hub goroutine: bcrypt, a slow encode). The handler
// declares it with `saved := h.deferReply(&c.MemberCmd)` and returns (ONE deferral per request: no chaining; the
// handler may still refuse in the same exec, e.g. a full work queue, and that answer closes the deferral); the work runs elsewhere and re-enters the
// hub as a command of the feature (a plain executor), which answers. The recipe:
//
//   - keep `saved`, the MemberCmd that deferReply RETURNS (it carries the gate; a value holding the session, the
//     id, Remember and the reply channel), NEVER the *peer, which may be gone or replaced by then;
//   - on re-entry FIRST pass the gate: `if !h.resumeDeferred(&saved) { return }`. It is true once, and only on the
//     hub that still holds the deferred reply. It is false on a successor hub after a rebuild, on a second re-entry, and
//     after the command was answered (by a panic, by the termination of the hub): the request has been answered
//     already, so the re-entry does nothing visible, and above all must NOT apply its effect (a lock, a role
//     change): the client was told it failed. A respond / refuse / complete on a deferred command whose gate was not
//     passed queues nothing (it is logged at debug level), so a forgotten gate cannot produce a second answer;
//   - then call h.sender(&saved) AGAIN: the sender may have left meanwhile, in which case it has answered
//     room.not_joined and nothing is queued on a connection that is not the sender's; then answer once with
//     respond / respondTyped / refuse;
//   - nothing else is needed for the shutdown: the pending deferred replies are registered by deferReply and
//     failed by the hub when it terminates (server.shutting_down, or room closed while idle) or is rebuilt
//     (server.busy: the successor knows nothing of the work, the client retries). The feature's own state
//     for the work (a map of saved commands) must be dropped by a closer (hub.st.closers) or by itself. A
//     panic of the HANDLER (exec) answers the request internal and drops the deferral; a panic of the
//     re-entry command, after the gate, leaves the request pending until the hub ends: keep that code short.
//
// 3. Frames after the answer (the parts of a snapshot that follow an ack). respond returns when the answer is
// queued, so any h.sendTo / h.broadcast made after it lands behind the ack on the FIFO of that connection
// (and in order among themselves). Use the same `from` connection: if the session moves to another
// connection in between (a resume), the signaling layer re-sends the ACK on the new one (DeliveredAck) while the
// later frames went to the old one; a feature whose follow-up frames must not be lost resolves the member
// again with h.memberOf (NOT h.sender, which answers the command again when the member is gone) before each batch.

// MemberCmd is the base of the commands of a member's session. The caller (signaling) fills every
// field; the embedding command adds its own payload.
type MemberCmd struct {
	// Session is the signaling session of the sender; the hub finds the member behind it. A
	// session in the lobby, or without a member entry, is answered room.not_joined.
	Session SessionID
	// ID is the id of the inbound envelope: the ackOf of the response of a request, and the id that
	// a relayed copy keeps (02 section 2.2).
	ID string
	// Request tells a request (it has a response: the ack or a typed one) from an event (it has none).
	// respond and respondTyped refuse to answer an event.
	Request bool
	// Remember, when set, runs ON THE HUB GOROUTINE with the answer frame of a request just before
	// the hub queues it (see JoinCmd.Remember: short, never blocks, does not keep the slice for
	// writing). Nil for an event.
	Remember func(frame []byte)
	// Reply is answered exactly once (capacity 1, see NewReply): a MemberResult on success, or an
	// error body. For an event the success value is empty.
	Reply chan Reply[MemberResult]

	// def is the gate of a deferred answer, set by deferReply (see the recipe, point 2). Only the hub
	// goroutine reads or writes what it points to.
	def *deferState
}

// deferState is the state of one deferred answer: pending (declared), resumed (the gate was passed) or done
// (answered, failed by the hub or dropped by a panic). owner is the hub that registered it: the successor
// of a rebuilt hub is another owner, and its gate is closed.
type deferState struct {
	owner *hub
	state int
}

const (
	deferPending = iota
	deferResumed
	deferDone
)

func (MemberCmd) isCommand() {}

func (c MemberCmd) fail(e *protocol.ErrorBody) { sendErr(c.Reply, e) }

// String, GoString and LogValue are promoted to every command that embeds MemberCmd and keep the payload
// out of any rendering by default: only the session and the id are shown (an SDP, a candidate, a sealed
// chat body and a whiteboard object are not for a log line). A command that wants more overrides them.
func (c MemberCmd) String() string {
	return "room.MemberCmd{session=" + string(c.Session) + " id=" + c.ID + "}"
}

// GoString implements fmt.GoStringer.
func (c MemberCmd) GoString() string { return c.String() }

// LogValue implements slog.LogValuer.
func (c MemberCmd) LogValue() slog.Value {
	return slog.GroupValue(slog.String("session", string(c.Session)), slog.String("id", c.ID))
}

// Every member command is an executor that the hub can answer when it panics or terminates.
var (
	_ failer   = MemberCmd{}
	_ executor = RelayCmd{}
	_ executor = ChatRelayCmd{}
	_ executor = RoomEmojiCmd{}
	_ executor = PeerStatusCmd{}
	_ executor = RenameCmd{}
)

// MemberResult is the success value of a member command.
type MemberResult struct {
	// Type is "ack" or the typed response whose Frame the hub queued on the connection of the
	// sender; "" when the hub queued no response (an event).
	Type protocol.MessageType
	// Frame is the encoded response (ackOf = MemberCmd.ID) the hub has queued on Conn. The signaling
	// layer re-sends it only if the session has moved to another connection meanwhile.
	Frame []byte
	// Conn is the connection the hub queued Frame on.
	Conn PeerConn
}

var (
	errNotJoined = &protocol.ErrorBody{Code: protocol.CodeRoomNotJoined, Message: "not a member of this room"}
	errForbidden = &protocol.ErrorBody{Code: protocol.CodeAuthForbidden, Message: "not allowed for your role"}
	errNoTarget  = &protocol.ErrorBody{Code: protocol.CodePeerNotFound, Message: "target peer is not a member of this room", Field: "/targetPeerId"}
	errSelf      = &protocol.ErrorBody{Code: protocol.CodePeerSelfTarget, Message: "target peer is the sender", Field: "/targetPeerId"}
)

// sender returns the member behind c.Session. When there is none (a stale pointer, a session in the
// lobby) it answers room.not_joined and returns nil: the handler must return.
func (h *hub) sender(c *MemberCmd) *peer {
	if p := h.memberOf(c.Session); p != nil {
		return p
	}
	h.refuse(c, errNotJoined)
	return nil
}

// target resolves a peer id to a member of THIS room other than the sender. A peer of another room,
// of the lobby or unknown is peer.not_found (R11: a relay never crosses rooms: the hub has no
// way to see another room); the sender itself is peer.self_target. On failure it has answered and
// returns nil. A handler for which the sender is a valid target uses peerByID.
func (h *hub) target(c *MemberCmd, from *peer, id PeerID) *peer {
	if id != "" && id == from.id {
		h.refuse(c, errSelf)
		return nil
	}
	if to := h.peerByID(id); to != nil {
		return to
	}
	h.refuse(c, errNoTarget)
	return nil
}

// peerByID is the member with the id, or nil.
func (h *hub) peerByID(id PeerID) *peer { return h.st.peers[id] }

// needPresenter answers auth.forbidden unless from is presenter-level (presenter or host); the
// role is the one in the hub's member table.
func (h *hub) needPresenter(c *MemberCmd, from *peer) bool {
	if from.role.PresenterLevel() {
		return true
	}
	h.refuse(c, errForbidden)
	return false
}

// needHost answers auth.forbidden unless from is the host.
func (h *hub) needHost(c *MemberCmd, from *peer) bool {
	if from.role == protocol.RoleHost {
		return true
	}
	h.refuse(c, errForbidden)
	return false
}

// refuse answers a member command with a failure (a request: ack{ok:false}; an event: a coalesced
// session.error). e is read-only: the stock errors above are shared.
func (h *hub) refuse(c *MemberCmd, e *protocol.ErrorBody) {
	if !h.mayAnswer(c) {
		return
	}
	h.answered(c)
	sendErr(c.Reply, e)
}

// complete ends an EVENT successfully: it has no response.
func (h *hub) complete(c *MemberCmd) {
	if !h.mayAnswer(c) {
		return
	}
	h.answered(c)
	send(c.Reply, Reply[MemberResult]{})
}

// mayAnswer is false for a deferred command that must not be answered now: its gate was not passed
// (resumeDeferred), the hub is not the one that deferred it, or it has been answered already. A command
// that was never deferred may always be answered, and so may the command being executed (it can defer and
// then fail in the same exec: answered closes its deferral). Nothing is queued when it is false.
func (h *hub) mayAnswer(c *MemberCmd) bool {
	d := c.def
	if d == nil || (h.st.current != nil && c.Reply == h.st.current) || (d.owner == h && d.state == deferResumed) {
		return true
	}
	h.log.Debug("member_answer_ignored", "session", string(c.Session), "id", c.ID)
	return false
}

// answered records that c got its terminal answer: the safety net of execMember sees it when c is the
// command being executed, and a deferred reply is no longer pending.
func (h *hub) answered(c *MemberCmd) {
	if c.Reply == h.st.current {
		h.st.replied = true
	}
	h.dropDeferred(c.Reply)
}

// dropDeferred closes the deferred entry of the reply channel, if any.
func (h *hub) dropDeferred(ch chan Reply[MemberResult]) {
	if d := h.st.deferred[ch]; d != nil {
		d.state = deferDone
		delete(h.st.deferred, ch)
	}
}

// deferReply declares that the answer to c will come later, from another command (see the recipe, point 2, in
// the comment at the top of this file), and returns the command to keep for it: it carries the gate that
// resumeDeferred checks. It registers the reply so that the hub fails it when it terminates or is rebuilt. Call it from
// exec and return; the answer is given after resumeDeferred, by a normal respond / refuse. A request is deferred
// ONCE: a second call on a command that is already deferred (also from the re-entry) is logged and changes
// nothing. The command being executed may still refuse in the same exec (that closes the deferral).
func (h *hub) deferReply(c *MemberCmd) MemberCmd {
	if c.def != nil {
		h.log.Error("member_defer_twice", "session", string(c.Session), "id", c.ID)
		return *c
	}
	c.def = &deferState{owner: h}
	if h.st.deferred == nil {
		h.st.deferred = make(map[chan Reply[MemberResult]]*deferState)
	}
	h.st.deferred[c.Reply] = c.def
	if c.Reply == h.st.current {
		h.st.deferring = true
	}
	return *c
}

// resumeDeferred is the gate of the re-entry of a deferred answer. It reports true ONCE, and only on the
// hub that deferred the command while the reply is still pending; the caller then goes on to resolve
// the sender and answer. On false the request was answered already (the hub was rebuilt, ended, or the command
// panicked, or the gate was already passed): the caller returns without effects.
func (h *hub) resumeDeferred(c *MemberCmd) bool {
	d := c.def
	if d == nil || d.owner != h || d.state != deferPending || h.st.deferred[c.Reply] != d {
		return false
	}
	d.state = deferResumed
	return true
}

// failDeferred answers every pending deferred reply with e (the hub is terminating or being rebuilt) and
// closes their gates.
func (h *hub) failDeferred(e *protocol.ErrorBody) {
	for ch, d := range h.st.deferred {
		d.state = deferDone
		sendErr(ch, e)
	}
	h.st.deferred = nil
}

// execMember runs a member command and enforces that it was answered or deferred: a handler that
// forgot a branch would leave the request running in signaling and its id "in flight" in the dedupe cache of the
// session for good. The check is bound to the command being executed (its reply channel): answering another
// command, such as a saved deferred one, does not count. The command is logged by type, session and id only.
func (h *hub) execMember(c executor, m MemberCmd) {
	h.st.current, h.st.replied, h.st.deferring = m.Reply, false, false
	defer func() { h.st.current, h.st.deferring = nil, false }() // also when exec panics
	c.exec(h)
	if !h.st.replied && !h.st.deferring {
		h.log.Error("member_unanswered", "command", fmt.Sprintf("%T", c), "session", string(m.Session), "id", m.ID)
		h.refuse(&m, errInternal)
	}
}

// memberCommand is implemented (through the embedded MemberCmd) by every member command.
type memberCommand interface{ memberCmd() MemberCmd }

func (c MemberCmd) memberCmd() MemberCmd { return c }

// respond ends a REQUEST successfully with ack{ok:true, result} (result nil: no result). pushes run
// first, in order, and queue the frames the request caused; then the ack is stored for the retries
// and queued on the connection of from; then the command is completed. Encoding happens before any
// push, so a failure to encode leaves nothing half done on the wire (the request fails with internal).
func (h *hub) respond(c *MemberCmd, from *peer, result any, pushes ...func()) {
	if !h.mayAnswer(c) || !h.requestOnly(c, "ack") {
		return
	}
	ack := protocol.Ack{OK: true}
	if result != nil {
		raw, err := json.Marshal(result)
		if err != nil {
			h.log.Error("member_result_encode", "err", err)
			h.refuse(c, errInternal)
			return
		}
		ack.Result = raw
	}
	h.answerMember(c, from, "ack", ack, pushes)
}

// respondTyped is respond for a request whose Spec lists a typed response (typ) instead of an ack.
func (h *hub) respondTyped(c *MemberCmd, from *peer, typ protocol.MessageType, payload any, pushes ...func()) {
	if !h.mayAnswer(c) || !h.requestOnly(c, typ) {
		return
	}
	h.answerMember(c, from, typ, payload, pushes)
}

// requestOnly refuses to queue a response for an event (a programming error of the handler).
func (h *hub) requestOnly(c *MemberCmd, typ protocol.MessageType) bool {
	if c.Request {
		return true
	}
	h.log.Error("member_response_for_event", "type", string(typ), "session", string(c.Session), "id", c.ID)
	h.refuse(c, errInternal)
	return false
}

func (h *hub) answerMember(c *MemberCmd, from *peer, typ protocol.MessageType, payload any, pushes []func()) {
	frame, err := h.encodeAck(typ, c.ID, payload)
	if err != nil {
		h.log.Error("member_response_encode", "type", string(typ), "err", err)
		h.refuse(c, errInternal)
		return
	}
	for _, push := range pushes {
		push()
	}
	if c.Remember != nil {
		c.Remember(frame)
	}
	h.sendTo(from, OutboundFrame{Bytes: frame})
	h.answered(c)
	send(c.Reply, Reply[MemberResult]{Value: MemberResult{Type: typ, Frame: frame, Conn: from.conn}})
}
