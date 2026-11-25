package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchCaptions turns the caption.* messages (P2-T22) into hub commands over the generic member path:
// caption.request_start and caption.stop are requests of a presenter-level member (the hub checks the role),
// caption.consent (to the requester) and caption.relay (broadcast) are events. The payload is the struct the
// router decoded and validated; the hub encodes the copies from it.
func (d *HubDispatcher) dispatchCaptions(submit context.Context, in Inbound, reply *Reply) error {
	switch p := in.Payload.(type) {
	case *protocol.CaptionRequestStart:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.CaptionStartCmd{MemberCmd: b, Request: *p}
		})
	case *protocol.CaptionStop:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.CaptionStopCmd{MemberCmd: b}
		})
	case *protocol.CaptionConsent:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.CaptionConsentCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID), Consent: *p}
		})
	case *protocol.CaptionRelay:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.CaptionRelayCmd{MemberCmd: b, Relay: *p}
		})
	}
	return protocol.NewError(protocol.CodeInternal, "", "internal error")
}
