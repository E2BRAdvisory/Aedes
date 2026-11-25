package room

import (
	"slices"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The lobby (P2-T16, 02 section 5.4): where a guest waits until a presenter lets it in.
//
// What step 14 of the join (join.go, stepLobby) leaves behind is a lobbyWaiter in h.st.lobby, in arrival order:
// the connection, the name and avatar, the instant it began to wait and a copy of the joinState of the join
// (without the reply, without the dedupe hook and without the password). The waiter is not a member: it has no
// PeerInfo, is no target of a relay or of a moderation action, and costs no PeerLeft; it does count for the idle
// refcount (hub.busy). This file owns what happens to a waiter from there on:
//
//   - lobby.accept, lobby.reject, lobby.accept_all, lobby.reject_all and lobby.set (a presenter, read from the
//     hub's member table: needPresenter), each one a member command;
//   - the admission, h.lobbyAdmit: it re-runs the join (runJoin, steps 2 to 16) with admitted set, so that what
//     changed while the guest waited still holds (the room is full, a ban was recorded, the lock has a new
//     password, the name is taken). DECLARED DEVIATION from 01 section 3.8 and 05 (P2-T16), which have the
//     decision "enqueue an internal AdmitCmd": here it is the AdmitCmd of those texts as a direct call from the
//     command that decides it. An enqueued command would let other commands run between the decision and the
//     re-check (a ban, a lock, a member joining), and the re-check is the whole point of R9;
//   - the end of a wait that nobody decided: lobby.max_wait (a single timer, armed on the oldest waiter) and the
//     closing of the room (lobby.rejected{room_closed}).
//
// What the admission reuses. The waiter's joinState keeps passwordOK and access (P2-T11): a password verified
// before the wait is not asked again, unless the runtime lock changed meanwhile (the generation moved: the join is
// then denied locked/password_required, and the guest joins again with the new password: the password itself is
// never kept). The step that parks a join for bcrypt (passwordGate) can therefore never park an admission: it has
// no password to compare. The connection used is the waiter's CURRENT one (lobbyWaiter.conn, which a resume
// replaces), not the one of the original join.
//
// Answers to the waiter are PUSHES, without ackOf (the join request was answered by lobby.waiting): the
// admission is lobby.admitted followed by room.joined; a refusal of the re-check is room.denied (what the
// step says) and a plain failure of the pipeline (a name taken, an internal error: there is no typed denial for
// them) is lobby.rejected{rejected}. After any of them the session is no longer waiting: JoinCmd.Released tells
// the signaling layer to clear its pointer, and the session may join again.
//
// One lobby.list per operation. Every change of the lobby (a waiter arrives, leaves, is admitted, rejected or
// times out) reaches the presenters as one lobby.list, queued after the frames of the operation (room.peer.joined
// and the like) and, for a request, before its ack (member.go rule 6). accept_all and the end of a lobby are one
// operation however many waiters they move.
//
// The budget of room.joined and lobby.list (cucitura S6). The lobby is part of room.joined for the presenters,
// which has a cap of protocol.OutboundEnvelopeMaxBytes; the polls take up to 3/4 of it (polls.go) and the members
// the rest. A waiter costs, at most, its peer id (36 bytes), a name of 64 code points that json.Marshal escapes
// at six bytes each (384), and the keys and numbers of the entry (about 90): lobbyEntryBytes = 512 is the bound,
// without the avatar, which encodeJoined and pushLobbyList drop when a frame would exceed the cap. lobbyWaitersMax
// = 64 waiters are 32 KiB, 1/32 of the cap. A joiner over the limit is denied full (detail lobby_full), like a room
// that is full. 64 is far above what a full mesh of 4 to 8 members can let in, and it bounds the work of one
// accept_all too (one snapshot per admission, on the hub goroutine).

const (
	// lobbyMaxWaitDefault is lobby.max_wait (02 section 5.4) when Config.LobbyMaxWait is not set.
	lobbyMaxWaitDefault = 15 * time.Minute
	// lobbyWaitersMax is the most sessions that wait in one lobby; see the budget above.
	lobbyWaitersMax = 64
	// lobbyEntryBytes bounds one lobby entry as encoded, without the avatar.
	lobbyEntryBytes = 512
)

// The worst case of a full lobby fits 1/16 of the cap of room.joined (a negative constant does not compile).
const _ = uint(protocol.OutboundEnvelopeMaxBytes/16 - lobbyWaitersMax*lobbyEntryBytes)

var errNotInLobby = &protocol.ErrorBody{Code: protocol.CodeRoomNotInLobby, Message: "the session is not waiting in the lobby", Field: "/targetPeerId"}

// lobbyMaxWait is how long a session may wait.
func (h *hub) lobbyMaxWait() time.Duration {
	if d := h.cfg.LobbyMaxWait; d > 0 {
		return d
	}
	return lobbyMaxWaitDefault
}

// waiterByID is the index of the waiter with the peer id, or -1.
func (h *hub) waiterByID(id PeerID) int {
	for i := range h.st.lobby {
		if h.st.lobby[i].id == id {
			return i
		}
	}
	return -1
}

// lobbyTake removes the waiter at index i from the lobby and returns it. The member snapshot and the rebuild seed
// are republished and the timer of lobby.max_wait follows; the list for the presenters is the caller's (one per
// operation).
func (h *hub) lobbyTake(i int) lobbyWaiter {
	w := h.st.lobby[i]
	h.st.lobby = slices.Delete(h.st.lobby, i, i+1)
	h.st.lobbyWaiting = len(h.st.lobby)
	h.publishMembers()
	h.lobbyRearm()
	return w
}

// lobbyRearm arms the single timer of lobby.max_wait on the oldest waiter, or stops it when nobody waits. Waiters
// arrive in order of time, so the first one is the oldest; the minimum is taken anyway (a seed, a clock that was
// set back). It is idempotent and cheap (at most lobbyWaitersMax waiters).
func (h *hub) lobbyRearm() {
	h.st.handlers[timerLobbyWait] = h.lobbyExpire
	if len(h.st.lobby) == 0 {
		h.cancelTimer(timerLobbyWait)
		return
	}
	oldest := h.st.lobby[0].since
	for i := range h.st.lobby {
		if h.st.lobby[i].since.Before(oldest) {
			oldest = h.st.lobby[i].since
		}
	}
	h.schedule(timerLobbyWait, max(0, oldest.Add(h.lobbyMaxWait()).Sub(h.clock.Now())))
}

// lobbyExpire is the handler of the timer: every waiter whose wait has reached lobby.max_wait is told
// lobby.rejected{timeout} and leaves the lobby.
func (h *hub) lobbyExpire() {
	now, wait := h.clock.Now(), h.lobbyMaxWait()
	n := 0
	for i := 0; i < len(h.st.lobby); {
		if h.st.lobby[i].since.Add(wait).After(now) {
			i++
			continue
		}
		h.lobbyReject(h.lobbyTake(i), protocol.LobbyRejectedTimeout, "")
		n++
	}
	if n > 0 {
		h.pushLobbyList()
	}
	h.lobbyRearm() // lobbyTake re-armed it already for each removal; this covers n == 0 (a stale firing)
}

// lobbyReject tells a waiter that was taken out of the lobby that it will not be admitted, and releases its session.
// by is the presenter who decided ("" for the timeout).
func (h *hub) lobbyReject(w lobbyWaiter, reason protocol.LobbyRejectReason, by PeerID) {
	h.lobbyRelease(w)
	b, err := h.encode("lobby.rejected", protocol.LobbyRejected{Reason: reason, By: string(by)})
	if err != nil {
		h.log.Error("lobby_rejected_encode", "err", err)
		return
	}
	// A relay for the grace buffer (P2-T14): a waiter whose connection is lost does not get the frame, and it is the
	// only word it will ever have on the wait, so the buffer of its session keeps it and the resume plays it
	// (signaling.HubDispatcher.ConnectionResumed: the session is released, there is no room command to run).
	h.sendFrame(w.conn, OutboundFrame{Bytes: b, Relay: true})
}

// lobbyRelease tells the signaling layer that the session of w no longer waits.
func (h *hub) lobbyRelease(w lobbyWaiter) {
	if f := w.join.cmd.Released; f != nil {
		f()
	}
}

// lobbyRoomClosed tells every waiter that the room is closing, with lobby.rejected{room_closed}, before the
// connections are closed with code (closeAllPeers). A server that stops does not use it: the waiters have had
// session.shutdown, which sends them to reconnect rather than to a "room closed" screen. The lobby itself is
// left to the caller, and the sessions are not released (the close ends them).
func (h *hub) lobbyRoomClosed(code protocol.CloseCode) {
	if code == protocol.CloseServerShutdown || len(h.st.lobby) == 0 {
		return
	}
	b, err := h.encode("lobby.rejected", protocol.LobbyRejected{Reason: protocol.LobbyRejectedRoomClosed})
	if err != nil {
		h.log.Error("lobby_rejected_encode", "err", err)
		return
	}
	for i := range h.st.lobby {
		h.sendFrame(h.st.lobby[i].conn, OutboundFrame{Bytes: b})
	}
}

// lobbyAdmit lets the waiter w (already taken out of the lobby) in, if the join still holds, and reports whether
// it is a member now. by is the presenter who decided. See the comment at the top of the file for the frames.
// A panic inside the re-run is the hub's guard to count; the waiter is then lost to the room (its connection stays
// open until the session ends), the same as a join that panicked.
func (h *hub) lobbyAdmit(w lobbyWaiter, by PeerID) bool {
	admitted, err := h.encode("lobby.admitted", protocol.LobbyAdmitted{By: string(by)})
	if err != nil {
		h.log.Error("lobby_admitted_encode", "err", err)
		h.lobbyReject(w, protocol.LobbyRejectedByPresenter, "")
		return false
	}
	jc := w.join // a copy: the waiter's own is never run twice
	jc.admitted = true
	jc.cmd.JoinID = "" // the frames are pushes, not answers of the join request
	jc.cmd.Remember = nil
	jc.cmd.Session.Conn = w.conn // the current connection (a resume replaces it)
	committed := jc.cmd.Committed
	jc.cmd.Committed = func(waiting bool) { // runs inside commitJoin, once the membership is committed and before room.joined is queued
		if committed != nil {
			committed(waiting)
		}
		h.sendFrame(w.conn, OutboundFrame{Bytes: admitted})
	}
	out := NewReply[JoinResult]()
	jc.cmd.Reply = out
	h.runJoin(&jc)
	select {
	case r := <-out:
		switch {
		case r.Err == nil && r.Value.Type == "room.joined":
			if w.inGrace { // admitted while its connection is lost: a member in grace, as if it had been one when it was lost
				h.memberAdmittedInGrace(w)
			}
			return true
		case r.Err == nil: // room.denied: the step's own frame is queued already
			h.lobbyRelease(w)
		default: // a plain failure has no typed denial: the guest is told it was not let in
			h.log.Debug("lobby_admit_failed", "code", string(r.Err.Code))
			h.lobbyReject(w, protocol.LobbyRejectedByPresenter, "")
		}
	default: // unreachable: a parked join needs a password, and the waiter's copy has none
		h.log.Error("lobby_admit_unanswered")
		h.lobbyReject(w, protocol.LobbyRejectedByPresenter, "")
	}
	return false
}

// ---- the commands ----

// LobbySetCmd is lobby.set: a presenter-level member turns the lobby on or off. The state is room.updated{lobbyEnabled,
// by, byName} to every member, the sender included. Turning it off lets everybody in (in order of arrival, each one
// by the re-run of the join) before the ack; the rest is the same for a lobby that is empty. Setting the state it
// already has is a success that pushes nothing, except that a lobby that is off but still has waiters (it cannot
// happen through the commands: a defence) is emptied.
type LobbySetCmd struct {
	MemberCmd
	Enabled bool
}

func (c LobbySetCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil || !h.needPresenter(&c.MemberCmd, from) {
		return
	}
	if h.st.shuttingDown {
		h.refuse(&c.MemberCmd, errShuttingDown)
		return
	}
	if h.st.lobbyEnabled == c.Enabled && (c.Enabled || len(h.st.lobby) == 0) {
		h.respond(&c.MemberCmd, from, nil)
		return
	}
	on := c.Enabled
	changed := h.st.lobbyEnabled != c.Enabled
	var push []byte
	if changed {
		var err error
		if push, err = h.encode("room.updated", protocol.RoomUpdated{LobbyEnabled: &on, By: string(from.id), ByName: from.name}); err != nil {
			h.log.Error("room_updated_encode", "err", err)
			h.refuse(&c.MemberCmd, errInternal)
			return
		}
	}
	h.st.lobbyEnabled = c.Enabled
	h.publishMembers()
	if push != nil {
		h.broadcast(OutboundFrame{Bytes: push}, "")
	}
	if !c.Enabled {
		h.lobbyAdmitAll(from.id)
	}
	h.respond(&c.MemberCmd, from, nil)
}

// lobbyDrainIfOff is the rule of step 16 of the join (02 section 5.3.1): "if the lobby has waiters and is now
// disabled, admit them all". The commands keep it true by themselves (lobby.set(false) admits everybody before it
// answers), so this is the safety net for a state they could not finish: a panic of the hub in the middle of
// lobby.set(false) leaves the switch off and the rest of the waiters in the lobby, and nobody would let them in
// before lobby.max_wait. It runs after every JoinCmd (not after an admission, which calls runJoin and not join:
// no recursion) and does nothing while the lobby is on or empty.
func (h *hub) lobbyDrainIfOff() {
	if h.st.lobbyEnabled || len(h.st.lobby) == 0 || h.st.shuttingDown {
		return
	}
	h.log.Warn("lobby_off_with_waiters", "waiters", len(h.st.lobby))
	h.lobbyAdmitAll("")
}

// lobbyAdmitAll admits the waiters one by one, in order of arrival, and returns how many are members. The lobby
// is consistent between two of them (a rebuild at any point restores the ones still waiting). One lobby.list at the
// end. It counts the waiters first: a bug that held an admitted guest in the lobby again (the join was not marked
// as admitted) must not make the hub loop for ever.
func (h *hub) lobbyAdmitAll(by PeerID) int {
	n, waiting := 0, len(h.st.lobby)
	for range waiting { // exactly the ones that wait now: whatever the re-run does, the loop ends
		if h.lobbyAdmit(h.lobbyTake(0), by) {
			n++
		}
	}
	if waiting > 0 {
		h.pushLobbyList()
	}
	return n
}

// LobbyAcceptCmd is lobby.accept: a presenter-level member lets the waiter named by the envelope in. The target
// is looked up in the LOBBY (a member, or a peer that is not in this room, is room.not_in_lobby). The ack result is
// {changed}: true when the waiter is a member now, false when the re-run of the join refused it (it has been told
// by room.denied or lobby.rejected and is out of the lobby either way). 02 section 5.4 does not say when changed is
// false; see protocol.LobbyChangedResult for the reading used.
type LobbyAcceptCmd struct {
	MemberCmd
	// Target is the waiter (envelope targetPeerId).
	Target PeerID
}

func (c LobbyAcceptCmd) exec(h *hub) {
	from, i := h.lobbyTarget(&c.MemberCmd, c.Target)
	if from == nil {
		return
	}
	admitted := h.lobbyAdmit(h.lobbyTake(i), from.id)
	h.pushLobbyList()
	h.respond(&c.MemberCmd, from, protocol.LobbyChangedResult{Changed: admitted})
}

// LobbyRejectCmd is lobby.reject: the waiter is told lobby.rejected{rejected, by} and leaves the lobby; the ack
// result is {changed:true}.
type LobbyRejectCmd struct {
	MemberCmd
	// Target is the waiter (envelope targetPeerId).
	Target PeerID
}

func (c LobbyRejectCmd) exec(h *hub) {
	from, i := h.lobbyTarget(&c.MemberCmd, c.Target)
	if from == nil {
		return
	}
	h.lobbyReject(h.lobbyTake(i), protocol.LobbyRejectedByPresenter, from.id)
	h.pushLobbyList()
	h.respond(&c.MemberCmd, from, protocol.LobbyChangedResult{Changed: true})
}

// lobbyTarget is the start of lobby.accept and lobby.reject: the sender must be presenter-level (read from the
// member table), the room must not be closing, and the target must wait in this lobby. On failure it has answered
// and returns a nil sender.
func (h *hub) lobbyTarget(c *MemberCmd, id PeerID) (*peer, int) {
	from := h.sender(c)
	if from == nil || !h.needPresenter(c, from) {
		return nil, -1
	}
	if h.st.shuttingDown {
		h.refuse(c, errShuttingDown)
		return nil, -1
	}
	i := h.waiterByID(id)
	if i < 0 {
		h.refuse(c, errNotInLobby)
		return nil, -1
	}
	return from, i
}

// LobbyAcceptAllCmd is lobby.accept_all: every waiter is admitted, in order of arrival, each by the re-run of the
// join (so the ones that no longer fit are told room.denied and are out of the lobby, not left waiting). The ack
// result is {count}: how many are members now.
type LobbyAcceptAllCmd struct{ MemberCmd }

func (c LobbyAcceptAllCmd) exec(h *hub) {
	from := h.lobbyAll(&c.MemberCmd)
	if from == nil {
		return
	}
	h.respond(&c.MemberCmd, from, protocol.LobbyCountResult{Count: h.lobbyAdmitAll(from.id)})
}

// LobbyRejectAllCmd is lobby.reject_all: every waiter is told lobby.rejected{rejected, by} and leaves the lobby.
// The ack result is {count}.
type LobbyRejectAllCmd struct{ MemberCmd }

func (c LobbyRejectAllCmd) exec(h *hub) {
	from := h.lobbyAll(&c.MemberCmd)
	if from == nil {
		return
	}
	n := len(h.st.lobby)
	for len(h.st.lobby) > 0 {
		h.lobbyReject(h.lobbyTake(0), protocol.LobbyRejectedByPresenter, from.id)
	}
	if n > 0 {
		h.pushLobbyList()
	}
	h.respond(&c.MemberCmd, from, protocol.LobbyCountResult{Count: n})
}

// lobbyAll is the start of accept_all and reject_all (see lobbyTarget); the lobby may be empty.
func (h *hub) lobbyAll(c *MemberCmd) *peer {
	from := h.sender(c)
	if from == nil || !h.needPresenter(c, from) {
		return nil
	}
	if h.st.shuttingDown {
		h.refuse(c, errShuttingDown)
		return nil
	}
	return from
}

// Every command of this file is an executor.
var (
	_ executor = LobbySetCmd{}
	_ executor = LobbyAcceptCmd{}
	_ executor = LobbyRejectCmd{}
	_ executor = LobbyAcceptAllCmd{}
	_ executor = LobbyRejectAllCmd{}
)
