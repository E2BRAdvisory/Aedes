package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchWb turns the wb.* messages of a member into hub commands (P2-T20, 02 section 5.10): the
// snapshot request, the object upsert and remove, the pointer (an event) and the presenter actions. The
// payload is the struct the router decoded and validated (the plaintext rules and the 512 KiB bound of an
// object, the reserved keys already stripped); the hub encodes every copy itself and stamps the author from its
// own member table, never from the payload. The role (locked board, presenter actions) is the hub's check.
func (d *HubDispatcher) dispatchWb(submit context.Context, in Inbound, reply *Reply) error {
	switch p := in.Payload.(type) {
	case *protocol.WbSnapshotGet:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.WbSnapshotGetCmd{MemberCmd: b}
		})
	case *protocol.WbObjectUpsert:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.WbUpsertCmd{MemberCmd: b, ObjectID: p.ObjectID, Object: p.Object}
		})
	case *protocol.WbObjectRemove:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.WbRemoveCmd{MemberCmd: b, ObjectID: p.ObjectID}
		})
	case *protocol.WbPointer:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.WbPointerCmd{MemberCmd: b, Pointer: *p}
		})
	case *protocol.WbAction:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.WbActionCmd{MemberCmd: b, Action: *p}
		})
	}
	return protocol.NewError(protocol.CodeInternal, "", "internal error")
}
