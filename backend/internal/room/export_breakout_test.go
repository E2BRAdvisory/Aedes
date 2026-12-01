package room

import (
	"context"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Test-only access to the breakout state for the external room_test package (names carry the Breakout prefix).

// BreakoutAllowTicket makes the hub accept the ticket with these claims at step 3, as if the parent of a session had minted
// it: a sub-hub gets an open session link for the sid, a main hub a session that registered the jti. It is how the tests
// of the join, that mint tickets by hand, stay independent of a whole session.
func BreakoutAllowTicket(h RoomHub, c auth.BreakoutClaims) {
	cmd, ch := ExecCmd(func(a HubAccess) {
		hb := a.h
		b := hb.boS()
		if hb.opts.Parent != nil {
			if b.child == nil {
				b.child = &boChild{parent: hb.opts.Parent.ParentID, sid: c.SessionID, revoked: map[string]struct{}{}}
			}
			b.child.sid = c.SessionID
			b.child.snap = &boSnapshot{open: true}
			return
		}
		if b.session == nil {
			b.session = &boSession{sid: c.SessionID, main: hb.id, open: true, tickets: map[string]boTicket{}, byUUID: map[string]string{}, saved: map[string]protocol.Role{}}
		}
		b.session.tickets[c.JTI] = boTicket{uuid: c.UUID, room: -1}
	})
	if err := h.Submit(context.Background(), cmd); err != nil {
		panic(err)
	}
	if _, err := Await(context.Background(), h, ch); err != nil {
		panic(err)
	}
}

// BreakoutTimings are the constants of the session, for the tests.
var BreakoutTimings = struct{ Warn, Idle, Orphan, Window, Throttle, RetryFast, Forward time.Duration }{
	boWarnLead, boIdleAfter, boOrphanTTL, boWindow, boThrottle, boRetryFast, boForwardTTL,
}

// BreakoutSessionExists tells whether the hub holds a breakout session record.
func (a HubAccess) BreakoutSessionExists() bool { return a.h.boSession() != nil }

// BreakoutSavedRoles is the number of roles the main room saved for the members that moved away.
func (a HubAccess) BreakoutSavedRoles() int {
	if s := a.h.boSession(); s != nil {
		return len(s.saved)
	}
	return 0
}

// BreakoutChildMembers is the number of members the parent counts in the live sub-rooms.
func (a HubAccess) BreakoutChildMembers() int { return a.h.boChildMembers() }

// BreakoutSaveRole saves a role for a clientUuid in the main-room state, as the departure of a member that moved would.
func (a HubAccess) BreakoutSaveRole(uuid string, role protocol.Role) {
	if s := a.h.boSession(); s != nil {
		s.saved[uuid] = role
	}
}

// BreakoutReportCmd is the ChildEvent a sub-hub would send: its member list (ids only) with a sequence number.
func BreakoutReportCmd(child RoomID, seq uint64, ids ...PeerID) Command {
	ms := make([]boMember, len(ids))
	for i, id := range ids {
		ms[i] = boMember{id: id, name: string(id)}
	}
	return ChildEvent{kind: ChildPeerUpdated, child: child, seq: seq, members: ms}
}

// BreakoutSessionID is the sid of the session of the main room ("" without one).
func (a HubAccess) BreakoutSessionID() string {
	if s := a.h.boSession(); s != nil {
		return s.sid
	}
	return ""
}

// BreakoutAllowMainTicket registers the jti of a ticket for the main room in the session, as its parent would on minting it.
func (a HubAccess) BreakoutAllowMainTicket(c auth.BreakoutClaims) {
	if s := a.h.boSession(); s != nil {
		s.tickets[c.JTI] = boTicket{uuid: c.UUID, room: -1}
	}
}

// BreakoutHold tells whether the hub was restored from a seed and has not been resynchronised with its family yet.
func (a HubAccess) BreakoutHold() bool { return a.h.st.bo != nil && a.h.st.bo.hold }

// BreakoutMarkGone marks the room i of the session as closed, as boCloseChild does, without telling the sub-hub.
func (a HubAccess) BreakoutMarkGone(i int) {
	if s := a.h.boSession(); s != nil {
		s.rooms[i].gone = true
	}
}

// BreakoutEncodeJoined is encodeJoined for a push (no ackOf): the frame as it would be sent, with the fallbacks of the cap.
func (a HubAccess) BreakoutEncodeJoined(j protocol.RoomJoined) ([]byte, error) {
	return a.h.encodeJoined("", j)
}

// BreakoutForgetReport makes a sub-hub believe that it has reported nobody to its parent, in its state and in its rebuild seed.
func (a HubAccess) BreakoutForgetReport() {
	if c := a.h.boChildOf(); c != nil {
		c.reported = nil
		a.h.boSave()
	}
}

// DetachHub takes the entry of id out of the manager's map (the hub itself keeps running), as if it had ended; the returned
// function puts it back. It is how a test makes a sub-hub lose its parent.
func DetachHub(m RoomManager, id RoomID) (restore func()) {
	mm := m.(*manager)
	mm.mu.Lock()
	h := mm.rooms[id]
	delete(mm.rooms, id)
	mm.mu.Unlock()
	return func() {
		mm.mu.Lock()
		mm.rooms[id] = h
		mm.mu.Unlock()
	}
}

// BreakoutDropSession forgets the session record of a main hub without telling its sub-hubs (a record that was lost).
func (a HubAccess) BreakoutDropSession() {
	if b := a.h.st.bo; b != nil {
		b.session = nil
		a.h.st.liveChildren = 0
		a.h.publishMembers()
	}
}
