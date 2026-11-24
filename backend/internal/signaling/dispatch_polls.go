package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchPolls turns the poll.* requests of P2-T18 into hub commands (poll.create, poll.vote, poll.close,
// poll.delete, poll.list), all of them requests of a member: the hub tallies the votes and decides who may close
// or delete a poll from the role in its own member table, never from the payload. The payload is the
// struct the router decoded and validated for the type; the option list is copied so that the command shares
// nothing with it. A payload that does not belong to the type (the registry never produces one) is internal.
func (d *HubDispatcher) dispatchPolls(submit context.Context, in Inbound, reply *Reply) error {
	member := func(build func(b room.MemberCmd) room.Command) error {
		return d.dispatchMember(submit, in, reply, build)
	}
	switch in.Env.Type {
	case "poll.create":
		if p, ok := in.Payload.(*protocol.PollCreate); ok {
			return member(func(b room.MemberCmd) room.Command {
				return room.PollCreateCmd{MemberCmd: b, Question: p.Question, Options: append([]string(nil), p.Options...), Anonymous: p.Anonymous}
			})
		}
	case "poll.vote":
		if p, ok := in.Payload.(*protocol.PollVote); ok {
			return member(func(b room.MemberCmd) room.Command {
				return room.PollVoteCmd{MemberCmd: b, PollID: p.PollID, Option: p.Option}
			})
		}
	case "poll.close":
		if p, ok := in.Payload.(*protocol.PollRef); ok {
			return member(func(b room.MemberCmd) room.Command { return room.PollCloseCmd{MemberCmd: b, PollID: p.PollID} })
		}
	case "poll.delete":
		if p, ok := in.Payload.(*protocol.PollRef); ok {
			return member(func(b room.MemberCmd) room.Command { return room.PollDeleteCmd{MemberCmd: b, PollID: p.PollID} })
		}
	case "poll.list":
		if _, ok := in.Payload.(*protocol.PollListRequest); ok {
			return member(func(b room.MemberCmd) room.Command { return room.PollListCmd{MemberCmd: b} })
		}
	}
	return protocol.NewError(protocol.CodeInternal, "", "internal error")
}
