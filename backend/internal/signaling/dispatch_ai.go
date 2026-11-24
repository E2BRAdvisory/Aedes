package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchAI turns the two messages of the broadcast AI that a member sends to its room (P3-T12, 02 section 5.17)
// into hub commands: ai.request (a request: the ack carries {requestId, providerId, model} and comes before the
// first ai.chunk) and ai.cancel (a request, answered {}). The payload is the struct the router decoded and
// validated. Who may ask and who may cancel is the hub's decision, from its own member table.
//
// translate.request and transcribe.request do not come here: they need no room state beyond membership and run in the
// router on a worker (RegisterAIHandlers).
func (d *HubDispatcher) dispatchAI(submit context.Context, in Inbound, reply *Reply) error {
	switch p := in.Payload.(type) {
	case *protocol.AIRequest:
		if p.RequestID != "" && p.RequestID != in.Env.ID { // the id of the request IS the id of the envelope (02 section 5.17)
			return protocol.NewError(protocol.CodeProtocolInvalidPayload, "/payload/requestId", "requestId must equal the envelope id")
		}
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.AIRequestCmd{MemberCmd: b, Req: *p}
		})
	case *protocol.AICancel:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.AICancelCmd{MemberCmd: b, RequestID: p.RequestID}
		})
	}
	return protocol.NewError(protocol.CodeInternal, "", "internal error")
}
