package room

import (
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Roles (P2-T12): who is a presenter when joining, who is the host, how the host changes.
//
// The roles of a member are guest, presenter and host (protocol.Role). The host is the one presenter-level
// member the room calls its host: h.st.hostID names it and its role is protocol.RoleHost; there is at most
// one, and a room can have none (the host left and nobody could take over, or room.host_reelection is off).
// Both the role of a member and h.st.hostID change only here and in the join commit, always followed by
// publishMembers, so that the rebuild seed carries the host a successor hub must restore.
//
// Three things change a role:
//
//   - the join (stepRole, 02 section 5.3.1 step 11): the presenter list below, then "the first presenter-level
//     member of a room that has no host is the host";
//   - the host leaving (reelectAfter, 02 section 5.3.3, binding resolution R8): the room picks the next host;
//   - the host's own request moderation.role.set (RoleSetCmd): hand the hosting over, make a member a
//     presenter, or take the presenter role back.
//
// The authorization of a role change is the role of the sender in the hub's own member table (needHost),
// never anything in the payload. A role is never derived from a display name.

// ---- the join: the presenter list ----

// stepRole is step 11 of the join: the role of the joiner, atomic with the commit because it runs in the
// same command on the hub goroutine, so that the rules below see the room exactly as the commit will.
//
// A joiner is a presenter when the first of these holds (01 section 3.8, priority order; the result is the
// same whichever matches, the order is the one of the specification):
//
//  1. its VERIFIED identity carries the presenter mark: a peer JWT with the presenter claim, an OIDC user
//     that matches auth.presenters (email, sub or "*"). The mark counts only on an identity the
//     server verified (auth.HasIdentity): a Principal that is anonymous, or one that only grants a capability, never
//     matches. The presenter service token of the connect token (ConnectIdentity.PresenterRoom) is the same
//     claim for exactly this room;
//  2. a breakout ticket with presenter=true (verified and bound to this session at step 3);
//  3. a host user (auth.SourceHostUser): the allow-list of the room was checked by the access policy
//     at step 5 (a host user whose list does not contain this room never gets here);
//  4. it is the first joiner of a room that is new, not a breakout sub-room, unless room.first_joiner_presenter
//     is off (Config.NoFirstJoinerPresenter). "New" must hold at BOTH moments: at step 5 (the verdict the
//     access policy was given: only a new room runs the host-protection check CanCreateRoom, so a joiner
//     that was not checked there must never become the host of a room it was not allowed to create) and now,
//     at step 11 (the room may have been filled meanwhile while the join was parked).
//
// Nothing is ever matched on the display name. (A resumed session keeps the peer entry, and with it the role,
// so there is no rule for it here: 02 section 3.8 priority 5.)
//
// The first-joiner rule needs jc.fresh (step 5) AND isFresh (now). A join that was parked in between (a
// password check) can therefore neither become the first presenter of a room that filled up meanwhile, nor
// of one that emptied meanwhile (it was not new when the policy looked, so it skipped the host-protection
// check). The hub runs one command at a time, so exactly one of any number of concurrent joins into a new
// room finds it empty (R4 of 01 section 3.10).
//
// A presenter-level joiner becomes the host when the room has none.
func (h *hub) stepRole(jc *joinState) *joinStop {
	jc.role, jc.becameHost = protocol.RoleGuest, false
	if !h.joinsAsPresenter(jc) {
		return nil
	}
	jc.role = protocol.RolePresenter
	if h.st.hostID == "" {
		jc.role, jc.becameHost = protocol.RoleHost, true
	}
	return nil
}

// joinsAsPresenter applies the presenter list.
func (h *hub) joinsAsPresenter(jc *joinState) bool {
	pl := jc.principal
	switch {
	case pl.Presenter && auth.HasIdentity(pl): // 1: peer JWT claim, OIDC auth.presenters
		return true
	case jc.cmd.Identity.PresenterRoom != "" && jc.cmd.Identity.PresenterRoom == string(h.id): // 1: presenter service token, this room only
		return true
	case jc.ticket != nil && jc.ticket.Presenter: // 2
		return true
	case pl.Source == auth.SourceHostUser: // 3
		return true
	case !h.cfg.NoFirstJoinerPresenter && jc.fresh && h.isFresh(): // 4
		return true
	}
	return false
}

// ---- the host leaves: re-election ----

// reelectAfter is the part of afterMemberLeft that belongs to the roles: when the HOST has left (wasHost),
// the room elects its next host (R8, 02 section 5.3.3):
//
//  1. the oldest remaining authenticated presenter-level member,
//  2. else the oldest authenticated member,
//  3. else the oldest member
//
// ("oldest" = joined first, ties by peer id). Without a candidate the room has no host (hostId empty on
// the hub; there is no wire frame for "no host", room.updated cannot carry an empty id) until a presenter-level
// member joins. With room.host_reelection off (Config.NoHostReelection) the room is left without a host
// whatever is in it.
//
// WHEN it runs is the rule "after the grace, never during it": reelectAfter is called by dropMember, the one
// path that ends a membership, and a host whose connection was lost is NOT removed: it stays a member, with
// connection "reconnecting", and stays the host. The membership ends when the grace expires or the session
// ends (P2-T14 calls dropMember then), and only then does this run. Nothing in this file looks at the
// connection state, on purpose: the election is never anticipated and never reconsidered.
//
// The members learn it from room.peer.updated{role:"host"} for the new host, then room.updated{hostId}
// (a server-initiated change: no actor), in this order, after the room.peer.left of the old host that
// dropMember has already sent. The new host is told as well (it is a member like the others).
func (h *hub) reelectAfter(gone *peer, wasHost bool, reason protocol.LeaveReason) {
	if !wasHost || h.cfg.NoHostReelection || h.st.shuttingDown {
		return
	}
	next := h.electHost()
	if next != nil && h.boKeepHostSeat(next, reason) {
		next = nil // a presenter that moved to a breakout room keeps its seat: no guest takes it meanwhile (breakout.go)
	}
	if next == nil {
		h.log.Debug("host_not_reelected", "reason", string(reason), "gone", string(gone.id))
		return
	}
	pushes, err := h.hostPushes(nil, next, nil)
	if err != nil {
		h.log.Error("host_reelection_encode", "err", err)
		return
	}
	was := next.role.PresenterLevel()
	h.setHost(next, nil)
	h.log.Debug("host_reelected", "reason", string(reason), "gone", string(gone.id), "host", string(next.id))
	for _, push := range pushes {
		push()
	}
	h.afterPromotion(next, was)
}

// electHost picks the next host among the current members (nil: nobody).
func (h *hub) electHost() *peer {
	rank := func(p *peer) int {
		switch {
		case p.authenticated && p.role.PresenterLevel():
			return 0
		case p.authenticated:
			return 1
		}
		return 2
	}
	var best *peer
	for _, p := range h.sortedPeers() { // oldest first: the first of the lowest rank is the oldest of it
		if best == nil || rank(p) < rank(best) {
			best = p
		}
	}
	return best
}

// setHost makes next the host. old, when non-nil, is the host that hands over: it becomes a presenter. The
// member snapshot and the rebuild seed are republished.
func (h *hub) setHost(next, old *peer) {
	if old != nil {
		old.role = protocol.RolePresenter
	}
	next.role = protocol.RoleHost
	h.st.hostID = next.id
	h.publishMembers()
}

// hostPushes encodes, BEFORE anything changes, the frames that tell the room about a new host and returns
// the functions that queue them, in order: room.peer.updated{role:"presenter"} for the old host (when there
// is one), room.peer.updated{role:"host"} for the new one, room.updated{hostId} (by, byName: the actor of a
// hand-over; empty for an election). Each frame goes to every member, the actor included.
func (h *hub) hostPushes(old, next, by *peer) ([]func(), error) {
	var frames [][]byte
	add := func(typ protocol.MessageType, payload any) error {
		b, err := h.encode(typ, payload)
		if err != nil {
			return err
		}
		frames = append(frames, b)
		return nil
	}
	presenter, host := protocol.RolePresenter, protocol.RoleHost
	if old != nil {
		if err := add("room.peer.updated", protocol.RoomPeerUpdated{PeerID: string(old.id), Changes: protocol.PeerChanges{Role: &presenter}}); err != nil {
			return nil, err
		}
	}
	if err := add("room.peer.updated", protocol.RoomPeerUpdated{PeerID: string(next.id), Changes: protocol.PeerChanges{Role: &host}}); err != nil {
		return nil, err
	}
	id := string(next.id)
	upd := protocol.RoomUpdated{HostID: &id}
	if by != nil {
		upd.By, upd.ByName = string(by.id), by.name
	}
	if err := add("room.updated", upd); err != nil {
		return nil, err
	}
	out := make([]func(), len(frames))
	for i, f := range frames {
		out[i] = func() { h.broadcast(OutboundFrame{Bytes: f}, "") }
	}
	return out, nil
}

// afterPromotion tells a member who has just become presenter-level what only presenters see: the
// lobby. wasPresenterLevel is its level before the change.
func (h *hub) afterPromotion(p *peer, wasPresenterLevel bool) {
	if !wasPresenterLevel && p.role.PresenterLevel() && len(h.st.lobby) > 0 {
		h.pushLobbyList() // the full list, to every presenter-level member: idempotent for those who have it
	}
}

// ---- moderation.role.set ----

// RoleSetCmd is moderation.role.set: the host changes the role of a member (a request; no result: the ack
// follows the pushes). The target is in the envelope (targetPeerId) and MAY be the sender.
//
//   - role "host" to another member: the hosting is handed over; the old host becomes a presenter. To the sender
//     itself it changes nothing (a success without a push).
//   - role "presenter" or "guest" to another member: the member gets that role. A member that has it already
//     is a success without a push.
//   - the host cannot give its own role up: "presenter" or "guest" for itself is auth.forbidden (the room
//     would be left without a host, and nobody could set a role again): the hosting is handed over with
//     role "host" to somebody else.
//
// A sender that is not the host gets auth.forbidden, read from the member table. A target that is not a member
// of this room (a waiter of the lobby included) is peer.not_found.
//
// What is pushed, before the ack: room.peer.updated{role} for every member whose role changed, and
// room.updated{hostId, by, byName} when the host changed, to every member including the sender. The role
// in the apiToken a member holds is not refreshed by this: it follows at its next session.token.refresh.
type RoleSetCmd struct {
	MemberCmd
	// Target is the member whose role changes (envelope targetPeerId).
	Target PeerID
	// Role is the new role.
	Role protocol.Role
}

var (
	errRoleSelf = &protocol.ErrorBody{
		Code: protocol.CodeAuthForbidden, Field: "/payload/role",
		Message: "the host cannot give up its own role: hand the hosting over with role host",
	}
	errRoleInvalid = &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Field: "/payload/role", Message: "invalid role"}
)

