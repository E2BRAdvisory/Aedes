package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchFiles turns the file.* messages (P2-T22) into hub commands over the generic member path: file.meta is a
// request (ack.result = {delivered}), file.abort and file.receive_abort are events. The name and size rules
// were applied by the router (FileMetaMsg.ValidateMax with the configured limit); the hub decides the
// recipients and never looks at the meta.
func (d *HubDispatcher) dispatchFiles(submit context.Context, in Inbound, reply *Reply) error {
	switch p := in.Payload.(type) {
	case *protocol.FileMetaMsg:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.FileMetaCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID), Meta: *p}
		})
	case *protocol.FileAbort:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.FileAbortCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID), Abort: *p}
		})
	case *protocol.FileReceiveAbort:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.FileReceiveAbortCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID), Abort: *p}
		})
	}
	return protocol.NewError(protocol.CodeInternal, "", "internal error")
}
