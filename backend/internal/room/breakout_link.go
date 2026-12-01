package room

import (
	"errors"
	"log/slog"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The talk between the hubs of a breakout family (see the head of breakout.go): the outbox with its retry timer, and the
// commands that cross from a child to its parent and back. Every command here is an executor with unexported fields; none of
// them is ever logged with its content (tickets travel in boDeliverCmd).

// ---- the outbox ----

// boOut is a command waiting for room in the queue of another hub.
type boOut struct {
	to    RoomID
	key   string // a newer command with the same destination and key replaces this one (it moves to the tail)
	cmd   Command
	tries int
}

type boOutcome int

const (
	boSent boOutcome = iota
	boBusy
	boGone
)

// boSend queues cmd for the hub `to` and tries to deliver it at once. A command with a key replaces the pending one of the
// same destination and key (the newest full state wins) and goes to the tail, so the order of one destination is kept.
func (h *hub) boSend(to RoomID, key string, cmd Command) {
	b := h.boS()
	if key != "" {
		keep := b.out[:0]
		for _, o := range b.out {
			if o.to != to || o.key != key {
				keep = append(keep, o)
			}
		}
		b.out = keep
	}
	b.out = append(b.out, &boOut{to: to, key: key, cmd: cmd})
	if !b.hold {
		h.boPump()
	}
}

func (h *hub) boTry(o *boOut) boOutcome {
	if h.mgr == nil || o.to == h.id {
		return boGone
	}
	dst, ok := h.mgr.Get(o.to)
	if !ok {
		return boGone
	}
	err := dst.TrySubmit(o.cmd)
	switch {
	case err == nil:
		return boSent
	case errors.Is(err, ErrHubBusy), errors.Is(err, ErrHubClosed):
		// a closed hub that the manager still lists is a hub being rebuilt: its successor takes the queue
		return boBusy
	}
	return boGone
}

// boPump delivers what the outbox holds, one FIFO per destination, and arms the retry timer for what is still refused.
func (h *hub) boPump() {
	b := h.st.bo
	if b == nil || b.hold {
		return
	}
	blocked := map[RoomID]bool{}
	keep := make([]*boOut, 0, len(b.out))
	fast := false
	for _, o := range b.out {
		if blocked[o.to] {
			keep = append(keep, o)
			continue
		}
		switch h.boTry(o) {
		case boSent:
		case boGone:
			if ch := b.child; ch != nil && o.to == ch.parent {
				h.boOrphaned()
			}
		case boBusy:
			o.tries++
			blocked[o.to] = true
			if o.tries >= boRetryMax {
				h.log.Warn("breakout_send_dropped", "to", string(o.to), "type", cmdName(o.cmd))
				continue
			}
			keep = append(keep, o)
			fast = fast || o.tries <= boRetryFastN
		}
	}
	b.out = keep
	switch {
	case len(keep) == 0:
		h.cancelTimer(timerBoRetry)
	case fast:
		h.schedule(timerBoRetry, boRetryFast)
	default:
		h.schedule(timerBoRetry, boRetrySlow)
	}
}

func cmdName(c Command) string {
	switch c.(type) {
	case *boSnapCmd:
		return "snapshot"
	case *boDeliverCmd:
		return "deliver"
	case *boReplyCmd:
		return "reply"
	case ChildEvent:
		return "child_event"
	}
	return "command"
}

// ---- child to parent: the report ----

// ChildEventKind is the cause of a ChildEvent.
type ChildEventKind int

// Causes of a ChildEvent. A help request is a request with an answer: it travels as a boForwardCmd.
const (
	ChildPeerJoined ChildEventKind = iota + 1
	ChildPeerLeft
	ChildPeerUpdated
	ChildEmpty
)

// ChildEvent is what a sub-hub tells its parent when its members change: the FULL list of its members (so a lost or late
// event heals with the next one) numbered by seq; the parent ignores a number it has seen.
type ChildEvent struct {
	kind    ChildEventKind
	child   RoomID
	seq     uint64
	members []boMember
}

func (ChildEvent) isCommand() {}

// String keeps the members out of any rendering.
func (e ChildEvent) String() string { return "room.ChildEvent{child=" + string(e.child) + "}" }

// GoString implements fmt.GoStringer.
func (e ChildEvent) GoString() string { return e.String() }

// LogValue implements slog.LogValuer.
func (e ChildEvent) LogValue() slog.Value { return slog.StringValue(e.String()) }

func (e ChildEvent) exec(h *hub) { h.boApplyReport(e) }

// boMembersChanged is called by publishMembers: a sub-hub reports to its parent, a main hub with a session marks its state
// dirty. It never sends a frame to a client.
func (h *hub) boMembersChanged() {
	b := h.st.bo
	switch {
	case b == nil:
	case b.child != nil:
		h.boReportIfChanged(b.child)
	case b.session != nil:
		h.boMainChanged(b.session)
	}
}

func (h *hub) boReportIfChanged(c *boChild) {
	cur := h.boLocalMembers()
	if boSameMembers(cur, c.reported) {
		return
	}
	kind := ChildPeerUpdated
	switch {
	case len(cur) == 0:
		kind = ChildEmpty
	case len(cur) > len(c.reported):
		kind = ChildPeerJoined
	case len(cur) < len(c.reported):
		kind = ChildPeerLeft
	}
	c.reported = cur
	c.seq++
	h.boSend(c.parent, "report", ChildEvent{kind: kind, child: h.id, seq: c.seq, members: cur})
}

// boApplyReport is the parent's side of a report.
func (h *hub) boApplyReport(e ChildEvent) {
	s := h.boSession()
	if s == nil {
		return
	}
	var r *boRoom
	for _, x := range s.rooms {
		if x.id == e.child {
			r = x
		}
	}
	if r == nil || r.gone || e.seq <= r.seq {
		return
	}
	r.seq = e.seq
	r.members = append([]boMember(nil), e.members...)
	h.log.Debug("breakout_report", "kind", int(e.kind), "members", len(r.members))
	h.boSettleHelp(s)
	for _, m := range r.members {
		if s.open {
			boMarkArrived(s, r, m)
		} else {
			h.boSendHome(s, r, m)
		}
	}
	if !s.open && len(r.members) == 0 && !boExpects(s, r.index) {
		h.boCloseChild(s, r)
	}
	h.boEvaluate()
	h.boNotify("")
	h.publishMembers() // the sub-room members count for the main room, and the seed
}

// boExpects: a ticket for the sub-room idx is still alive and its member was not seen there, so a member is on its way.
func boExpects(s *boSession, idx int) bool {
	for _, t := range s.tickets {
		if t.room == idx && !t.arrived {
			return true
		}
	}
	return false
}

// boMarkArrived notes that the member m of a report was seen in the room r, on the ticket that took it there.
func boMarkArrived(s *boSession, r *boRoom, m boMember) {
	if jti, ok := s.byUUID[m.uuid]; ok {
		if t := s.tickets[jti]; t.room == r.index && !t.arrived {
			t.arrived = true
			s.tickets[jti] = t
		}
	}
}

// boSendHome orders back to the main room a member that arrived in a sub-room after its session closed (on a ticket that the close
// kept, see boClose): its way back is a ticket for the main room, as for everybody that was in a sub-room at the close.
func (h *hub) boSendHome(s *boSession, r *boRoom, m boMember) {
	jti, ok := s.byUUID[m.uuid]
	if !ok || s.tickets[jti].room != r.index || s.tickets[jti].arrived {
		return
	}
	iss, e := h.boIssue(s, m, -1)
	if e != nil {
		return
	}
	h.boDeliverPeer(m.id, r.index, "breakout.move", iss.order(-1, s.closeMove), true)
	h.boSave()
}

// boMainChanged marks the state dirty when the members of the main room changed (publishMembers): it only schedules, the
// frame goes out at a safe moment (boAfterCommit, boAfterLeft) or when the throttle timer fires.
func (h *hub) boMainChanged(s *boSession) {
	cur := h.boLocalMembers()
	if boSameMembers(cur, s.mainMembers) {
		return
	}
	s.mainMembers = cur
	s.pending = true
	h.schedule(timerBoFlush, max(s.lastPush.Add(boThrottle).Sub(h.clock.Now()), 0))
	h.boEvaluate()
}

// ---- the state push ----

// boNotify pushes the state of the session to every room: at once for a lifecycle reason, else throttled to one push per 100 ms
// (leading edge now, the rest on the timer).
func (h *hub) boNotify(reason protocol.BreakoutStateReason) {
	s := h.boSession()
	if s == nil {
		return
	}
	now := h.clock.Now()
	if reason == "" && !s.lastPush.IsZero() && now.Before(s.lastPush.Add(boThrottle)) {
		s.pending = true
		h.schedule(timerBoFlush, s.lastPush.Add(boThrottle).Sub(now))
		return
	}
	h.boPush(reason)
}

func (h *hub) boFlush() {
	if s := h.boSession(); s != nil && s.pending {
		h.boPush("")
	}
}

func (h *hub) boPush(reason protocol.BreakoutStateReason) {
	s := h.boSession()
	s.pending = false
	h.cancelTimer(timerBoFlush)
	s.lastPush = h.clock.Now()
	snap := h.boSnapshotNext()
	h.boBroadcastState(snap, -1, reason)
	key := "snap"
	if reason != "" {
		key = "" // a state that carries a reason is never replaced by a later one
	}
	for _, r := range s.rooms {
		if !r.gone {
			h.boSend(r.id, key, &boSnapCmd{snap: snap, reason: reason})
		}
	}
	h.boSave()
}

// boSnapCmd gives a sub-hub the state of the session; it sends it to its members.
type boSnapCmd struct {
	snap   *boSnapshot
	reason protocol.BreakoutStateReason
}

func (*boSnapCmd) isCommand() {}

func (c *boSnapCmd) exec(h *hub) {
	ch := h.boChildOf()
	if ch == nil || (ch.snap != nil && c.snap.ver < ch.snap.ver) {
		return
	}
	wasOpen := ch.snap != nil && ch.snap.open
	ch.snap = c.snap
	h.boSave()
	if c.snap.open || wasOpen || c.reason != "" {
		h.boBroadcastState(c.snap, ch.index, c.reason)
	}
}

// ---- parent to child: frames, revocations, the limit, the close ----

// boDeliverCmd has a sub-hub send a frame to some of its members: the peers named, the presenter-level ones, or everybody. The
// payload may hold a ticket: the command is never rendered.
type boDeliverCmd struct {
	peers    []PeerID
	managers bool
	typ      protocol.MessageType
	payload  any
	relay    bool // kept for a member in its grace (relayTo)
}

func (*boDeliverCmd) isCommand() {}

// String, GoString and LogValue keep the payload (a ticket) out of any rendering.
func (c *boDeliverCmd) String() string { return "room.boDeliverCmd{" + string(c.typ) + "}" }

// GoString implements fmt.GoStringer.
func (c *boDeliverCmd) GoString() string { return c.String() }

// LogValue implements slog.LogValuer.
func (c *boDeliverCmd) LogValue() slog.Value { return slog.StringValue(c.String()) }

func (c *boDeliverCmd) exec(h *hub) {
	b, err := h.encode(c.typ, c.payload)
	if err != nil {
		h.log.Error("breakout_deliver_encode", "type", string(c.typ), "err", err)
		return
	}
	h.boSendFrame(c, OutboundFrame{Bytes: b})
}

func (c *boDeliverCmd) targets(h *hub) []*peer {
	if len(c.peers) > 0 {
		var out []*peer
		for _, id := range sortedIDs(c.peers) {
			if p := h.st.peers[id]; p != nil {
				out = append(out, p)
			}
		}
		return out
	}
	var out []*peer
	for _, p := range h.sortedPeers() {
		if !c.managers || p.role.PresenterLevel() {
			out = append(out, p)
		}
	}
	return out
}

func (h *hub) boSendFrame(c *boDeliverCmd, f OutboundFrame) {
	for _, p := range c.targets(h) {
		if c.relay {
			h.relayTo(p, f)
		} else {
			h.sendTo(p, f)
		}
	}
}

// boDeliverPeer sends a frame to one member of the session wherever it is (loc: -1 the main room, else the sub-room).
func (h *hub) boDeliverPeer(id PeerID, loc int, typ protocol.MessageType, payload any, relay bool) {
	if loc < 0 {
		if p := h.st.peers[id]; p != nil {
			h.boSendFrameTo(p, typ, payload, relay)
		}
		return
	}
	if s := h.boSession(); s != nil && loc < len(s.rooms) && !s.rooms[loc].gone {
		h.boSend(s.rooms[loc].id, "", &boDeliverCmd{peers: []PeerID{id}, typ: typ, payload: payload, relay: relay})
	}
}

func (h *hub) boSendFrameTo(p *peer, typ protocol.MessageType, payload any, relay bool) {
	b, err := h.encode(typ, payload)
	if err != nil {
		h.log.Error("breakout_deliver_encode", "type", string(typ), "err", err)
		return
	}
	if relay {
		h.relayTo(p, OutboundFrame{Bytes: b})
	} else {
		h.sendTo(p, OutboundFrame{Bytes: b})
	}
}

// boDeliverRoom sends a frame to every member of room loc and returns how many it is addressed to.
func (h *hub) boDeliverRoom(loc int, typ protocol.MessageType, payload any, relay bool) int {
	if loc < 0 {
		n := 0
		for _, p := range h.sortedPeers() {
			h.boSendFrameTo(p, typ, payload, relay)
			n++
		}
		return n
	}
	s := h.boSession()
	if s == nil || loc >= len(s.rooms) || s.rooms[loc].gone {
		return 0
	}
	h.boSend(s.rooms[loc].id, "", &boDeliverCmd{typ: typ, payload: payload, relay: relay})
	return len(s.rooms[loc].members)
}

// boDeliverManagers sends a frame to every presenter-level member of every room of the session.
func (h *hub) boDeliverManagers(typ protocol.MessageType, payload any) {
	for _, p := range h.sortedPeers() {
		if p.role.PresenterLevel() {
			h.boSendFrameTo(p, typ, payload, false)
		}
	}
	if s := h.boSession(); s != nil {
		for _, r := range s.rooms {
			if !r.gone {
				h.boSend(r.id, "", &boDeliverCmd{managers: true, typ: typ, payload: payload})
			}
		}
	}
}

// boDenyCmd revokes tickets at a sub-hub.
type boDenyCmd struct{ jtis []string }

func (boDenyCmd) isCommand() {}

func (c boDenyCmd) exec(h *hub) {
	ch := h.boChildOf()
	if ch == nil {
		return
	}
	for _, j := range c.jtis {
		ch.revoked[j] = struct{}{}
		delete(ch.keep, j)
	}
	h.boSave()
}

// boKeepCmd tells a sub-hub that the session is closed but these tickets are still good: the members they belong to were on
// their way to this room when the session ended.
type boKeepCmd struct{ jtis []string }

func (boKeepCmd) isCommand() {}

func (c boKeepCmd) exec(h *hub) {
	ch := h.boChildOf()
	if ch == nil {
		return
	}
	if ch.keep == nil {
		ch.keep = map[string]struct{}{}
	}
	for _, j := range c.jtis {
		ch.keep[j] = struct{}{}
	}
	h.boSave()
}

// boBanCmd carries a ban across the family of a breakout session (R1 of the review of P2-T19): a member banned in a sub-room
// is banned in the main room and in its siblings (up: from a sub-hub to the main hub, which tells the others), a member banned in
// the main room is banned in the sub-rooms. The entry holds the clientUuid and the identity of the member: never rendered.
type boBanCmd struct {
	e  banEntry
	up bool
}

func (boBanCmd) isCommand() {}

// String, GoString and LogValue keep the entry out of any rendering.
func (boBanCmd) String() string { return "room.boBanCmd" }

// GoString implements fmt.GoStringer.
func (c boBanCmd) GoString() string { return c.String() }

// LogValue implements slog.LogValuer.
func (c boBanCmd) LogValue() slog.Value { return slog.StringValue(c.String()) }

func (c boBanCmd) exec(h *hub) {
	b := h.st.bo
	if b == nil || h.cfg.NoBan {
		return
	}
	switch {
	case b.child != nil && !c.up:
		h.banAdd(c.e)
	case b.session != nil && c.up:
		h.banAdd(c.e)
		h.boBanDown(b.session, c.e)
	}
}

// boShareBan is called by banRecord with the entry that was banned in this hub.
func (h *hub) boShareBan(e banEntry) {
	b := h.st.bo
	switch {
	case b == nil:
	case b.child != nil:
		h.boSend(b.child.parent, "", boBanCmd{e: e, up: true})
	case b.session != nil:
		h.boBanDown(b.session, e)
	}
}

func (h *hub) boBanDown(s *boSession, e banEntry) {
	for _, r := range s.rooms {
		if !r.gone {
			h.boSend(r.id, "", boBanCmd{e: e})
		}
	}
}

// boRevokeCmd asks the parent to revoke the tickets of a clientUuid (a sub-hub kicked or banned a member).
type boRevokeCmd struct{ uuid string }

func (boRevokeCmd) isCommand() {}

func (c boRevokeCmd) exec(h *hub) { h.boRevokeLocal(c.uuid) }

// boRevokeTickets: the member with this clientUuid lost its right to a ticket (modRevokeBreakoutTickets).
func (h *hub) boRevokeTickets(uuid string) {
	b := h.st.bo
	if b == nil || uuid == "" {
		return
	}
	switch {
	case b.child != nil:
		h.boSend(b.child.parent, "", boRevokeCmd{uuid: uuid})
	case b.session != nil:
		h.boRevokeLocal(uuid)
	}
}

func (h *hub) boRevokeLocal(uuid string) {
	s := h.boSession()
	if s == nil {
		return
	}
	if jti, ok := s.byUUID[uuid]; ok {
		h.boDropTicket(s, jti)
		h.boSave()
	}
}

// boDropTicket forgets a ticket of the registry; a ticket for a sub-room is also revoked at that sub-hub.
func (h *hub) boDropTicket(s *boSession, jti string) {
	rec, ok := s.tickets[jti]
	if !ok {
		return
	}
	delete(s.tickets, jti)
	if s.byUUID[rec.uuid] == jti {
		delete(s.byUUID, rec.uuid)
	}
	if rec.room >= 0 && rec.room < len(s.rooms) && !s.rooms[rec.room].gone {
		h.boSend(s.rooms[rec.room].id, "", boDenyCmd{jtis: []string{jti}})
	}
}

// boLimitCmd gives a sub-hub the time limit of its main room (an immutable value); ended tells it to announce the end.
type boLimitCmd struct {
	limit *timeLimit
	ended bool
}

func (boLimitCmd) isCommand() {}

func (c boLimitCmd) exec(h *hub) {
	ch := h.boChildOf()
	if ch == nil {
		return
	}
	ch.limit = c.limit
	h.boSave()
	if c.ended && c.limit != nil && c.limit.reached {
		b, err := h.encode("room.timelimit.ended", protocol.TimeLimitEnded{GraceMs: timeLimitGrace.Milliseconds(), DisconnectAt: c.limit.disconnectAt.UnixMilli()})
		if err != nil {
			h.log.Error("timelimit_ended_encode", "err", err)
			return
		}
		h.broadcast(OutboundFrame{Bytes: b}, "")
	}
}

func (h *hub) boSendLimit(r *boRoom, ended bool) {
	key := "limit"
	if ended {
		key = ""
	}
	h.boSend(r.id, key, boLimitCmd{limit: h.st.timeLimit.current(), ended: ended})
}

// boFamilyLimitStarted: the main room started its time limit; boFamilyLimitEnded: it ended (timelimit.go hooks).
func (h *hub) boFamilyLimitStarted() { h.boFamilyLimit(false) }

func (h *hub) boFamilyLimitEnded() { h.boFamilyLimit(true) }

func (h *hub) boFamilyLimit(ended bool) {
	if s := h.boSession(); s != nil {
		for _, r := range s.rooms {
			if !r.gone {
				h.boSendLimit(r, ended)
			}
		}
	}
}

// boInheritedLimit is the limit of the main room as a sub-room reports it.
func (h *hub) boInheritedLimit(now time.Time) (protocol.TimeLimitState, bool) {
	ch := h.boChildOf()
	if ch == nil || ch.limit == nil {
		return protocol.TimeLimitState{}, false
	}
	return ch.limit.state(now), true
}

// boFamilyClose closes the family with the main room at the end of the grace of its time limit (timelimit.go): the sub-rooms'
// members are closed with 4006 and the session is over.
func (h *hub) boFamilyClose() {
	s := h.boSession()
	if s == nil {
		return
	}
	for _, r := range s.rooms {
		if !r.gone {
			r.gone = true
			h.boSend(r.id, "", boFamilyCloseCmd{})
		}
	}
	s.open = false
	h.boTeardown()
}

// boFamilyCloseCmd closes a sub-hub as its main room's time limit ends: members 4006 with PeerLeft{time_limit}, then the hub ends.
type boFamilyCloseCmd struct{}

func (boFamilyCloseCmd) isCommand() {}

func (boFamilyCloseCmd) exec(h *hub) {
	if h.st.shuttingDown || h.st.outcome != outcomeNone {
		return
	}
	if ch := h.boChildOf(); ch != nil {
		ch.closing, ch.byLimit = true, true
	}
	h.timeLimitCloseAll()
	h.st.outcome = outcomeIdle
}

// boChildCloseCmd closes a sub-hub: the members that are still there get 4006 (room_closed) and the hub ends.
type boChildCloseCmd struct{}

func (boChildCloseCmd) isCommand() {}

func (boChildCloseCmd) exec(h *hub) {
	if h.st.shuttingDown || h.st.outcome != outcomeNone {
		return
	}
	if ch := h.boChildOf(); ch != nil {
		ch.closing = true
	}
	h.st.outcome = outcomeIdle
}

// boCloseChild tells a sub-hub to close and forgets it.
func (h *hub) boCloseChild(s *boSession, r *boRoom) {
	if r.gone {
		return
	}
	r.gone = true
	r.help = nil
	h.boSend(r.id, "", boChildCloseCmd{})
	h.st.liveChildren = h.boLiveChildren(s)
}

// boProbeCmd is the question of an idle sub-hub to its parent: "is this room still part of a session of yours?". The answer is
// silence, or boChildCloseCmd. It is what ends a sub-hub whose close order was lost (the parent gave up after 60 refused attempts
// while the queue of the child stayed full, or the session record is gone): the reaper asks every hub, a sub-hub that has been
// empty for the idle TTL asks its parent.
type boProbeCmd struct{ child RoomID }

func (boProbeCmd) isCommand() {}

func (c boProbeCmd) exec(h *hub) {
	if s := h.boSession(); s != nil {
		for _, r := range s.rooms {
			if r.id == c.child && !r.gone {
				return
			}
		}
	}
	h.boSend(c.child, "", boChildCloseCmd{})
}

// boProbeParent is called by closeIfIdle of a sub-hub that has been empty for the idle TTL.
func (h *hub) boProbeParent() {
	if ch := h.boChildOf(); ch != nil {
		h.boSend(ch.parent, "probe", boProbeCmd{child: h.id})
	}
}

// boOrphaned: the parent of this sub-hub is not there any more (it ended; its session record went with it), so nobody is left
// to close this room: it closes itself. Not while the server stops (the shutdown closes every hub in its own way).
func (h *hub) boOrphaned() {
	ch := h.boChildOf()
	if ch == nil || ch.closing || h.st.shuttingDown || h.st.outcome != outcomeNone || !h.canRebuild() {
		return
	}
	h.log.Warn("breakout_orphan_closed")
	ch.closing = true
	h.st.outcome = outcomeIdle
}

// boEjectCmd ejects every member of a sub-hub (eject_all in the main room, moderation.go).
type boEjectCmd struct{ kicked protocol.SessionKicked }

func (boEjectCmd) isCommand() {}

func (c boEjectCmd) exec(h *hub) {
	b, err := h.encode("session.kicked", c.kicked)
	if err != nil {
		h.log.Error("kicked_encode", "err", err)
		return
	}
	for _, p := range h.sortedPeers() {
		h.modEvict(p, b, protocol.LeaveEjected, protocol.CloseKicked)
	}
	h.modEjectWaiters(b)
}

// boEjectFamily: an eject_all in a main room with a session reaches the sub-rooms.
func (h *hub) boEjectFamily(by *peer, reason string) {
	s := h.boSession()
	if s == nil {
		return
	}
	k := protocol.SessionKicked{Kind: protocol.KickKindEjectAll, By: string(by.id), ByName: by.name, Reason: reason}
	for _, r := range s.rooms {
		if !r.gone {
			h.boSend(r.id, "", boEjectCmd{kicked: k})
		}
	}
}

// ---- a request of a member of a sub-room: forward, decide at the parent, answer ----

// boPending is a request this sub-hub forwarded and has not seen answered.
type boPending struct {
	saved    MemberCmd
	deadline time.Time
}

// boForwardCmd carries a request of a member of a sub-room to the parent. actor is described by the sub-hub from its own
// member table; the parent decides.
type boForwardCmd struct {
	child RoomID
	token uint64
	op    boOp
	actor boActor
	saved MemberCmd
}

func (boForwardCmd) isCommand() {}

// String keeps the actor (its clientUuid and identity) out of any rendering.
func (f boForwardCmd) String() string { return "room.boForwardCmd{child=" + string(f.child) + "}" }

// GoString implements fmt.GoStringer.
func (f boForwardCmd) GoString() string { return f.String() }

// LogValue implements slog.LogValuer.
func (f boForwardCmd) LogValue() slog.Value { return slog.StringValue(f.String()) }

func (f boForwardCmd) exec(h *hub) {
	var res any
	var e *protocol.ErrorBody
	if s := h.boSession(); s == nil {
		e = errBoNotOpen
	} else {
		a := f.actor
		a.room = -1
		for _, r := range s.rooms {
			if r.id == f.child {
				a.room = r.index
			}
		}
		if a.room < 0 {
			e = errBoNotOpen // not a room of this session (any more)
		} else {
			res, e = h.boRun(f.op, a)
		}
	}
	h.boSend(f.child, "", &boReplyCmd{token: f.token, saved: f.saved, result: res, err: e})
}

// boReplyCmd is the answer of the parent to a forwarded request.
type boReplyCmd struct {
	token  uint64
	saved  MemberCmd
	result any
	err    *protocol.ErrorBody
}

func (*boReplyCmd) isCommand() {}

func (c *boReplyCmd) exec(h *hub) {
	if b := h.st.bo; b != nil {
		delete(b.fwd, c.token)
	}
	if !h.resumeDeferred(&c.saved) {
		return // answered already (watchdog, rebuild): nothing visible
	}
	from := h.sender(&c.saved)
	if from == nil {
		return
	}
	if c.err != nil {
		h.refuse(&c.saved, c.err)
		return
	}
	h.respond(&c.saved, from, c.result)
}

// boForward defers the answer of c, forwards the request to the parent and arms the watchdog. A parent that cannot take it
// now is server.busy at once (never a wait).
func (h *hub) boForward(c *MemberCmd, op boOp, a boActor) {
	b := h.boS()
	if b.child == nil || h.mgr == nil {
		h.refuse(c, errBoNotOpen)
		return
	}
	parent, ok := h.mgr.Get(b.child.parent)
	if !ok {
		h.refuse(c, errBoBusy)
		return
	}
	saved := h.deferReply(c)
	b.fwdSeq++
	tok := b.fwdSeq
	if err := parent.TrySubmit(boForwardCmd{child: h.id, token: tok, op: op, actor: a, saved: saved}); err != nil {
		h.refuse(c, errBoBusy) // closes the deferral
		return
	}
	b.fwd[tok] = &boPending{saved: saved, deadline: h.clock.Now().Add(boForwardTTL)}
	h.boArmForward()
}

func (h *hub) boArmForward() {
	b := h.st.bo
	var due time.Time
	for _, p := range b.fwd {
		if due.IsZero() || p.deadline.Before(due) {
			due = p.deadline
		}
	}
	if due.IsZero() {
		h.cancelTimer(timerBoForward)
		return
	}
	h.schedule(timerBoForward, max(due.Sub(h.clock.Now()), 0))
}

// boForwardExpired is the watchdog: a forwarded request nobody answered is server.busy (the client retries).
func (h *hub) boForwardExpired() {
	b := h.st.bo
	if b == nil {
		return
	}
	now := h.clock.Now()
	for tok, p := range b.fwd {
		if now.Before(p.deadline) {
			continue
		}
		delete(b.fwd, tok)
		if h.resumeDeferred(&p.saved) {
			h.refuse(&p.saved, errBoBusy)
		}
	}
	h.boArmForward()
}
