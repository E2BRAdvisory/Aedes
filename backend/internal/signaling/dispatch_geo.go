package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchGeo turns geo.request, geo.grant and geo.deny (P2-T22) into hub commands over the generic member path.
// All three are requests with a required targetPeerId; the hub keeps the pending requests and delivers a grant or a
// denial only to the requester it matches.
func (d *HubDispatcher) dispatchGeo(submit context.Context, in Inbound, reply *Reply) error {
	switch p := in.Payload.(type) {
	case *protocol.GeoRequest:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.GeoRequestCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID), Request: *p}
		})
	case *protocol.GeoGrant:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.GeoGrantCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID), Grant: *p}
		})
	case *protocol.GeoDeny:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.GeoDenyCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID), Deny: *p}
		})
	}
	return protocol.NewError(protocol.CodeInternal, "", "internal error")
}
