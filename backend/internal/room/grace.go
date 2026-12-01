package room

import (
	"net/netip"
	"sync"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The resume grace (P2-T14, 02 sections 4.6 and 4.7).
//
// A member whose connection is lost stays a member for the grace (signaling.resume_grace, 30 s): role, poll
// key, lobby position and state are kept, the host is NOT re-elected, and the others see
// room.peer.updated{connection:"reconnecting"}. Three commands drive it, all sent by the signaling layer
// (HubDispatcher, in the FIFO of the session's membership operations, so that they reach the hub in the order the
// connection events happened):
//
//   - ConnLostCmd: the session has no connection any more. The hub swaps the dead connection of the member (or
//     of the lobby waiter) for the GraceSink the session supplied, and tells the others;
//   - ResumeCmd: the session is bound to a new connection and its session.welcome is queued. The hub binds the
//     member to it and queues, in this order, room.joined{resumed:true}, the parts of the whiteboard, the AI catch-up,
//     the relays buffered during the grace, and tells the others that the member is online again (a waiter
//     gets lobby.waiting again instead);
//   - LeaveCmd (reason timeout) when the grace expires: dropMember, as for any departure, so that the re-election,
//     the webhook "disconnect" and the clean-ups run now and not before.
//
// Why a sink and not a buffer in the peer. The hub never needs to know whether a member is in grace in order to send:
// p.conn is always something it can Send to, without blocking, and a send is never a slow consumer. For a
// member in grace that something is a GraceSink: a state push (sendTo, broadcast) is dropped, because the snapshot of
// the resume supersedes it, and a relay (hub.relayTo marks the frame, OutboundFrame.Relay) is kept in a bounded buffer. The
// helpers every other task calls (sendTo, broadcast, relayTo) therefore did not change, and a task that sends to
// a member does not have to know about the grace. The buffer is the outbound queue of a connection that does not
// exist yet, not room state: like the queue of a conn it is guarded by its own mutex, never touched by the hub
// when it decides anything, and it holds only opaque encoded frames. It also makes two things exact that a
// buffer inside the hub could not: the signaling layer reads the "truncated" verdict for session.welcome without
// asking the hub (Freeze), and a frame sent between the death of the connection and the moment the hub learns of it
// is caught (conn forwards to the sink from the moment the session enters its grace).
//
// Ending a session from the hub (the seam S3 of the wave): a kick, a ban, an eject, the time limit and the
// duplicate-session policy end the session of a member through hub.endSession. For a live connection that is a close with
// the code (signaling ends the session at once for 4004, 4005, 4006, D-11); for a member in grace p.conn is the
// sink and its Close ends the session in the registry, so that a later resume is answered session.resume_expired.

// Grace buffer limits (02 section 4.6).
const (
	// GraceBufferMessages is the number of relay frames kept for a session in grace.
	GraceBufferMessages = 256
	// GraceBufferBytes is the number of bytes kept for a session in grace.
	GraceBufferBytes = 1 << 20

	// graceHardFactor multiplies the two limits once the verdict of the welcome is frozen (GraceSink.Freeze): a
	// relay that arrives between the registry binding the new connection and the hub binding the member to it is
	// still kept (the welcome said "not truncated"), up to this hard bound.
	graceHardFactor = 2
)

// GraceSink is the PeerConn the hub holds for a member (or a lobby waiter) whose connection is gone. It
// never blocks and Send never fails, so the hub never counts it as a slow consumer and never closes it for that.
//
//   - a frame marked Relay and not Droppable is kept, up to GraceBufferMessages / GraceBufferBytes: beyond
//     them the OLDEST relays are dropped and the buffer is truncated (the welcome of the resume says so: the client
//     restarts the WebRTC negotiation with every peer that is not connected);
//   - every other frame is dropped on purpose: a state push is superseded by the snapshot of the resume, a
//     droppable frame (a pointer, a chunk of a broadcast) is never kept;
//   - Close ends the session (the hub decided it: kick, ban, time limit, closed room). It calls the function given at
//     construction, once, outside of every lock.
//
// Safe for concurrent use: the hub sends, the signaling layer freezes and the hub drains.
type GraceSink struct {
	id      ConnID
	ip      netip.Addr
	maxMsgs int
	maxByte int
	onClose func(code protocol.CloseCode, reason string)

	mu        sync.Mutex
	q         [][]byte
	bytes     int
	truncated bool // a relay was dropped under the normal limits
	frozen    bool // the welcome verdict was read: only the hard bound drops now
	lost      bool // a relay was dropped under the hard bound, after the verdict
	done      bool // drained, discarded or closed: nothing is kept any more
	closed    bool
	fwd       *GraceSink // set by Supersede: a newer sink of the same session, which gets what is sent here
}

// NewGraceSink builds the sink of a session. onClose (may be nil) is called, once, when the hub closes it.
func NewGraceSink(id ConnID, ip netip.Addr, onClose func(code protocol.CloseCode, reason string)) *GraceSink {
	return &GraceSink{id: id, ip: ip, maxMsgs: GraceBufferMessages, maxByte: GraceBufferBytes, onClose: onClose}
}

// SetLimits overrides the two limits (tests; call before the sink is used).
func (g *GraceSink) SetLimits(messages, bytes int) {
	g.mu.Lock()
	g.maxMsgs, g.maxByte = messages, bytes
	g.mu.Unlock()
}

// ID implements PeerConn.
func (g *GraceSink) ID() ConnID { return g.id }

// RemoteIP implements PeerConn.
func (g *GraceSink) RemoteIP() netip.Addr { return g.ip }

// Send implements PeerConn. It keeps a relay and drops everything else; it always answers true.
func (g *GraceSink) Send(f OutboundFrame) bool {
	if !f.Relay || f.Droppable || len(f.Bytes) == 0 {
		return true
	}
	g.mu.Lock()
	if g.fwd != nil {
		next := g.fwd
		g.mu.Unlock()
		return next.Send(f)
	}
	defer g.mu.Unlock()
	if g.done {
		return true
	}
	maxMsgs, maxBytes := g.maxMsgs, g.maxByte
	if g.frozen {
		maxMsgs, maxBytes = maxMsgs*graceHardFactor, maxBytes*graceHardFactor
	}
	n := len(f.Bytes)
	if n > maxBytes { // cannot fit at all
		g.drop()
		return true
	}
	g.q = append(g.q, f.Bytes)
	g.bytes += n
	for len(g.q) > maxMsgs || g.bytes > maxBytes {
		g.bytes -= len(g.q[0])
		g.q[0] = nil
		g.q = g.q[1:]
		g.drop()
	}
	return true
}

// drop records that a relay was lost (the caller holds mu).
func (g *GraceSink) drop() {
	if g.frozen {
		g.lost = true
	} else {
		g.truncated = true
	}
}

// Close implements PeerConn: the hub ended the session of the member (a sink stands for a connection that does
// not exist: whatever the code, closing it means the session is over).
func (g *GraceSink) Close(code protocol.CloseCode, reason string) { g.EndSession(code, reason) }

// EndSession implements SessionEnder. It calls the function given at construction, once, outside of every lock.
func (g *GraceSink) EndSession(code protocol.CloseCode, reason string) {
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return
	}
	g.closed = true
	g.discardLocked()
	f := g.onClose
	g.mu.Unlock()
	if f != nil {
		f(code, reason)
	}
}

