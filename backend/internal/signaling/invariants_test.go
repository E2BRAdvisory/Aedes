package signaling

import (
	"encoding/json"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// R11 of 01 section 3.10 over real WebSockets: a relay names a target that must be a member of the same hub as the sender, and
// nothing else gets through, for every type that relays, and also after the target has left. The names carry the Invariant prefix.

func TestInvariantR11_NoRelayReachesAPeerOutsideTheRoomOfTheSender(t *testing.T) {
	x := newT13(t)
	a := x.room("room-a", "Alice", "Bob")
	xe := x.room("room-b", "Xenia", "Yan")
	alice, bob, xenia, yan := a[0], a[1], xe[0], xe[1]

	off := t13Offer()
	for _, tc := range []struct {
		typ     protocol.MessageType
		target  *t09Client
		payload any
	}{ // the failure of an event is one session.error per type: each type is tried once, on either peer of the other room
		{"webrtc.offer", xenia, off},
		{"webrtc.answer", yan, protocol.WebRTCAnswer{Gen: 1, SDP: off.SDP}},
		{"webrtc.ice", xenia, protocol.WebRTCIce{Gen: 1, Candidate: "c"}},
	} {
		id := alice.send(tc.typ, "room-a", tc.target.w.PeerID, tc.payload)
		if se := alice.recvSessionError(id); se.Code != protocol.CodePeerNotFound || se.RefType != tc.typ {
			t.Fatalf("%s to a peer of room-b: session.error = %+v", tc.typ, se)
		}
	}
	xenia.requireQuiet()
	yan.requireQuiet()
	bob.requireQuiet()

	// inside the room the same message goes through
	id := alice.send("webrtc.ice", "room-a", bob.w.PeerID, protocol.WebRTCIce{Gen: 1, Candidate: "c"})
	if env := bob.recvType("webrtc.ice"); env.ID != id || env.SenderID != alice.w.PeerID {
		t.Fatalf("relay inside the room: %+v", env)
	}

	// a peer that has left is no target any more: the id of a member of the room it was in is not enough
	bob.join("room-b", "Bob")
	bob.recvType("room.joined")
	alice.recvType("room.peer.left")
	raw, err := json.Marshal(protocol.ChatBody{MsgID: t13MsgID, Text: "hello", Kind: protocol.ChatKindText})
	if err != nil {
		t.Fatal(err)
	}
	id = alice.send("chat.relay", "room-a", bob.w.PeerID, protocol.ChatRelay{Body: raw}) // a request: the failure is its ack, never coalesced
	alice.wantFailure(id, protocol.CodePeerNotFound)
	bob.requireQuiet()
}
