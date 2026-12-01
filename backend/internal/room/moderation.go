package room

import (
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Moderation (P2-T15, 02 section 5.6): the actions of a presenter-level member on the others, the
// removal of members (kick, ban, eject_all) and the recording notice of the room. The ban list is
// in bans.go. Every command is a member command (member.go): the role of the sender is read from the
// member table of the hub, never from the payload.
//
// Who may do what to whom (02 section 5.6 "Rules"):
//
//   - every request here is presenter-level (needPresenter); the router checks the same, the hub is the authority;
//   - nobody targets themselves (peer.self_target, h.target); a waiter of the lobby is not a member and so
//     never a target (peer.not_found);
//   - the host can target anyone; a presenter cannot target the host (auth.forbidden). The spec words that rule for
//     kick, ban and mute; it is applied to the whole family (hide, stop_screen, noise_suppression too), because
//     the reason is the same and a partial list would be an accident. Where there is no single target (a
//     mute-all, an eject_all) a presenter's request SPARES the host instead of failing: the host is not in
//     "affected". DECISION TO CONFIRM (1): the spec says "every member except the sender" for eject_all, read
//     literally a presenter could evict the host, which would void the rule above.
//
// The removal. A kick, a ban or an eject_all removes the membership IN THE SAME COMMAND (dropMember: one
// PeerLeft, one room.peer.left to the others, the re-election, the cleanups of afterMemberLeft), after
// queueing session.kicked on the connection of the target, and then asks the connection to close with 4004
// (kick, eject_all) or 4005 (ban). There is no timer on the hub for the "flush of at most 1 s" of R9: the
// close of a connection IS the flush (signaling/conn.go: PeerConn.Close schedules the close frame BEHIND the
// frames already queued and gives the queue at most CloseFlush = 1 s to drain, and it never blocks), so
// the one rule the hub has to keep is the order: session.kicked is queued first, Close comes after
// (modEvict). A second timer would only be a second way to get it wrong, and a timer that fires after the
// room is gone is a goroutine to account for. The connection layer ends the session on 4004/4005 at once
// (D-11): the resume token dies with it.
//
// Where a P2 neighbour hooks in (each is one function of this file, empty or one line):
//
//   - modClose: the end of the session of a removed member: hub.endSession (grace.go, S3), whose contract is that
//     the session cannot be resumed afterwards, whatever the state of the connection (live, already closing with
//     4008, dead and not yet known to the hub, in its resume grace);
//   - modRevokeBreakoutTickets and modEjectFamily: the breakout task (P2-T19, S7), see breakout.go;
//   - modEjectWaiters: P2-T16 owns the lobby; here the waiters get the same session.kicked + 4004 as the
//     members (the room is being emptied: nobody is left to admit them), and the list the presenters see is
//     emptied.

// ---- state of the feature ----

// modState is the moderation state of the room: the ban list and the recording notice. It lives in
// roomState (nil until first used) and in the rebuild seed. Both parts are IMMUTABLE once stored: a change
// builds a new value, so the seed shares them by reference and a successor hub starts from exactly what
// the last good state had.
type modState struct {
	bans     []banEntry
	notice   *protocol.RecordingNotice
	noticeBy PeerID // the member who set the notice: it ends with them
}

// modSeed is what a rebuilt hub restores.
type modSeed struct {
	bans     []banEntry
	notice   *protocol.RecordingNotice
	noticeBy PeerID
}

// seed returns the rebuild seed (nil when there is nothing to carry). Nil-safe.
func (m *modState) seed() *modSeed {
	if m == nil || (len(m.bans) == 0 && m.notice == nil) {
		return nil
	}
	return &modSeed{bans: m.bans, notice: m.notice, noticeBy: m.noticeBy}
}

// restoreMod is the one line of newHub: a successor hub takes the moderation state of its predecessor.
func (h *hub) restoreMod(s *modSeed) {
	if s == nil {
		return
	}
	h.st.mod = &modState{bans: s.bans, notice: s.notice, noticeBy: s.noticeBy}
}

// modS is the moderation state, created on first use.
func (h *hub) modS() *modState {
	if h.st.mod == nil {
		h.st.mod = &modState{}
	}
	return h.st.mod
}

// ---- the actions without a state: mute, hide, stop_screen, noise_suppression ----

// modActionTypes are the types ModActionCmd accepts.
var modActionTypes = map[protocol.MessageType]bool{
	"moderation.mute": true, "moderation.hide": true, "moderation.stop_screen": true, "moderation.noise_suppression": true,
}

// ModActionCmd is moderation.mute, hide, stop_screen or noise_suppression (a request). The server enforces
// nothing about the media (they are P2P): it checks who may ask, and delivers the copy to the target, or to every
// member except the sender and, for a presenter, except the host when there is no target. The copy is a relay
// (h.relayTo: the grace buffer of P2-T14 holds it for a member whose connection is lost) with senderId = the
// moderator, encoded from the payload the router decoded. The ack carries ModerationResult{affected}: the
// members whose copy was queued, in join order.
type ModActionCmd struct {
	MemberCmd
	// Type is one of the four types of modActionTypes.
	Type protocol.MessageType
	// Target is the member to act on; "" means every member except the sender (and, for a presenter, the host).
	Target PeerID
	// Payload is the decoded payload (a pointer to its struct). The hub only reads it.
	Payload protocol.Payload
}

func (c ModActionCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil || !h.needPresenter(&c.MemberCmd, from) {
		return
	}
	if !modActionTypes[c.Type] {
		h.log.Error("moderation_type", "type", string(c.Type))
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	var to []*peer
	if c.Target == "" {
		to = h.modEveryoneBut(from)
	} else {
		p := h.target(&c.MemberCmd, from, c.Target)
		if p == nil || !h.modMayTarget(&c.MemberCmd, from, p) {
			return
		}
		to = []*peer{p}
	}
	frames := make([][]byte, len(to))
	for i, p := range to { // encode everything first: a failure leaves nothing half delivered
		b, err := h.encodeRelay(from, c.Type, c.ID, p.id, c.Payload)
		if err != nil {
			h.log.Error("moderation_encode", "type", string(c.Type), "err", err)
			h.refuse(&c.MemberCmd, errInternal)
			return
		}
		frames[i] = b
	}
	affected := make([]string, 0, len(to))
	for i, p := range to {
		if h.relayTo(p, OutboundFrame{Bytes: frames[i]}) {
			affected = append(affected, string(p.id))
		}
	}
	h.log.Info("moderation", "action", string(c.Type), "actor", string(from.id), "targets", len(to), "affected", len(affected),
		"target", modTargetLog(c.Target))
	h.respond(&c.MemberCmd, from, protocol.ModerationResult{Affected: affected})
}

func modTargetLog(t PeerID) string {
	if t == "" {
		return "all"
	}
	return string(t)
}

// modMayTarget refuses (auth.forbidden) a presenter that targets the host. It has answered when it returns false.
func (h *hub) modMayTarget(c *MemberCmd, from, to *peer) bool {
	if to.role == protocol.RoleHost && from.role != protocol.RoleHost {
		h.refuse(c, errForbidden)
		return false
	}
	return true
}

// modEveryoneBut lists the members a request without a target reaches, oldest first: every member except the
// sender, and except the host when the sender is not the host.
func (h *hub) modEveryoneBut(from *peer) []*peer {
	var out []*peer
	for _, p := range h.sortedPeers() {
		if p == from || (p.role == protocol.RoleHost && from.role != protocol.RoleHost) {
			continue
		}
		out = append(out, p)
	}
	return out
}

// ---- kick, ban, eject_all ----

// KickCmd is moderation.kick (a request): the target is removed at once (room.peer.left{kicked} to the others),
// is sent session.kicked{kind:"kick"} and its connection is closed with 4004. ack.result = {affected:[target]}.
type KickCmd struct {
	MemberCmd
	// Target is the member to remove (envelope targetPeerId, required).
	Target PeerID
	// Reason is the optional reason (at most 200 code points), shown to the target.
	Reason string
}

func (c KickCmd) exec(h *hub) { h.modRemoveOne(&c.MemberCmd, c.Target, c.Reason, false) }

// BanCmd is moderation.ban (a request): a kick that also bans the clientUuid and the verified identity of the
// target (bans.go), recorded BEFORE the removal. The target gets session.kicked{kind:"ban", banned:true} and
// 4005 and the others room.peer.left{banned}. A presenter-level target cannot be banned: the request falls
// back to a kick (session.kicked{kind:"kick", banned:false}, 4004, room.peer.left{kicked}) and the ack says
// banned:false. DECISION TO CONFIRM (2): the kind of that session.kicked is "kick", the truth about what happened;
// the protocol would also accept {kind:"ban", banned:false}, but the client would then show a ban notice for a
// removal that bans nobody.
type BanCmd struct {
	MemberCmd
	// Target is the member to ban (envelope targetPeerId, required).
	Target PeerID
	// Reason is the optional reason (at most 200 code points), shown to the target.
	Reason string
}

func (c BanCmd) exec(h *hub) { h.modRemoveOne(&c.MemberCmd, c.Target, c.Reason, true) }

// modRemoveOne is the kick and the ban of one member.
func (h *hub) modRemoveOne(m *MemberCmd, target PeerID, reason string, wantBan bool) {
	from := h.sender(m)
	if from == nil || !h.needPresenter(m, from) {
		return
	}
	to := h.target(m, from, target)
	if to == nil || !h.modMayTarget(m, from, to) {
		return
	}
	// a presenter-level target, a disabled ban (room.ban_enabled) and a full list all fall back to a kick
	banned := wantBan && !to.role.PresenterLevel() && h.banAdmits(to)
	kind, leave, code := protocol.KickKindKick, protocol.LeaveKicked, protocol.CloseKicked
	if banned {
		kind, leave, code = protocol.KickKindBan, protocol.LeaveBanned, protocol.CloseBanned
	}
	kicked, err := h.encode("session.kicked", protocol.SessionKicked{
		Kind: kind, By: string(from.id), ByName: from.name, Reason: reason, Banned: banned,
	})
	if err != nil {
		h.log.Error("kicked_encode", "err", err)
		h.refuse(m, errInternal)
		return
	}
	if banned {
		h.banRecord(to) // BEFORE the removal: a join that races with this command finds the ban
	}
	h.log.Info("moderation", "action", string(kind), "actor", string(from.id), "target", string(to.id), "banned", banned)
	h.modEvict(to, kicked, leave, code)
	h.respond(m, from, protocol.ModerationResult{Affected: []string{string(to.id)}, Banned: banned})
}

// EjectAllCmd is moderation.eject_all (a request): every member except the sender (and, for a presenter, the
// host) is removed at once, each with session.kicked{kind:"eject_all"} and 4004; the others, the sender
// included, get one room.peer.left{ejected} per member. The waiters of the lobby are sent the same
// session.kicked and closed (modEjectWaiters). The sender stays. ack.result = {affected}: the members.
type EjectAllCmd struct {
	MemberCmd
	// Reason is the optional reason (at most 200 code points), shown to everybody removed.
	Reason string
}

func (c EjectAllCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil || !h.needPresenter(&c.MemberCmd, from) {
		return
	}
	kicked, err := h.encode("session.kicked", protocol.SessionKicked{
		Kind: protocol.KickKindEjectAll, By: string(from.id), ByName: from.name, Reason: c.Reason,
	})
	if err != nil {
		h.log.Error("kicked_encode", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	affected := []string{}
	for _, p := range h.modEveryoneBut(from) {
		affected = append(affected, string(p.id))
		h.modEvict(p, kicked, protocol.LeaveEjected, protocol.CloseKicked)
	}
	waiters := h.modEjectWaiters(kicked)
	h.modEjectFamily(from, c.Reason)
	h.log.Info("moderation", "action", "eject_all", "actor", string(from.id), "members", len(affected), "waiters", waiters)
	h.respond(&c.MemberCmd, from, protocol.ModerationResult{Affected: affected})
}

// modEvict removes p from the room and ends its session: session.kicked first (on the queue of its connection,
// unless the member is in its grace and has none), then the membership (dropMember), then the close. The order
// of the first and the last is the flush of R9: see the top of this file.
func (h *hub) modEvict(p *peer, kicked []byte, leave protocol.LeaveReason, code protocol.CloseCode) {
	gone := *p // dropMember deletes the entry; the copy keeps the connection to close
	if gone.connection != protocol.ConnReconnecting {
		h.sendTo(&gone, OutboundFrame{Bytes: kicked})
	}
	h.modRevokeBreakoutTickets(&gone)
	h.dropMember(gone.id, leave)
	h.modClose(&gone, code)
}

// modClose is the ONE place where this file ends the session of a member it has removed (S3): hub.endSession
// (grace.go), with the code the client gets. Its contract holds here: the session is ended (the resume token dies
// with it) ALWAYS, also when the connection was already closed with another code (a refused Send of session.kicked
// closes with 4008 first and the first code wins on the wire, so the client may see 4008, but the session is not given
// a grace) and when the member is in its resume grace (the grace buffer ends the session: a resume is answered
// session.resume_expired).
func (h *hub) modClose(p *peer, code protocol.CloseCode) {
	h.endSession(p, code, code.Name())
}

// modRevokeBreakoutTickets: the tickets the removed member holds are revoked, so that a kick cannot be undone by a
// rejoin through a ticket (breakout.go, P2-T19).
func (h *hub) modRevokeBreakoutTickets(p *peer) { h.boRevokeTickets(p.clientUUID) }

// modEjectFamily: an eject_all in the main room during a breakout session also ejects the members of the child
// rooms (breakout.go, P2-T19). by is the presenter that ejects, reason the reason it gave.
func (h *hub) modEjectFamily(by *peer, reason string) { h.boEjectFamily(by, reason) }

// modEjectWaiters sends session.kicked to every waiter of the lobby, closes their connections with 4004 and
// empties the lobby (the presenters are sent the empty list). It returns how many were closed. P2-T16 owns the
// lobby: this is the only place of this file that writes h.st.lobby.
func (h *hub) modEjectWaiters(kicked []byte) int {
	n := len(h.st.lobby)
	if n == 0 {
		return 0
	}
	for i := range h.st.lobby {
		w := &h.st.lobby[i]
		h.sendFrame(w.conn, OutboundFrame{Bytes: kicked})
		h.endConn(w.conn, protocol.CloseKicked, protocol.CloseKicked.Name()) // as for a member: not resumable, in grace too
		h.lobbyRelease(*w)                                                   // lobby.go (P2-T16): the session pointer no longer says "waiting"
	}
	h.st.lobby, h.st.lobbyWaiting = nil, 0
	h.publishMembers()
	h.lobbyRearm() // lobby.go (P2-T16): nobody waits, so no timer of lobby.max_wait
	h.pushLobbyList()
	return n
}

// ---- the recording notice ----

// RecordingNoticeCmd is moderation.recording_notice (a request): a presenter-level member says that the meeting is
// recorded (or that it no longer is). The notice is room state: it is pushed to every member, the sender
// included (senderId = the moderator), and is part of room.joined for those who come later; it ends with the
// member who set it, or the oldest presenter-level member still recording (modAfterLeft). A notice with active:false clears it. The text is kept only for an active
// notice. The ack has no result.
type RecordingNoticeCmd struct {
	MemberCmd
	Notice protocol.RecordingNotice
}

func (c RecordingNoticeCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil || !h.needPresenter(&c.MemberCmd, from) {
		return
	}
	n := c.Notice
	if !n.Active {
		n = protocol.RecordingNotice{}
	}
	frame, err := h.encodeRelay(from, "moderation.recording_notice", c.ID, "", &n)
	if err != nil {
		h.log.Error("recording_notice_encode", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	h.modSetNotice(n, from.id)
	h.log.Info("moderation", "action", "recording_notice", "actor", string(from.id), "active", n.Active)
	h.respond(&c.MemberCmd, from, nil, func() { h.broadcast(OutboundFrame{Bytes: frame}, "") })
}

// modSetNotice stores the notice (nil for an inactive one) and republishes the rebuild seed.
func (h *hub) modSetNotice(n protocol.RecordingNotice, by PeerID) {
	m := h.modS()
	if n.Active {
		v := n
		m.notice, m.noticeBy = &v, by
	} else {
		m.notice, m.noticeBy = nil, ""
	}
	h.publishMembers()
}

// modRecordingNotice is the notice for room.joined (a copy; nil when there is none).
func (h *hub) modRecordingNotice() *protocol.RecordingNotice {
	if h.st.mod == nil || h.st.mod.notice == nil {
		return nil
	}
	v := *h.st.mod.notice
	return &v
}

// modAfterLeft is the part of afterMemberLeft that belongs to the moderation: the recording notice follows
// the member who set it. When that member leaves, the notice passes to the oldest presenter-level member that is
// still recording (peer.media.rec, kept by peer.status; ties by id) without a push, because the banner stays up;
// only when nobody is left recording is it cleared, with a server-originated moderation.recording_notice{active:false}
// (no senderId: there is no moderator behind it). The notice does not move when the owner merely stops recording
// (peer.status{rec:false}): relay.go does not call into this file; the owner keeps the notice until it leaves or
// somebody clears it.
func (h *hub) modAfterLeft(gone *peer) {
	m := h.st.mod
	if m == nil || m.notice == nil || m.noticeBy != gone.id {
		return
	}
	for _, p := range h.sortedPeers() { // oldest first
		if p.role.PresenterLevel() && p.media.Rec {
			m.noticeBy = p.id
			h.publishMembers()
			return
		}
	}
	h.modSetNotice(protocol.RecordingNotice{}, "") // the state first: whatever happens below, the notice is gone
	frame, err := h.encode("moderation.recording_notice", protocol.RecordingNotice{})
	if err != nil {
		h.log.Error("recording_notice_encode", "err", err)
		return
	}
	h.broadcast(OutboundFrame{Bytes: frame}, "")
}

var (
	_ executor = ModActionCmd{}
	_ executor = KickCmd{}
	_ executor = BanCmd{}
	_ executor = EjectAllCmd{}
	_ executor = RecordingNoticeCmd{}
)