// MarkTruncated records that a relay was lost before it reached this sink (the connection it replaces lost it).
func (g *GraceSink) MarkTruncated() {
	g.mu.Lock()
	g.truncated = true
	g.mu.Unlock()
}

// Supersede hands what g holds, and its verdict, to next, the sink of a newer grace of the same session, and
// forwards to it whatever is sent to g afterwards: the hub may still hold g when the connection of the resume
// is lost again, and a relay kept in g must not vanish with it.
func (g *GraceSink) Supersede(next *GraceSink) {
	g.mu.Lock()
	if g.fwd != nil || g.done {
		g.mu.Unlock()
		return
	}
	frames, truncated, lost := g.q, g.truncated, g.lost
	g.q, g.bytes, g.fwd = nil, 0, next
	g.mu.Unlock()
	if truncated || lost {
		next.MarkTruncated()
	}
	for _, b := range frames {
		next.Send(OutboundFrame{Bytes: b, Relay: true})
	}
}

// Freeze reads the verdict for session.welcome: did the buffer lose a relay? From now on a relay is
// kept up to the hard bound, so that the verdict cannot change before the hub binds the member to the new connection.
func (g *GraceSink) Freeze() (truncated bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.frozen = true
	return g.truncated
}

// Drain hands over the relays kept, in the order they were sent, and discards the sink: whatever is sent to it
// afterwards is dropped. lost reports a relay dropped after Freeze (the welcome had already said that nothing was).
// It is what the hub REPLAYS at a resume. A sink that a newer one superseded drains the newer one (the hub may still hold
// the old one): so Drain is never the way to MOVE frames from one sink to another (that is Supersede), because it
// would empty and disable the target.
func (g *GraceSink) Drain() (frames []OutboundFrame, truncated, lost bool) {
	g.mu.Lock()
	if g.fwd != nil { // superseded: everything is in the newer sink, which the hub drains in its place
		next := g.fwd
		g.mu.Unlock()
		return next.Drain()
	}
	defer g.mu.Unlock()
	frames = make([]OutboundFrame, len(g.q))
	for i, b := range g.q {
		frames[i] = OutboundFrame{Bytes: b}
	}
	truncated, lost = g.truncated, g.lost
	g.discardLocked()
	return frames, truncated, lost
}

