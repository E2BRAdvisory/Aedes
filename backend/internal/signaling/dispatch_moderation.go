package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchModeration turns the moderation.* requests of P2-T15 into hub commands (moderation.role.set is
// dispatch_roles.go): mute, hide, stop_screen and noise_suppression (a target, or none for "every member but
// the sender"), kick and ban (a target, required by the registry), eject_all and recording_notice. The router
// checks that the session is a member and, through the registry, that the target is present where it is
// required; who may do what to whom is the hub's, read from its own member table (02 section 2.8 stage 10): nothing
// here looks at a role. The payload is the struct the router decoded and validated; the reason and the text were
// normalised by it.
func (d *HubDispatcher) dispatchModeration(submit context.Context, in Inbound, reply *Reply) error {
	bad := func() error { return protocol.NewError(protocol.CodeInternal, "", "internal error") }
	target := room.PeerID(in.Env.TargetPeerID)
	switch p := in.Payload.(type) {
	case *protocol.ModerationMute, *protocol.ModerationHide, *protocol.ModerationStopScreen, *protocol.ModerationNoiseSuppression:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.ModActionCmd{MemberCmd: b, Type: in.Env.Type, Target: target, Payload: p}
		})
	case *protocol.ModerationKick:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.KickCmd{MemberCmd: b, Target: target, Reason: p.Reason}
		})
	case *protocol.ModerationBan:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.BanCmd{MemberCmd: b, Target: target, Reason: p.Reason}
		})
	case *protocol.ModerationEjectAll:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.EjectAllCmd{MemberCmd: b, Reason: p.Reason}
		})
	case *protocol.ModerationRecordingNotice:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.RecordingNoticeCmd{MemberCmd: b, Notice: *p}
		})
	}
	return bad()
}
