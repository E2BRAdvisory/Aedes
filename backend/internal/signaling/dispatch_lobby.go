package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchLobby turns the lobby messages of a presenter (P2-T16) into hub commands: lobby.set, lobby.accept,
// lobby.reject, lobby.accept_all and lobby.reject_all. They are requests of a MEMBER: the router checks only the
// membership of the session, and the presenter rule is the hub's, on its own member table (needPresenter); nothing
// here reads a role. The target of accept and reject is the targetPeerId of the envelope (the registry requires
// it); the hub looks it up among the waiters of the lobby, never among the members.
//
// A waiter itself sends none of these (a session in the lobby is refused by the router for every type that is not
// room.leave). What reaches a waiter, lobby.admitted, room.joined, room.denied and lobby.rejected, is pushed by the
// hub on its connection; the membership pointer follows through JoinCmd.Committed and JoinCmd.Released (dispatch.go).
func (d *HubDispatcher) dispatchLobby(submit context.Context, in Inbound, reply *Reply) error {
	switch in.Env.Type {
	case "lobby.set":
		p, ok := in.Payload.(*protocol.LobbySet)
		if !ok || p == nil {
			return protocol.NewError(protocol.CodeInternal, "", "internal error")
		}
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.LobbySetCmd{MemberCmd: b, Enabled: p.Enabled}
		})
	case "lobby.accept":
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.LobbyAcceptCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID)}
		})
	case "lobby.reject":
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.LobbyRejectCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID)}
		})
	case "lobby.accept_all":
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command { return room.LobbyAcceptAllCmd{MemberCmd: b} })
	case "lobby.reject_all":
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command { return room.LobbyRejectAllCmd{MemberCmd: b} })
	}
	return protocol.NewError(protocol.CodeInternal, "", "internal error") // not a lobby type: a bug of Dispatch
}