// Discard drops what is kept and ignores everything sent from now on (the session ended).
func (g *GraceSink) Discard() {
	g.mu.Lock()
	g.discardLocked()
	g.mu.Unlock()
}

func (g *GraceSink) discardLocked() {
	g.done = true
	clear(g.q)
	g.q, g.bytes = nil, 0
}

// Buffered is the number of relays and bytes kept (tests and diagnostics).
func (g *GraceSink) Buffered() (messages, bytes int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.q), g.bytes
}

// graceDrainer is what the hub asks of the connection a member had in its grace.
type graceDrainer interface {
	Drain() (frames []OutboundFrame, truncated, lost bool)
}

// ---- commands ----

// SessionConnResult is the answer of ConnLostCmd and ResumeCmd.
type SessionConnResult struct {
	// Waiting: the session is a waiter of the lobby, not a member.
	Waiting bool
}

// ConnLostCmd tells the hub that the connection of a session is gone and that the session entered its resume
// grace. The member (or the waiter) stays; its dead connection is replaced by Sink. It is answered room.not_joined when the
// session is neither (the signaling layer then ends the session: it would be a ghost).
type ConnLostCmd struct {
	Session SessionID
	// At is when the connection was lost (the clock of the session registry): the disconnect time of the webhook.
	At time.Time
	// Sink is the PeerConn the hub sends to from now on (a *GraceSink of the session in production).
	Sink  PeerConn
	Reply chan Reply[SessionConnResult]
}

func (ConnLostCmd) isCommand()                   {}
func (c ConnLostCmd) fail(e *protocol.ErrorBody) { sendErr(c.Reply, e) }

func (c ConnLostCmd) exec(h *hub) {
	if c.Sink == nil {
		sendErr(c.Reply, errInternal)
		return
	}
	if p := h.memberOf(c.Session); p != nil {
		h.memberLost(p, c)
		send(c.Reply, Reply[SessionConnResult]{})
		return
	}
	if i := h.waiterIndex(c.Session); i >= 0 {
		w := &h.st.lobby[i]
		w.conn, w.inGrace, w.lostAt = c.Sink, true, c.At // the position in the lobby is kept for the grace (the waiter is removed by its LeaveCmd)
		if w.lostAt.IsZero() {
			w.lostAt = h.clock.Now()
		}
		h.publishMembers()
		send(c.Reply, Reply[SessionConnResult]{Value: SessionConnResult{Waiting: true}})
		return
	}
	sendErr(c.Reply, errNotJoined)
}

