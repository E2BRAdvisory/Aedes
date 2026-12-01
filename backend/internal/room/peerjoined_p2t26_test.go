package room_test

import (
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// P2-T26: PeerJoined carries an immutable copy of the member as the join committed it: the webhook `join`, the first-join
// email and the geo lookup read the profile from the event, because the peer may be gone from the member snapshot by the time
// they run. Mutation: addPeer publishing the event without Member.
func TestPeerJoinedCarriesTheProfileOfTheMember(t *testing.T) {
	e := newJT(t, room.Config{})
	hub := e.hub("room-a")
	c := e.client("Alice")
	e.mustJoin(hub, c)
	var got room.PeerJoined
	for _, ev := range e.h.Events.Wait(t, 2) { // created, joined
		if pj, ok := ev.(room.PeerJoined); ok {
			got = pj
		}
	}
	m := got.Member
	if got.Peer != c.pid || m.Peer != c.pid || m.Session != c.sid {
		t.Fatalf("event %+v: member %+v does not name the joining peer %s / session %s", got, m, c.pid, c.sid)
	}
	if m.Name != "Alice" || m.ClientUUID != c.uuid || m.Client.Browser != "Chrome 131" || m.Client.OS != "macOS 15.1" || m.Client.Device != protocol.DeviceDesktop {
		t.Fatalf("member profile = %+v", m)
	}
	if !m.IP.IsValid() || m.IP != c.conn.RemoteIP() {
		t.Fatalf("member IP = %v, want the address of the connection %v", m.IP, c.conn.RemoteIP())
	}
	if !m.Media.HasAudio || !m.Media.HasVideo {
		t.Fatalf("member media = %+v", m.Media)
	}
}
