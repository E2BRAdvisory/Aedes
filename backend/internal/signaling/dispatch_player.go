package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchPlayer turns player.open and player.close (P2-T22) into hub commands over the generic member path.
// Both are requests; an optional targetPeerId makes them "share to one peer" (no room state).
func (d *HubDispatcher) dispatchPlayer(submit context.Context, in Inbound, reply *Reply) error {
	switch p := in.Payload.(type) {
	case *protocol.PlayerOpen:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.PlayerOpenCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID), Open: *p}
		})
	case *protocol.PlayerClose:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.PlayerCloseCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID)}
		})
	}
	return protocol.NewError(protocol.CodeInternal, "", "internal error")
}
