package room

import (
	"fmt"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Test-only access to the role state of the hub (P2-T12), for the external room_test package. It runs on
// the hub goroutine (through ExecCmd) like the production handlers.

// HostID is the member the hub calls its host ("" when the room has none).
func (a HubAccess) HostID() PeerID { return a.h.st.hostID }

// CheckRoles verifies the invariants of the roles: at most one member has the role host, h.st.hostID names
// exactly that member, a room without hostID has no member with the role host, and the member snapshot that
// readers see (IsMember, Member) and the rebuild seed agree with the member table.
func (a HubAccess) CheckRoles() error {
	h := a.h
	var hosts []PeerID
	for id, p := range h.st.peers {
		if p.role == "host" {
			hosts = append(hosts, id)
		}
		if !p.role.Valid() {
			return fmt.Errorf("member %s has the invalid role %q", id, p.role)
		}
	}
	switch {
	case len(hosts) > 1:
		return fmt.Errorf("several hosts: %v", hosts)
	case len(hosts) == 0 && h.st.hostID != "":
		return fmt.Errorf("hostID %s but no member has the role host", h.st.hostID)
	case len(hosts) == 1 && hosts[0] != h.st.hostID:
		return fmt.Errorf("member %s has the role host but hostID is %q", hosts[0], h.st.hostID)
	}
	snap := h.members.Load()
	for id, p := range h.st.peers {
		if snap.members[id].Role != p.role {
			return fmt.Errorf("snapshot role of %s is %q, the table says %q", id, snap.members[id].Role, p.role)
		}
	}
	if h.st.lastGood.hostID != h.st.hostID {
		return fmt.Errorf("the rebuild seed has host %q, the hub %q", h.st.lastGood.hostID, h.st.hostID)
	}
	for _, p := range h.st.lastGood.peers {
		if p.role != h.st.peers[p.id].role {
			return fmt.Errorf("seed role of %s is %q, the table says %q", p.id, p.role, h.st.peers[p.id].role)
		}
	}
	return nil
}

// ParkedRole runs step 11 (stepRole) for a join whose step 5 saw the room as fresh or not (freshAtStep5), as a
// join parked after step 5 would when it resumes now, and reports the role it gets and whether it became host.
func (a HubAccess) ParkedRole(freshAtStep5 bool, pl auth.Principal) (protocol.Role, bool) {
	jc := &joinState{principal: pl, fresh: freshAtStep5}
	a.h.stepRole(jc)
	return jc.role, jc.becameHost
}
