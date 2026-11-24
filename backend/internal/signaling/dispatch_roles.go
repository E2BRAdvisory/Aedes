package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchRoles turns moderation.role.set (P2-T12) into a hub command. The target is the
// targetPeerId of the envelope (the registry requires it) and MAY be the sender: the hub decides what that
// means. The router checks only the membership of the session, not its role: the host-only rule is enforced
// by the hub on its own member table (needHost), the one authority (02 section 2.8 stage 10); nothing here
// reads the role.
func (d *HubDispatcher) dispatchRoles(submit context.Context, in Inbound, reply *Reply) error {
	p, ok := in.Payload.(*protocol.ModerationRoleSet)
	if !ok || p == nil {
		return protocol.NewError(protocol.CodeInternal, "", "internal error")
	}
	return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
		return room.RoleSetCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID), Role: p.Role}
	})
}
