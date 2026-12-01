package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchBreakout turns the breakout.* requests of P2-T19 into hub commands. They are requests of a member, sent to the hub
// of the room the session is in (a main room or a sub-room): the hub reads the role of the sender from its own member
// table, and a sub-room forwards what only the main room decides. The payload is the struct the router decoded and validated
// for the type; what the command keeps is copied. A payload that does not belong to the type is internal.
func (d *HubDispatcher) dispatchBreakout(submit context.Context, in Inbound, reply *Reply) error {
	member := func(build func(b room.MemberCmd) room.Command) error {
		return d.dispatchMember(submit, in, reply, build)
	}
	switch in.Env.Type {
	case "breakout.state":
		if _, ok := in.Payload.(*protocol.BreakoutStateRequest); ok {
			return member(func(b room.MemberCmd) room.Command { return room.BreakoutStateCmd{MemberCmd: b} })
		}
	case "breakout.open":
		if p, ok := in.Payload.(*protocol.BreakoutOpen); ok {
			return member(func(b room.MemberCmd) room.Command {
				as := make(map[string]int, len(p.Assignments))
				for k, v := range p.Assignments {
					as[k] = v
				}
				return room.BreakoutOpenCmd{MemberCmd: b, Rooms: append([]string(nil), p.Rooms...), DurationMin: p.DurationMin, AllowReturn: p.AllowReturn, Assignments: as}
			})
		}
	case "breakout.close":
		if _, ok := in.Payload.(*protocol.BreakoutClose); ok {
			return member(func(b room.MemberCmd) room.Command { return room.BreakoutCloseCmd{MemberCmd: b} })
		}
	case "breakout.move":
		if p, ok := in.Payload.(*protocol.BreakoutMoveReq); ok {
			return member(func(b room.MemberCmd) room.Command {
				return room.BreakoutMoveCmd{MemberCmd: b, Target: room.PeerID(in.Env.TargetPeerID), RoomIndex: p.RoomIndex}
			})
		}
	case "breakout.join":
		if p, ok := in.Payload.(*protocol.BreakoutJoin); ok {
			return member(func(b room.MemberCmd) room.Command { return room.BreakoutJoinCmd{MemberCmd: b, RoomIndex: p.RoomIndex} })
		}
	case "breakout.return":
		if _, ok := in.Payload.(*protocol.BreakoutReturn); ok {
			return member(func(b room.MemberCmd) room.Command { return room.BreakoutReturnCmd{MemberCmd: b} })
		}
	case "breakout.broadcast":
		if p, ok := in.Payload.(*protocol.BreakoutBroadcast); ok {
			var idx *int
			if p.RoomIndex != nil {
				v := *p.RoomIndex
				idx = &v
			}
			return member(func(b room.MemberCmd) room.Command {
				return room.BreakoutBroadcastCmd{MemberCmd: b, Message: p.Message, RoomIndex: idx}
			})
		}
	case "breakout.help":
		if _, ok := in.Payload.(*protocol.BreakoutHelpReq); ok {
			return member(func(b room.MemberCmd) room.Command { return room.BreakoutHelpCmd{MemberCmd: b} })
		}
	}
	return protocol.NewError(protocol.CodeInternal, "", "internal error")
}