func (c RoleSetCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil || !h.needHost(&c.MemberCmd, from) {
		return
	}
	if !c.Role.Valid() {
		h.refuse(&c.MemberCmd, errRoleInvalid)
		return
	}
	to := h.peerByID(c.Target) // not h.target: the target may be the sender
	if to == nil {
		h.refuse(&c.MemberCmd, errNoTarget)
		return
	}
	switch {
	case to == from && c.Role == protocol.RoleHost, to.role == c.Role:
		h.respond(&c.MemberCmd, from, nil) // nothing changes
	case to == from:
		h.refuse(&c.MemberCmd, errRoleSelf)
	case c.Role == protocol.RoleHost:
		c.handOver(h, from, to)
	default:
		c.setRole(h, from, to)
	}
}

// handOver is the transfer of the hosting from the sender to to.
func (c RoleSetCmd) handOver(h *hub, from, to *peer) {
	pushes, err := h.hostPushes(from, to, from)
	if err != nil {
		h.log.Error("role_set_encode", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	was := to.role.PresenterLevel()
	h.setHost(to, from)
	pushes = append(pushes, func() { h.afterPromotion(to, was) })
	h.respond(&c.MemberCmd, from, nil, pushes...)
}

// setRole gives to the role presenter or guest (never host: handOver).
func (c RoleSetCmd) setRole(h *hub, from, to *peer) {
	role := c.Role
	if to.role == protocol.RoleHost { // unreachable: the host is the sender, and a self target is refused above
		h.log.Error("role_set_host_target", "target", string(to.id))
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	push, err := h.encode("room.peer.updated", protocol.RoomPeerUpdated{PeerID: string(to.id), Changes: protocol.PeerChanges{Role: &role}})
	if err != nil {
		h.log.Error("role_set_encode", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	was := to.role.PresenterLevel()
	to.role = role
	h.publishMembers()
	h.respond(&c.MemberCmd, from, nil,
		func() { h.broadcast(OutboundFrame{Bytes: push}, "") },
		func() { h.afterPromotion(to, was) },
	)
}

var _ executor = RoleSetCmd{}
