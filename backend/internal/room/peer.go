package room

import "time"

// Identifier types (01 section 3.2).
type (
	// RoomID is the validated room slug (breakout rooms have their own derived id).
	RoomID string
	// PeerID is server-assigned (UUIDv7) and stable across a session resume.
	PeerID string
	// ConnID identifies one WebSocket connection.
	ConnID string
	// SessionID is the signaling session; it owns the room-membership pointer and
	// survives a connection loss during the resume grace.
	SessionID string
)

// SessionRef is what the hub knows about the session behind a command.
type SessionRef struct {
	ID         SessionID
	Conn       PeerConn
	ClientUUID string
}

// peer is the hub-private state of one member. It is only ever touched from the
// hub goroutine; copies (value) are what leave a hub, e.g. as rebuild seeds.
// The public view sent to clients (protocol.PeerInfo) is derived from it by the
// join pipeline (P2-T09); identity (auth.Principal, clientUuid), roles, status and
// grace fields arrive with their tasks.
type peer struct {
	id       PeerID
	session  SessionID
	conn     PeerConn
	joinedAt time.Time
}

// memberSnapshot is immutable once stored (R10): the hub builds a new one and
// stores it after every membership change. Sessions in resume grace stay members.
type memberSnapshot struct {
	sessions map[SessionID]PeerID
}

func newMemberSnapshot(peers map[PeerID]*peer) *memberSnapshot {
	s := &memberSnapshot{sessions: make(map[SessionID]PeerID, len(peers))}
	for id, p := range peers {
		s.sessions[p.session] = id
	}
	return s
}
