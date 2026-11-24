package signaling

import (
	"context"
	"errors"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// The generic path of a message that a MEMBER sends to its room (P2-T13): every type that is
// a command of the hub (webrtc.*, peer.*, chat.*, and after them the polls, the roles, the access
// controls, the whiteboard, the AI broadcast) goes through dispatchMember. A feature adds ONE `case`
// to HubDispatcher.Dispatch that calls a function of its own file (dispatch_<feature>.go), and that
// function calls dispatchMember with a `build` closure:
//
//	return d.dispatchMember(submit, in, reply, func(base room.MemberCmd) room.Command {
//		return room.XCmd{MemberCmd: base, Target: room.PeerID(in.Env.TargetPeerID), Foo: payload.Foo}
//	})
//
// The room command embeds room.MemberCmd and implements its handler on the hub (see room/member.go for
// the helpers and the rules the hub applies). dispatchMember owns everything else, so that a feature
// cannot get it wrong:
//
//   - the room is the one the session points at (Session.Membership); a session in the lobby, or in no
//     room, is answered room.not_joined, and an envelope whose roomId is not that room room.mismatch,
//     before any hub is asked;
//   - the command goes into the hub's inbox within the submit budget (the context the router gives, 250
//     ms), on the reader goroutine and in arrival order: the messages of one connection reach the hub in
//     the order they were sent (02 section 3.6 rule 1);
//   - the wait for the answer runs on a goroutine of the dispatcher (never on the reader) bound to its
//     lifetime, and ends the request with exactly one terminal call on the Reply: the frame the hub
//     queued itself (Reply.Delivered / DeliveredAck), the failure of the hub (Reply.Fail), or a
//     failure of the wait (Reply.Err). An event has no success response: only its failure is reported.
//
// Only the types of a MEMBER (auth level member and above) use this path: a session that is not in the
// room yet is answered room.not_joined (or room.mismatch when the roomId is not the room it points at).
// A request of a session that is NOT a member and names the target room in its envelope
// (room.password.check, an AuthSession type) has no variant here on purpose: the hub-side helpers answer on
// the connection of a member, and the unknown-room answer is a decision of that task (no oracle of
// existence, no room created). It needs a path of its own, modelled on dispatchJoin.
//
// The room command answers exactly once on every branch (or defers its answer, see room/member.go); what
// the hub queued itself is completed here without a second send, the rest by Reply.Fail / Reply.Err.
//
// A non-nil return means the command was NOT accepted (hub busy: server.busy; dispatcher closed or hub
// terminated: server.shutting_down; room.not_joined, ...): the router answers, the Reply must not be used.
//
// Why these messages do not go through the per-session FIFO of the membership operations (join, leave):
//
//   - that FIFO can be held for as long as a join takes (a parked password check): a relay or an ICE
//     candidate would wait behind it, or be refused as busy after eight, for a room it is already in;
//   - it is not needed for correctness. The hub is authoritative: it finds the sender by session in its
//     own member table when it processes the command, so a command that reaches a hub after the
//     LeaveCmd of the same session is refused with room.not_joined, whatever the order of arrival at
//     the dispatcher; and the roomId of the envelope is compared with the pointer of the session
//     here, so a message for the room a session has just left is room.mismatch once the pointer
//     moved, and room.not_joined at the old hub before that. A relay never reaches a room that
//     the session is not in at the moment the hub runs it;
//   - what remains is the order of the relays of one connection among themselves, which is the order of
//     Submit calls made by its single reader goroutine.
func (d *HubDispatcher) dispatchMember(submit context.Context, in Inbound, reply *Reply, build func(base room.MemberCmd) room.Command) error {
	s := in.Session
	if s.Ended() {
		return protocol.NewError(protocol.CodeProtocolNotReady, "", "session is over")
	}
	m := s.Membership()
	if m == nil || m.Waiting() {
		return protocol.NewError(protocol.CodeRoomNotJoined, "", "not a member of a room")
	}
	if m.RoomID() != in.Env.RoomID {
		return protocol.NewError(protocol.CodeRoomMismatch, "/roomId", "roomId is not the room of this session")
	}
	hub, ok := d.rooms.Get(room.RoomID(m.RoomID()))
	if !ok {
		return protocol.NewError(protocol.CodeRoomNotJoined, "", "not a member of a room") // the pointer outlived the room
	}
	if !d.enter() {
		return room.ErrServerDraining // before any Submit: nothing was accepted
	}
	ch := room.NewReply[room.MemberResult]()
	cmd := build(room.MemberCmd{Session: room.SessionID(s.ID()), ID: in.Env.ID, Request: in.Spec.Class == protocol.ClassRequest, Remember: reply.Remember, Reply: ch})
	if cmd == nil {
		d.leave()
		return protocol.NewError(protocol.CodeInternal, "", "internal error")
	}
	if err := hub.Submit(submit, cmd); err != nil {
		d.leave()
		return err
	}
	go func() { //nolint:contextcheck // the wait is bound to the life of the dispatcher, never to the submit context
		defer d.leave()
		d.awaitMember(hub, ch, reply)
	}()
	return nil
}

// enter takes a place in the wait group of the dispatcher for a goroutine that is about to be started;
// false when Close has begun (checked under the lock, so that Close never misses a goroutine).
func (d *HubDispatcher) enter() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return false
	}
	d.wg.Add(1)
	return true
}

func (d *HubDispatcher) leave() { d.wg.Done() }

// awaitMember waits for the answer of the hub to a member command and completes the request.
func (d *HubDispatcher) awaitMember(hub room.RoomHub, ch chan room.Reply[room.MemberResult], reply *Reply) {
	rep, err := room.Await(d.ctx, hub, ch)
	if err != nil && d.ctx.Err() != nil && errors.Is(err, context.Canceled) {
		// Closed while the hub holds the command: its answer, if it gave one, is the only one.
		select {
		case r := <-ch:
			rep, err = r, nil
		default:
			d.log.Debug("signaling: dispatcher closed while a member command was with the hub")
			return
		}
	}
	switch {
	case err != nil:
		reply.Err(d.waitErr(err))
	case rep.Err != nil:
		reply.Fail(*rep.Err)
	case rep.Value.Type == "ack":
		reply.DeliveredAck(rep.Value.Frame, rep.Value.Conn)
	case rep.Value.Type != "":
		reply.Delivered(rep.Value.Type, rep.Value.Frame, rep.Value.Conn)
	default:
		reply.OK(nil) // an event (a no-op), or a request whose handler queued no response: it still gets its one
	}
}

// DeliveredAck completes a request whose ack the hub has already queued, in order after its own pushes,
// on the connection on, and cached through Remember (the member commands: room.MemberCmd). Like
// Delivered it takes the one terminal slot and sends nothing, unless the session has moved to another
// connection since: then the frame goes to the connection the session has now.
func (p *Reply) DeliveredAck(frame []byte, on room.PeerConn) {
	if !p.request || !p.claim() {
		return
	}
	if cur := p.sess.Conn(); cur != nil && cur != on {
		cur.Send(room.OutboundFrame{Bytes: frame}) // false: being closed; the cache keeps the response
	}
}
