package room

import (
	"slices"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The life of a session: the timers (end, warning, idle, orphan, return window), the close and the teardown. All of them are
// hub timers on the injected Clock with generations (hub.schedule / cancelTimer), kinds declared in hub.go.

// boEvaluate arms or stops the two timers that depend on who is where: the idle close (every room of the session empty for
// 60 s) and the orphan TTL (the main room empty for 10 min while members are in the sub-rooms).
func (h *hub) boEvaluate() {
	s := h.boSession()
	if s == nil || !s.open {
		h.cancelTimer(timerBoIdle)
		h.cancelTimer(timerBoOrphan)
		return
	}
	main := len(h.st.peers)
	total := main + h.boChildMembers()
	if total == 0 {
		if h.st.timerH[timerBoIdle] == nil {
			h.schedule(timerBoIdle, boIdleAfter)
		}
	} else {
		h.cancelTimer(timerBoIdle)
	}
	if main == 0 && total > 0 {
		if h.st.timerH[timerBoOrphan] == nil {
			h.schedule(timerBoOrphan, boOrphanTTL)
		}
	} else {
		h.cancelTimer(timerBoOrphan)
	}
}

// boTimeout is the end of the session (durationMin elapsed).
func (h *hub) boTimeout() {
	if s := h.boSession(); s != nil && s.open {
		h.boClose(protocol.BreakoutReasonTimeout)
	}
}

// boIdle: every room of the session was empty for 60 s.
func (h *hub) boIdle() {
	s := h.boSession()
	if s == nil || !s.open || len(h.st.peers)+h.boChildMembers() > 0 {
		return
	}
	h.boClose(protocol.BreakoutReasonIdle)
}

// boOrphan: the main room stayed empty for 10 min: the roles it saved are dropped.
func (h *hub) boOrphan() {
	if s := h.boSession(); s != nil && s.open && len(h.st.peers) == 0 {
		s.saved = map[string]protocol.Role{}
		h.boSave()
	}
}

// boWarn sends breakout.warning, 60 s before the end, to the members of every room.
func (h *hub) boWarn() {
	s := h.boSession()
	if s == nil || !s.open || s.endsAt.IsZero() {
		return
	}
	s.warned = true
	w := protocol.BreakoutWarning{EndsAt: s.endsAt.UnixMilli(), RemainingMs: max(s.endsAt.Sub(h.clock.Now()), 0).Milliseconds()}
	h.boDeliverRoom(-1, "breakout.warning", w, false)
	for _, r := range s.rooms {
		if !r.gone {
			h.boDeliverRoom(r.index, "breakout.warning", w, false)
		}
	}
	h.boSave()
}

// boClose ends the session (reason: closed by a presenter, timeout, idle): every member of a sub-room is ordered back to the
// main room with a main-room ticket, the state goes inactive in every room, the sub-rooms that are empty close at once and the
// others live on for the return window (boTeardown ends it).
func (h *hub) boClose(reason protocol.BreakoutStateReason) {
	s := h.boSession()
	if s == nil || !s.open {
		return
	}
	move := protocol.BreakoutMoveClosed
	switch reason {
	case protocol.BreakoutReasonTimeout:
		move = protocol.BreakoutMoveTimeout
	case protocol.BreakoutReasonIdle:
		move = protocol.BreakoutMoveIdle
	}
	s.open = false
	s.closeMove = move
	s.windowEnds = h.clock.Now().Add(boWindow)
	for _, k := range []TimerKind{timerBoEnd, timerBoWarn, timerBoIdle, timerBoOrphan} {
		h.cancelTimer(k)
	}
	here := map[string]bool{} // the clientUuids that are in a room right now
	for _, p := range h.st.peers {
		here[p.clientUUID] = true
	}
	for _, r := range s.rooms {
		for _, m := range r.members {
			here[m.uuid] = true
			if iss, e := h.boIssue(s, m, -1); e == nil {
				h.boDeliverPeer(m.id, r.index, "breakout.move", iss.order(-1, move), true)
			}
		}
	}
	// The tickets of the sub-rooms die with the session; those of the main room live on. One kind of sub-room ticket lives on
	// too: that of a member that has left the main room for its sub-room and is not in it yet (it is in no room, so there is no
	// connection to tell it anything). Its sub-room stays open for it, and the move back to the main room is sent when it
	// arrives (boApplyReport), so that it never ends up without a way back.
	keep := map[int][]string{}
	for jti, t := range s.tickets {
		if t.room < 0 {
			continue
		}
		if here[t.uuid] || t.arrived || t.room >= len(s.rooms) || s.rooms[t.room].gone {
			h.boDropTicket(s, jti)
			continue
		}
		keep[t.room] = append(keep[t.room], jti)
	}
	for i, jtis := range keep {
		slices.Sort(jtis)
		h.boSend(s.rooms[i].id, "", boKeepCmd{jtis: jtis})
	}
	h.boPush(reason)
	for _, r := range s.rooms {
		if len(r.members) == 0 && len(keep[r.index]) == 0 {
			h.boCloseChild(s, r)
		}
	}
	if len(h.st.peers)+h.boChildMembers() == 0 && len(keep) == 0 {
		h.boTeardown() // nobody to come back: nothing to keep
		return
	}
	h.schedule(timerBoWindow, boWindow)
	h.boSave()
	h.publishMembers()
}

// boTeardown is the end of the session record (the return window is over, or the main room ended): the sub-hubs that are
// still there are closed (their members get 4006), every ticket is revoked and the main room is an ordinary room again.
func (h *hub) boTeardown() {
	b := h.st.bo
	if b == nil || b.session == nil {
		return
	}
	s := b.session
	for _, r := range s.rooms {
		h.boCloseChild(s, r)
	}
	for _, k := range []TimerKind{timerBoEnd, timerBoWarn, timerBoIdle, timerBoOrphan, timerBoWindow, timerBoFlush} {
		h.cancelTimer(k)
	}
	b.session = nil
	h.st.liveChildren = 0
	h.boSave()
	h.publishMembers()
	h.boCaptionsAfterTeardown()
}

// boCaptionsAfterTeardown ends the captions that the session kept alive while the presenters were away, when the session record is
// gone and no presenter-level member came back to the main room: nobody would be left to stop them (captionsMemberLeft: the stop
// of the server is a relay from the member that requested them).
func (h *hub) boCaptionsAfterTeardown() {
	if cs := h.st.captions; cs != nil {
		h.captionsMemberLeft(&peer{id: cs.by}, protocol.LeaveLeft)
	}
}