// memberLost puts a member in its grace and tells the others.
func (h *hub) memberLost(p *peer, c ConnLostCmd) {
	already := p.connection == protocol.ConnReconnecting
	if already && p.conn != c.Sink {
		// A second loss of the same grace (the connection of a resume died before its ResumeCmd ran): the first sink
		// is chained to the new one (Supersede: what it holds, its verdict and whatever is still sent to it move to the new
		// one). The registry has chained them already when it made the new sink (Detach), and Supersede is idempotent. It
		// must NOT be done by draining the first sink and re-sending: a superseded sink drains its SUCCESSOR, which would
		// empty and disable the new sink.
		g1, ok1 := p.conn.(*GraceSink)
		g2, ok2 := c.Sink.(*GraceSink)
		switch {
		case ok1 && ok2:
			g1.Supersede(g2)
		default: // a connection or a sink of another kind (a test fake): move what it holds
			if d, ok := p.conn.(graceDrainer); ok {
				moved, truncated, lost := d.Drain()
				for _, f := range moved {
					f.Relay = true
					c.Sink.Send(f)
				}
				if t, ok := c.Sink.(interface{ MarkTruncated() }); ok && (truncated || lost) {
					t.MarkTruncated()
				}
			}
		}
	}
	p.conn = c.Sink
	if already {
		return // nothing more to say to the others
	}
	p.connection = protocol.ConnReconnecting
	p.disconnectedAt = c.At
	if p.disconnectedAt.IsZero() {
		p.disconnectedAt = h.clock.Now()
	}
	h.publishMembers()
	h.pushConnection(p)
}

// memberAdmittedInGrace puts the member that the lobby has just admitted from a lost connection in its grace: the others
// see it "reconnecting" (they were told by room.peer.joined that it is there), and its resume plays the snapshot like
// that of any member. The frames of the admission itself (lobby.admitted, room.joined) went to the grace buffer and were
// dropped: the client sees room.joined{resumed:true} instead and never lobby.admitted.
func (h *hub) memberAdmittedInGrace(w lobbyWaiter) {
	p := h.st.peers[w.id]
	if p == nil {
		return
	}
	p.connection, p.disconnectedAt = protocol.ConnReconnecting, w.lostAt
	h.publishMembers()
	h.pushConnection(p)
}

// pushConnection tells every other member the connection state of p.
func (h *hub) pushConnection(p *peer) {
	st := p.connState()
	b, err := h.encode("room.peer.updated", protocol.RoomPeerUpdated{PeerID: string(p.id), Changes: protocol.PeerChanges{Connection: &st}})
	if err != nil {
		h.log.Error("peer_connection_encode", "err", err)
		return
	}
	h.broadcast(OutboundFrame{Bytes: b}, p.id)
}

// ResumeCmd binds a member (or a waiter) to the new connection of its session after session.resume. The
// session.welcome is queued on Conn before this command is submitted, so every frame the hub queues follows it. It is
// also the command of a duplicate tab (the member is online, on the connection that is being superseded). It is answered
// room.not_joined when the session is neither a member nor a waiter any more.
type ResumeCmd struct {
	Session SessionID
	Conn    PeerConn
	Reply   chan Reply[SessionConnResult]
}

func (ResumeCmd) isCommand()                   {}
func (c ResumeCmd) fail(e *protocol.ErrorBody) { sendErr(c.Reply, e) }

func (c ResumeCmd) exec(h *hub) {
	if c.Conn == nil {
		sendErr(c.Reply, errInternal)
		return
	}
	if p := h.memberOf(c.Session); p != nil {
		if e := h.memberResumed(p, c.Conn); e != nil {
			sendErr(c.Reply, e)
			return
		}
		send(c.Reply, Reply[SessionConnResult]{})
		return
	}
	if i := h.waiterIndex(c.Session); i >= 0 {
		w := &h.st.lobby[i]
		old := w.conn
		w.conn, w.inGrace, w.lostAt = c.Conn, false, time.Time{}
		h.publishMembers()
		drainGrace(old) // a waiter is sent no relay, but the sink must not keep anything
		if b, err := h.encode("lobby.waiting", protocol.LobbyWaiting{Position: i + 1, Since: w.since.UnixMilli()}); err != nil {
			h.log.Error("resume_waiting_encode", "err", err)
		} else {
			h.sendFrame(c.Conn, OutboundFrame{Bytes: b})
		}
		send(c.Reply, Reply[SessionConnResult]{Value: SessionConnResult{Waiting: true}})
		return
	}
	sendErr(c.Reply, errNotJoined)
}

