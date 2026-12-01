package room

import (
	"net/netip"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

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
	ID SessionID
	// PeerID is the public id of the session in rooms (UUIDv7, stable across resumes).
	PeerID PeerID
	Conn   PeerConn
	// ClientUUID is the install id of the browser (RoomJoin.ClientUUID). It is private: it
	// binds breakout tickets and bans and is never put in a frame sent to a client.
	ClientUUID string
}

// peer is the hub-private state of one member. It is only ever touched from the
// hub goroutine; copies (value) are what leave a hub, e.g. as rebuild seeds.
// The public view sent to clients (protocol.PeerInfo) is derived from it by
// peerInfo; the private fields (clientUUID, principal, ip, notify) are never part of it.
// Every change to a peer must be followed by publishMembers so that the member
// snapshot (IsMember, Member) and the rebuild seed stay current.
type peer struct {
	id       PeerID
	session  SessionID
	conn     PeerConn
	joinedAt time.Time

	name   string
	avatar string
	role   protocol.Role
	media  protocol.PeerMedia
	client protocol.PeerClient
	// connection is online unless the session is in its resume grace (P2-T14); the zero
	// value reads as online.
	connection protocol.ConnState
	// disconnectedAt is the instant the connection was lost while connection is reconnecting (grace.go); zero otherwise.
	disconnectedAt time.Time
	// authenticated: the identity is a host user, an OIDC principal or a peer JWT (auth.HasIdentity).
	authenticated bool
	// nameLocked: the display name is the verified name of the identity and cannot be changed.
	nameLocked bool

	// Private: never serialised to a client.
	clientUUID string
	principal  auth.Principal
	ip         netip.Addr
	notify     *bool // join parameter "notify"; immutable once set
}

// connState is the connection state shown to clients (the zero value is online).
func (p *peer) connState() protocol.ConnState {
	if p.connection == "" {
		return protocol.ConnOnline
	}
	return p.connection
}

// MemberInfo is the immutable, in-process view of one member that the manager
// serves from the published snapshot (RoomManager.Member): what the webhook, the
// e-mail alert and the geo lookup need about a peer that has just joined. It
// carries private data (ClientUUID, IP) and must never be put on the wire.
type MemberInfo struct {
	Peer    PeerID
	Session SessionID
	Name    string
	Avatar  string
	Role    protocol.Role
	Media   protocol.PeerMedia
	Client  protocol.PeerClient
	// ClientUUID is the install id of the browser ("peer_uuid" of the join webhook).
	ClientUUID string
	// IP is the client address as the connection saw it (after the trusted proxies).
	IP            netip.Addr
	Authenticated bool
	// Notify is the join parameter notify (nil when absent). The pointee is a private copy.
	Notify     *bool
	JoinedAt   time.Time
	Connection protocol.ConnState
}

func (p *peer) memberInfo() MemberInfo {
	mi := MemberInfo{
		Peer: p.id, Session: p.session, Name: p.name, Avatar: p.avatar, Role: p.role, Media: p.media,
		Client: p.client, ClientUUID: p.clientUUID, Authenticated: p.authenticated,
		JoinedAt: p.joinedAt, Connection: p.connState(), IP: p.ip,
	}
	if p.notify != nil {
		v := *p.notify
		mi.Notify = &v
	}
	return mi
}

// memberSnapshot is immutable once stored (R10): the hub builds a new one and
// stores it after every membership change. Sessions in resume grace stay members.
type memberSnapshot struct {
	sessions map[SessionID]PeerID
	members  map[PeerID]MemberInfo
	// inChildren is the number of members of the breakout sub-rooms of a main room (breakout.go): they are members of
	// the room for RoomManager.MemberCount, not for IsMember or Member.
	inChildren int
}

func newMemberSnapshot(peers map[PeerID]*peer) *memberSnapshot {
	s := &memberSnapshot{
		sessions: make(map[SessionID]PeerID, len(peers)),
		members:  make(map[PeerID]MemberInfo, len(peers)),
	}
	for id, p := range peers {
		s.sessions[p.session] = id
		s.members[id] = p.memberInfo()
	}
	return s
}

// lobbyWaiter is one session parked in the lobby (join pipeline step 14). It keeps
// the join so that the admission (P2-T16, AdmitCmd) can re-run steps 5-13 without the
// client replaying anything; the password is never kept.
type lobbyWaiter struct {
	id            PeerID
	session       SessionID
	conn          PeerConn
	name          string
	avatar        string
	authenticated bool
	since         time.Time
	join          joinState
	// inGrace: the connection of the waiter is lost and its session is in the resume grace (conn is then the grace
	// sink); lostAt is when. A waiter admitted in that state becomes a member in grace (lobby.go, grace.go).
	inGrace bool
	lostAt  time.Time
}

// roomSeed is the last consistent state of a room: what a rebuilt hub starts from.
type roomSeed struct {
	peers        []peer
	lobby        []lobbyWaiter
	lobbyEnabled bool
	hostID       PeerID
	createdAt    time.Time
	hasSaved     bool
	// wb is a REFERENCE to the board of the room, never a copy of its bytes (whiteboard.go).
	wb     *wbBoard
	polls  *pollsSeed // immutable snapshot of the polls and of the pinned voter keys (polls.go)
	access accessSeed
	mod    *modSeed  // the ban list and the recording notice (moderation.go)
	ann    *annState // REFERENCE to the annotation state of the room, never a copy (annotate.go)
	// timeLimit is the immutable time limit of the room, shared with the hub that was rebuilt (timelimit.go).
	timeLimit *timeLimit
	// captions and player are immutable once set (a change replaces the pointer), so the seed shares them (P2-T22).
	captions *captionsState
	player   *playerState
	// bo is the deep copy of the breakout session of a main hub, or of the link of a sub-hub (breakout.go, P2-T19).
	bo *boSeed
}
