package room

import (
	"fmt"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Test-only access to the moderation state of the hub (P2-T15), for the external room_test package. It runs
// on the hub goroutine (through ExecCmd) like the production handlers.

// ModBansLen is the number of entries of the ban list.
func (a HubAccess) ModBansLen() int {
	if a.h.st.mod == nil {
		return 0
	}
	return len(a.h.st.mod.bans)
}

// ModBansMax is the capacity of the ban list the hub applies.
func (a HubAccess) ModBansMax() int { return a.h.bansMax() }

func seedBanUUID(i int) string { return fmt.Sprintf("seed-%d", i) }

// ModSeedBans adds n bans of identities that nobody uses (a list that is nearly full), numbered from 0.
func (a HubAccess) ModSeedBans(n int) {
	m := a.h.modS()
	next := append([]banEntry(nil), m.bans...)
	for i := range n {
		next = append(next, banEntry{uuid: seedBanUUID(i)})
	}
	m.bans = next
	a.h.publishMembers()
}

// ModFirstBanIs reports whether the oldest entry of the list is the seeded ban number i.
func (a HubAccess) ModFirstBanIs(i int) bool {
	m := a.h.st.mod
	return m != nil && len(m.bans) > 0 && m.bans[0].uuid == seedBanUUID(i)
}

// ModNotice is the recording notice the hub holds (nil: none) and the member who set it.
func (a HubAccess) ModNotice() (*protocol.RecordingNotice, PeerID) {
	m := a.h.st.mod
	if m == nil || m.notice == nil {
		return nil, ""
	}
	v := *m.notice
	return &v, m.noticeBy
}

// ModLobbyLen is the number of waiters of the lobby the hub holds.
func (a HubAccess) ModLobbyLen() int { return len(a.h.st.lobby) }

// ModAddBan puts a ban of a browser and/or an identity on the list.
func (a HubAccess) ModAddBan(uuid, subject string) {
	m := a.h.modS()
	m.bans = append(append([]banEntry(nil), m.bans...), banEntry{uuid: uuid, subject: subject})
	a.h.publishMembers()
}