// memberResumed binds p to conn and queues the whole resume: room.joined{resumed:true} (a push: no ackOf), the
// parts of the whiteboard, the AI catch-up, the relays kept during the grace in the order they were sent, and finally
// the news for the others. The snapshot is built before anything changes, so a failure leaves the member as it was.
func (h *hub) memberResumed(p *peer, conn PeerConn) *protocol.ErrorBody {
	now := h.clock.Now()
	next := *p
	next.conn, next.ip = conn, conn.RemoteIP()
	next.connection, next.disconnectedAt = protocol.ConnOnline, time.Time{}
	joined, err := h.buildJoined(&next, h.st.hostID, now, true)
	if err != nil {
		h.log.Error("resume_snapshot", "err", err)
		return errInternal
	}
	frame, err := h.encodeJoined("", joined)
	if err != nil {
		h.log.Error("resume_snapshot_encode", "err", err)
		return errInternal
	}
	wasInGrace := p.connection == protocol.ConnReconnecting
	old := p.conn
	p.conn, p.ip = next.conn, next.ip
	p.connection, p.disconnectedAt = next.connection, next.disconnectedAt
	h.publishMembers()
	h.sendTo(p, OutboundFrame{Bytes: frame})
	h.aiCatchUp(p)
	h.timeLimitAfterResume(p) // timelimit.go: the disconnect time of a limit that was reached while it was away
	kept, lost := drainGrace(old)
	for _, f := range kept {
		h.sendTo(p, f)
	}
	if lost {
		// More relays than the hard bound arrived between the welcome and this command: the welcome said that nothing
		// was lost. Cannot happen in practice; if it does the client resumes again rather than carry on in doubt.
		h.log.Warn("resume_replay_lost", "peer", string(p.id))
		p.conn.Close(protocol.CloseSlowConsumer, "slow_consumer")
	}
	// The whiteboard goes last: the first part leaves only if what the resume already queued (room.joined up to 1 MiB,
	// the AI catch-up, the replay of the grace up to 2 MiB) leaves room for it under the budget of the queue (wbPump),
	// and the parts that follow it are paced by the same rule. The live whiteboard frames sent in between are
	// held by the stream, so the order on the wire stays: parts, then what was held.
	h.wbAutoSnapshot(p)
	if wasInGrace {
		h.pushConnection(p)
	}
	return nil
}

// drainGrace empties the grace sink of a connection that is one; any other connection has nothing kept.
func drainGrace(c PeerConn) (frames []OutboundFrame, lost bool) {
	if d, ok := c.(graceDrainer); ok {
		f, _, l := d.Drain()
		return f, l
	}
	return nil, false
}

// ---- ending a session from the hub (seam S3) ----

// endSession ends the session of a member the hub removes against its will: a kick, a ban, an eject, the time limit,
// the duplicate-session policy. Every such path calls this one function, with the code the client gets (CloseKicked
// 4004, CloseBanned 4005, ..., CloseSuperseded 4007), and never p.conn.Close directly.
//
// THE CONTRACT. After endSession(p, code, reason) the session CANNOT be resumed (a resume token is answered
// session.resume_expired), whatever the code (also 4007, which a plain close treats as resumable because a resume itself
// sends it to the older connection) and whatever the state of the connection:
//
//	(a) live: the connection is closed with code after the frames already queued (session.kicked first), and the
//	    session ends at once, with no grace;
//	(b) already closing with another code (a client with a full queue that sendFrame closed with 4008): the code on
//	    the wire stays the first one, but the request is remembered and decides the fate of the session: no grace;
//	(c) dead but not yet known to the hub (between the detach of the session and ConnLostCmd): the request is forwarded
//	    to the grace buffer the connection was handed over to, which ends the session;
//	(d) in its resume grace (p.conn is the GraceSink): the sink ends the session in the registry, and when the session
//	    has already been resumed on a new connection that the hub has not yet been told about (ResumeCmd in flight),
//	    that connection is closed with code: a client is never left with welcome{resumed:true} and then silence.
//
// The mechanism is the optional interface SessionEnder of the PeerConn (signaling.conn and GraceSink implement it);
// a connection without it (a test fake) is simply closed.
//
// It does not remove the member: the caller does (dropMember, with the reason the others see), before or after, in
// either order. It must be called with the connection the member had when the decision was taken (p.conn).
func (h *hub) endSession(p *peer, code protocol.CloseCode, reason string) {
	h.endConn(p.conn, code, reason)
}

