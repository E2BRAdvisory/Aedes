package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchAnnotate turns the 15 annotate.* messages of a member into the one hub command that serves them,
// room.AnnotateCmd (P2-T21, 02 section 5.11). The payload is the struct the router decoded and validated
// (the plaintext rules, the sealed wrapper shape, the sizes; drawerId and clearAll already cleared, except the
// drawerId of a restore); the hub decides who may do what from its own member table and stamps the drawer
// from the session, never from the payload. The three live types (stroke, laser, text draft) are events, the
// others requests: dispatchMember takes that from the spec of the type.
func (d *HubDispatcher) dispatchAnnotate(submit context.Context, in Inbound, reply *Reply) error {
	if in.Payload == nil {
		return protocol.NewError(protocol.CodeInternal, "", "internal error")
	}
	return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
		return room.AnnotateCmd{MemberCmd: b, Type: in.Env.Type, Payload: in.Payload}
	})
}
