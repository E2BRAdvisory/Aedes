package signaling

import (
	"context"
	"errors"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchAccess turns the access controls of P2-T11 into hub commands: room.lock, room.unlock and
// room.joinlock.set (requests of a presenter-level MEMBER: the generic path of dispatch_member.go; the role is
// checked by the hub against its own member table, never against the payload) and room.password.check, the
// probe of a session that need not be a member, which has a path of its own (below).
func (d *HubDispatcher) dispatchAccess(submit context.Context, in Inbound, reply *Reply) error {
	switch p := in.Payload.(type) {
	case *protocol.RoomLock:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.LockCmd{MemberCmd: b, Password: p.Password}
		})
	case *protocol.RoomUnlock:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.UnlockCmd{MemberCmd: b}
		})
	case *protocol.RoomJoinLockSet:
		return d.dispatchMember(submit, in, reply, func(b room.MemberCmd) room.Command {
			return room.JoinLockCmd{MemberCmd: b, Enabled: p.Enabled}
		})
	case *protocol.RoomPasswordCheck:
		return d.dispatchPasswordCheck(submit, in, p, reply)
	}
	return protocol.NewError(protocol.CodeInternal, "", "internal error")
}

// dispatchPasswordCheck is room.password.check: "does the room need a password, and is this the right one?", asked by
// a session that is not (necessarily) in the room. Like a join it names the room in the envelope, but it is not a
// membership operation: it does not take the per-session FIFO (a probe must not wait behind a parked join of the
// same session, nor hold it), and it never creates a room. A room that does not exist is answered here, without a hub,
// as {locked:false, ok:false}: the same answer as a room that exists and has no password, so the probe tells nothing
// about which rooms exist. The hub does the rest (limiter, bcrypt in the pool), the wait for its answer runs on a
// goroutine of the dispatcher.
func (d *HubDispatcher) dispatchPasswordCheck(submit context.Context, in Inbound, p *protocol.RoomPasswordCheck, reply *Reply) error {
	s := in.Session
	if s.Ended() {
		return protocol.NewError(protocol.CodeProtocolNotReady, "", "session is over")
	}
	conn := s.Conn()
	if conn == nil {
		return protocol.NewError(protocol.CodeProtocolNotReady, "", "no connection")
	}
	hub, ok := d.rooms.Get(room.RoomID(in.Env.RoomID))
	if !ok {
		reply.OK(protocol.RoomPasswordCheckResult{})
		return nil
	}
	if !d.enter() {
		return room.ErrServerDraining // before any Submit: nothing was accepted
	}
	ch := room.NewReply[protocol.RoomPasswordCheckResult]()
	cmd := room.PasswordCheckCmd{
		ID: in.Env.ID, Session: room.SessionID(s.ID()), IP: conn.RemoteIP(),
		Password: p.Password, Reply: ch,
	}
	if err := hub.Submit(submit, cmd); err != nil {
		d.leave()
		if errors.Is(err, room.ErrHubClosed) { // closed since the lookup: the room is gone, so it is unknown
			reply.OK(protocol.RoomPasswordCheckResult{})
			return nil
		}
		return err
	}
	go func() { //nolint:contextcheck // the wait is bound to the life of the dispatcher, never to the submit context
		defer d.leave()
		d.awaitPasswordCheck(hub, ch, reply)
	}()
	return nil
}

// awaitPasswordCheck waits for the hub's answer and completes the request.
func (d *HubDispatcher) awaitPasswordCheck(hub room.RoomHub, ch chan room.Reply[protocol.RoomPasswordCheckResult], reply *Reply) {
	rep, err := room.Await(d.ctx, hub, ch)
	if err != nil && d.ctx.Err() != nil && errors.Is(err, context.Canceled) {
		// Closed while the hub holds the command: its answer, if it gave one, is the only one.
		select {
		case r := <-ch:
			rep, err = r, nil
		default:
			d.log.Debug("signaling: dispatcher closed while a password check was with the hub")
			return
		}
	}
	switch {
	case errors.Is(err, room.ErrRoomGone): // closed while idle: the room no longer exists
		reply.OK(protocol.RoomPasswordCheckResult{})
	case err != nil:
		reply.Err(d.waitErr(err))
	case rep.Err != nil:
		reply.Fail(*rep.Err)
	default:
		reply.OK(rep.Value)
	}
}