// endConn is endSession for a connection that belongs to no member: the one of a lobby waiter (the same contract:
// after it the session cannot be resumed, in every state of the connection).
func (h *hub) endConn(c PeerConn, code protocol.CloseCode, reason string) {
	if e, ok := c.(SessionEnder); ok {
		e.EndSession(code, reason)
		return
	}
	c.Close(code, reason)
}

// supersedeDuplicates is room.single_session_per_identity (02 section 4.7), at the commit of a join: the
// older sessions of the same AUTHENTICATED identity are told session.kicked{kind:"duplicate"} and closed with 4007, and
// leave with reason superseded (room.peer.left to the others). An anonymous joiner is never concerned (an
// anonymous principal has no identity to compare), and a join that does not reach its commit supersedes nothing.
//
// It runs first thing in commitJoin: the snapshot of the new session must not list the sessions it replaces. When
// the host was one of them the usual re-election runs (dropMember); if that finds nobody, the new session of the
// same identity takes the host seat. A duplicate join into a full room is refused as full (step 13 counts the older
// session): the policy does not make room for itself.
func (h *hub) supersedeDuplicates(jc *joinState) {
	if !h.cfg.SingleSessionPerIdentity || !auth.HasIdentity(jc.principal) || jc.principal.Subject == "" {
		return
	}
	var dup []*peer
	for _, p := range h.sortedPeers() {
		if p.session != jc.cmd.Session.ID && p.authenticated && p.principal.Subject == jc.principal.Subject && p.principal.Source == jc.principal.Source {
			dup = append(dup, p)
		}
	}
	if len(dup) == 0 {
		return
	}
	kicked, err := h.encode("session.kicked", protocol.SessionKicked{Kind: protocol.KickKindDuplicate})
	if err != nil {
		h.log.Error("duplicate_kicked_encode", "err", err)
	}
	wasHost := false
	for _, p := range dup {
		gone := *p
		wasHost = wasHost || gone.id == h.st.hostID
		if err == nil {
			h.sendTo(&gone, OutboundFrame{Bytes: kicked})
		}
		h.dropMember(gone.id, protocol.LeaveSuperseded)
		h.endSession(&gone, protocol.CloseSuperseded, "superseded")
	}
	if wasHost && h.st.hostID == "" {
		// The identity held the host seat and nobody else could take it over (the re-election found no candidate): the
		// new session of the same identity gets it back.
		jc.role, jc.becameHost = protocol.RoleHost, true
	}
}

// ---- session.token.refresh ----

// TokenRefreshCmd is session.token.refresh: a member asks for a new apiToken before the one it holds expires (a
// request: ack{ok:true, result: APITokenGrant}). The role in the token is the member's role in the hub now, not the
// one of the token it replaces (a member promoted or demoted since gets the new role). The token is a secret: it is in
// the frame of its owner and in nothing else, never in a log line.
type TokenRefreshCmd struct {
	MemberCmd
}

var _ executor = TokenRefreshCmd{}

func (c TokenRefreshCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	grant, err := h.apiGrant(from)
	switch {
	case err != nil:
		h.log.Error("token_refresh", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
	case grant.APIToken == "":
		h.refuse(&c.MemberCmd, &protocol.ErrorBody{Code: protocol.CodeServerUnavailable, Message: "api tokens are not available"})
	default:
		h.respond(&c.MemberCmd, from, grant)
	}
}
