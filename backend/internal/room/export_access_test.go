package room

import (
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Test-only access to the access state (P2-T11). Everything here runs on the hub goroutine, through ExecCmd.

// AccessState reports the lock, the join lock, the lock generation and the number of verifications in flight.
func (a HubAccess) AccessState() (locked, joinLocked bool, gen uint64, parked int) {
	s := a.h.st.access
	return s.lock != "", s.joinLocked, s.gen, len(s.parked)
}

// LockHash is the stored hash of the runtime lock (the thing that must never leave the hub).
func (a HubAccess) LockHash() string { return string(a.h.st.access.lock) }

// SetRole changes the role of a member as the role task will (and publishes the member snapshot).
func (a HubAccess) SetRole(id PeerID, role protocol.Role) {
	if p := a.h.st.peers[id]; p != nil {
		p.role = role
		a.h.publishMembers()
	}
}

// JoinLockRefuses runs step 12 for a join of a session with the given role, ticket and admission, and
// reports whether the join lock refuses it.
func (a HubAccess) JoinLockRefuses(role protocol.Role, ticket, admitted bool) bool {
	jc := &joinState{role: role, admitted: admitted}
	if ticket {
		jc.ticket = &auth.BreakoutClaims{}
	}
	return a.h.accessJoinLock(jc) != nil
}

// SeedOf is the access part of the rebuild seed the hub published last.
func (a HubAccess) SeedOf() (locked, joinLocked bool, gen uint64) {
	s := a.h.st.lastGood.access
	return s.lock != "", s.joinLocked, s.gen
}

// ParkedIDs lists the ids of the verifications in flight.
func (a HubAccess) ParkedIDs() []uint64 {
	var ids []uint64
	for id := range a.h.st.access.parked {
		ids = append(ids, id)
	}
	return ids
}

// ForeignResult is a PasswordVerified for the verification id as a PREDECESSOR hub (a rebuilt one) would have queued it: the
// successor numbers its verifications from the start, so the id alone must not be believed.
func ForeignResult(id uint64, ok bool, gen uint64) Command {
	return PasswordVerified{OK: ok, LockGen: gen, id: id, owner: &hub{}}
}

// ParkedJoinPasswords lists, for every parked join, the password its joinState still holds.
func (a HubAccess) ParkedJoinPasswords() []string {
	var out []string
	for _, v := range a.h.st.access.parked {
		if v.join != nil {
			out = append(out, v.join.cmd.Join.Password)
		}
	}
	return out
}
