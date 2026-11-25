package room

import (
	"fmt"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Test-only access to the lobby of the hub (P2-T16), for the external room_test package. It runs on the hub
// goroutine (through ExecCmd) like the production handlers.

// LobbyCheck verifies the invariants of the lobby: the counter that feeds the idle decision equals the number of
// waiters, no waiter is also a member, ids and sessions are unique, the rebuild seed holds the same waiters, and the
// timer of lobby.max_wait is armed exactly when somebody waits.
func (a HubAccess) LobbyCheck() error {
	h := a.h
	if h.st.lobbyWaiting != len(h.st.lobby) {
		return fmt.Errorf("lobbyWaiting = %d, the lobby has %d", h.st.lobbyWaiting, len(h.st.lobby))
	}
	ids, sessions := map[PeerID]bool{}, map[SessionID]bool{}
	for i := range h.st.lobby {
		w := &h.st.lobby[i]
		if ids[w.id] || sessions[w.session] {
			return fmt.Errorf("waiter %s is in the lobby twice", w.id)
		}
		ids[w.id], sessions[w.session] = true, true
		if h.memberOf(w.session) != nil || h.st.peers[w.id] != nil {
			return fmt.Errorf("waiter %s is a member too", w.id)
		}
	}
	seed := h.st.lastGood.lobby
	if len(seed) != len(h.st.lobby) {
		return fmt.Errorf("the rebuild seed has %d waiters, the lobby %d", len(seed), len(h.st.lobby))
	}
	for i := range seed {
		if seed[i].id != h.st.lobby[i].id {
			return fmt.Errorf("seed waiter %d is %s, the lobby has %s", i, seed[i].id, h.st.lobby[i].id)
		}
	}
	if armed := h.st.timerH[timerLobbyWait] != nil; armed != (len(h.st.lobby) > 0) {
		return fmt.Errorf("timer armed = %v with %d waiters", armed, len(h.st.lobby))
	}
	return nil
}

// LobbyIDs lists the waiters in order of arrival.
func (a HubAccess) LobbyIDs() []PeerID {
	var out []PeerID
	for i := range a.h.st.lobby {
		out = append(out, a.h.st.lobby[i].id)
	}
	return out
}

// LobbyEnabled is the lobby switch.
func (a HubAccess) LobbyEnabled() bool { return a.h.st.lobbyEnabled }

// SetWaiterConn replaces the connection of a waiter, as the resume of its session will (P2-T14).
func (a HubAccess) SetWaiterConn(id PeerID, c PeerConn) {
	if i := a.h.waiterByID(id); i >= 0 {
		a.h.st.lobby[i].conn = c
		a.h.publishMembers()
	}
}

// CloseAll runs closeAllPeers as the closing of a room does (a time limit, an idle close).
func (a HubAccess) CloseAll(code protocol.CloseCode) {
	a.h.closeAllPeers(code, protocol.LeaveRoomClosed)
}

// LobbyPasswords lists the passwords that the waiters' stored joins still hold (there must be none).
func (a HubAccess) LobbyPasswords() []string {
	var out []string
	for i := range a.h.st.lobby {
		out = append(out, a.h.st.lobby[i].join.cmd.Join.Password)
	}
	return out
}

// ForceLobbyOff switches the lobby off WITHOUT admitting anybody: the state a hub is left in when lobby.set(false)
// is interrupted in the middle (a panic of an admission).
func (a HubAccess) ForceLobbyOff() {
	a.h.st.lobbyEnabled = false
	a.h.publishMembers()
}
