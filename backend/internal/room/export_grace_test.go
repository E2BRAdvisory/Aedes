package room

import (
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Test-only access to the resume grace (P2-T14).

// EndSession runs hub.endSession for the member id with its current connection.
func (a HubAccess) EndSession(id PeerID, code protocol.CloseCode, reason string) {
	if p := a.h.st.peers[id]; p != nil {
		a.h.endSession(p, code, reason)
	}
}

// ConnOf is the connection the hub holds for member id (nil when it is not a member).
func (a HubAccess) ConnOf(id PeerID) PeerConn {
	if p := a.h.st.peers[id]; p != nil {
		return p.conn
	}
	return nil
}

// ConnectionOf is the connection state of member id as the hub records it.
func (a HubAccess) ConnectionOf(id PeerID) protocol.ConnState {
	if p := a.h.st.peers[id]; p != nil {
		return p.connState()
	}
	return ""
}

// DisconnectedAtOf is the instant the hub records for the loss of the connection of member id (zero when online).
func (a HubAccess) DisconnectedAtOf(id PeerID) time.Time {
	if p := a.h.st.peers[id]; p != nil {
		return p.disconnectedAt
	}
	return time.Time{}
}
