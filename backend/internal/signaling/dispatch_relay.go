package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchRelay turns the relays of P2-T13 into hub commands: the four webrtc.* events (C to C), the
// chat fallback chat.relay (request), the room reaction chat.room_emoji (event) and the two peer.*
// messages, peer.status (event) and peer.rename (request). The payload is the struct the router decoded
// and validated; the hub encodes the copies from it (02 section 2.2), never from the bytes of the client.
func (d *HubDispatcher) dispatchRelay(submit context.Context, in Inbound, reply *Reply) error {
	bad := func() error { return protocol.NewError(protocol.CodeInternal, "", "internal error") }
	switch p := in.Payload.(type) {
	case *protocol.WebRTCOffer, *protocol.WebRTCAnswer, *protocol.WebRTCIce, *protocol.WebRTCRestart:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.RelayCmd{MemberCmd: b, Type: in.Env.Type, Target: room.PeerID(in.Env.TargetPeerID), Payload: p}
		})
	case *protocol.ChatRelay:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.ChatRelayCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID), Relay: *p}
		})
	case *protocol.ChatRoomEmoji:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.RoomEmojiCmd{MemberCmd: b, Emoji: *p}
		})
	case *protocol.PeerStatus:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.PeerStatusCmd{MemberCmd: b, Media: p.Media}
		})
	case *protocol.PeerRename:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.RenameCmd{MemberCmd: b, DisplayName: p.DisplayName, Avatar: p.Avatar}
		})
	}
	return bad()
}
