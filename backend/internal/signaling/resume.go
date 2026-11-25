package signaling

import (
	"errors"
	"log/slog"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// The room side of the life of a session (P2-T14, 02 sections 4.6 and 4.7): the HubDispatcher is the RoomPort
// of the handler. What the handler decides (a connection was lost, a session was resumed, a session ended) it
// tells here, and the dispatcher turns it into a command of the hub.
//
// The algorithm of 02 section 4.6, step by step, and who does it:
//
//	1-4  SessionRegistry.Resume (session.go) and Handler.resume (handler.go): lookup by SHA-256, identity binding, 4007 for
//	     the older live connection, new connection bound, grace timer stopped, token rotated, session.welcome with fresh
//	     ICE credentials and replayTruncated (the verdict of the grace buffer, read and frozen under the lock
//	     that binds the connection: room.GraceSink.Freeze);
//	5    ConnectionResumed below: a room.ResumeCmd. The hub binds the member to the new connection and queues
//	     room.joined{resumed:true}, the whiteboard parts and the AI catch-up; a lobby waiter gets lobby.waiting again;
//	6    the same command queues the grace buffer, in order, after the snapshot, then tells the others that the member is
//	     online.
//
// Order. The three calls of the RoomPort go through the FIFO of the membership operations of the session
// (dispatch.go), the same one as room.join and room.leave. That is what makes the order defined: a connection lost
// while a join is in flight is told to the hub after the join committed; a resume that arrives while a breakout move is
// between its leave and its join runs before or after the whole move, never in the middle; the end of a session runs after
// everything that came before. The calls themselves only enqueue (they run on the reader goroutine of a connection and on
// the clock goroutine of the grace timer) and never block on a hub.
//
// One owner of the grace timer. The registry owns it (SessionRegistry.Detach arms it, Resume stops it): its expiry
// ends the session and SessionEnded asks the hub to remove the member with reason timeout. The hub has no timer of its own
// for the grace, so room.peer.left{timeout} is sent exactly once, by the one LeaveCmd that follows the end of the
// session, and signaling.resume_grace is the only source of the duration.
//
// What the hub no longer knows. A member that the hub answers room.not_joined (it was removed meanwhile: a kick, the
// duplicate-session policy, a room that is gone) is a ghost: the session is ended here (expireSession), and if it already
// has a new connection that connection is closed with 4011, which the client takes as "nothing to resume, start over".

var _ RoomPort = (*HubDispatcher)(nil)

// enqueue runs op after the membership operations of s that are running or queued, on a goroutine of the
// dispatcher (never on the caller's). Unlike a request, it is never refused for a full queue: a connection
// event must reach the hub.
func (d *HubDispatcher) enqueue(s *Session, op func()) {
	started, _, closed := d.acquire(s, op, false)
	if closed {
		return // shutting down: every room is closed with its members
	}
	if started {
		go func() { // the slot reserved by acquire belongs to this goroutine
			defer d.wg.Done()
			op()
			d.drain(s)
		}()
	}
}

// ConnectionLost implements RoomPort: the session entered its resume grace. The sink and the instant are read
// here, right after the registry created them, and not when the operation runs.
func (d *HubDispatcher) ConnectionLost(s *Session) {
	sink, at := s.GraceSink(), s.LostAt()
	if sink == nil {
		return
	}
	d.enqueue(s, func() {
		m := s.Membership()
		if m == nil {
			return // in no room: there is no hub to tell
		}
		if s.Conn() != nil {
			// Already resumed (the new connection came in between the detach and this call, or while the FIFO was
			// busy): telling the hub now would leave the member "reconnecting" on a live connection. Its resume
			// operation finds the dead connection, which is handed over to the sink, and drains it from there.
			return
		}
		d.sessionCommand(s, m, func(reply chan room.Reply[room.SessionConnResult]) room.Command {
			return room.ConnLostCmd{Session: room.SessionID(s.ID()), At: at, Sink: sink, Reply: reply}
		})
	})
}

// ConnectionResumed implements RoomPort: the session has a new connection and its welcome is queued.
//
// conn is the connection the handler has just queued the welcome on, handed over by it: an operation that runs later
// (the FIFO was busy) and finds another connection, or none, does nothing, because the resume of that connection
// has its own operation and the welcome of that one may not be queued yet. A resumed connection of a session that
// has ended meanwhile is closed with 4011.
func (d *HubDispatcher) ConnectionResumed(s *Session, conn room.PeerConn) {
	if conn == nil {
		return
	}
	d.enqueue(s, func() {
		if s.Ended() {
			conn.Close(protocol.CloseSessionExpired, "session_expired") // a no-op when the registry closed it already
			return
		}
		m := s.Membership()
		if s.Conn() != conn {
			return // superseded or lost since: the operation of the newer connection follows
		}
		if m == nil {
			// In no room. A waiter of the lobby that was rejected, timed out or was refused at the admission while its
			// connection was lost has been released (JoinCmd.Released cleared the pointer): its last word, lobby.rejected or
			// room.denied, is in the grace buffer as a relay, and this is where it is played.
			d.flushGrace(s, conn)
			return
		}
		d.sessionCommand(s, m, func(reply chan room.Reply[room.SessionConnResult]) room.Command {
			return room.ResumeCmd{Session: room.SessionID(s.ID()), Conn: conn, Reply: reply}
		})
	})
}

// SessionEnded implements RoomPort: the session is over; the member leaves its room. A session that ended because
// its grace expired leaves with reason timeout (room.peer.left{timeout}), every other end with reason left.
func (d *HubDispatcher) SessionEnded(s *Session) {
	d.Leave(s, s.EndReason())
}

// flushGrace plays on conn what the grace buffer of s holds, in order. It is for a session that is in no room, whose
// buffer then holds only the last word of a lobby waiter that left the lobby during the grace.
func (d *HubDispatcher) flushGrace(s *Session, conn room.PeerConn) (played int) {
	sink, ok := s.GraceSink().(*room.GraceSink)
	if !ok {
		return 0
	}
	frames, _, _ := sink.Drain()
	for _, f := range frames {
		conn.Send(room.OutboundFrame{Bytes: f.Bytes})
	}
	return len(frames)
}

// sessionCommand submits a connection command to the hub of m and waits for its answer, off the reader. A hub that
// does not know the session any more makes the session a ghost.
func (d *HubDispatcher) sessionCommand(s *Session, m Membership, build func(chan room.Reply[room.SessionConnResult]) room.Command) {
	hub, ok := d.rooms.Get(room.RoomID(m.RoomID()))
	if !ok {
		if d.ctx.Err() == nil {
			d.expireSession(s, "room_gone")
		}
		return
	}
	reply := room.NewReply[room.SessionConnResult]()
	if err := d.submitPatiently(hub, build(reply)); err != nil {
		d.sessionCommandFailed(s, err)
		return
	}
	rep, err := room.Await(d.ctx, hub, reply)
	switch {
	case err != nil:
		d.sessionCommandFailed(s, err)
	case rep.Err != nil && rep.Err.Code == protocol.CodeRoomNotJoined:
		// A waiter that the hub released between the moment this operation read the pointer and the command: its last
		// word is in the grace buffer, and a session that has it to play is not a ghost.
		if conn := s.Conn(); conn != nil && m.Waiting() && d.flushGrace(s, conn) > 0 {
			s.SetMembership(nil)
			return
		}
		d.expireSession(s, "not_a_member")
	case rep.Err != nil:
		d.log.Warn("signaling: connection command refused by the hub", logging.ErrCode(string(rep.Err.Code)))
	}
}

// sessionCommandFailed handles a command the hub did not take or did not answer: a hub that closed took its members with it.
func (d *HubDispatcher) sessionCommandFailed(s *Session, err error) {
	if d.ctx.Err() != nil {
		return // the dispatcher is closing: every room is closing
	}
	if errors.Is(err, room.ErrHubClosed) || errors.Is(err, room.ErrRoomGone) {
		d.expireSession(s, "room_closed")
		return
	}
	d.log.Warn("signaling: connection command failed", logging.ErrCode(string(protocol.BodyOf(err).Code)))
}

// submitPatiently puts c into the hub's inbox, retrying a busy hub with backoff (on the injected clock) until the hub
// takes it, ends, or the dispatcher closes: a connection event that is dropped would leave the member
// online on a dead connection, or reconnecting on a live one, for good.
func (d *HubDispatcher) submitPatiently(hub room.RoomHub, c room.Command) error {
	backoff := leaveBackoffMin
	for {
		sub, stop := d.submitContext(d.ctx)
		err := hub.Submit(sub, c)
		stop()
		switch {
		case err == nil:
			return nil
		case !errors.Is(err, room.ErrHubBusy):
			return err
		}
		if !d.sleep(backoff) {
			return d.ctx.Err()
		}
		backoff = min(backoff*2, leaveBackoffMax)
	}
}

// expireSession ends a session the hub no longer has a member for: the membership pointer is cleared, a
// connection the session already has is closed with 4011 session_expired (the client starts over: no resume), and
// the registry ends the session (the resume token is answered session.resume_expired from now on).
func (d *HubDispatcher) expireSession(s *Session, why string) {
	d.log.Debug("signaling: session expired by the room layer", slog.String("why", why))
	s.SetMembership(nil)
	if c := s.Conn(); c != nil {
		c.Close(protocol.CloseSessionExpired, "session_expired")
	}
	s.end(protocol.LeaveLeft)
}
