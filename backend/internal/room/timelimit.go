package room

import (
	"sort"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The room time limit (P2-T17, 02 section 5.3.1 steps 6 and 15, section 5.3.4, 01 section 3.8).
//
// A room may carry ONE time limit, which belongs to the room and not to the member that asked for it:
//
//   - It STARTS (step 15, after the commit of the join) when the first presenter-level member joins a room that has no
//     limit yet and a duration applies: the durationSec of that member (a join parameter, bounded by
//     Config.MaxDuration) or, without one, Config.TimeLimit (room.time_limit). The first duration wins: the
//     durationSec of a guest is ignored, and a limit that runs is never changed by a later presenter. A breakout
//     sub-room never starts a limit of its own (it lives inside the limit of its main room, see the family hooks below).
//   - It ENDS at endsAt, on the hub's own timer (timerTimeLimit, on the injected Clock): the hub pushes
//     room.timelimit.ended{graceMs: 15000, disconnectAt} to every member and to the breakout family, and the limit
//     is "reached". During the grace the room works as before for its members, but every JOIN (and every lobby
//     admission, which re-runs step 6) is denied room.denied{time_limit_reached}.
//   - After the grace the same timer (timeLimitEnd) closes every connection with 4006 room_closed (waiters of the lobby
//     included, through closeAllPeers, which is left with the lobby only) with one PeerLeft{time_limit} per member,
//     and marks the limit "closed". The hub does NOT end: it stays alive, empty, with the limit reached, and step 6
//     goes on denying every join with time_limit_reached ("until the room is reaped", 01 section 3.8: the "rejoin" a
//     client offers after a 4006 must not open a fresh, unlimited room). An empty room is not busy, so the reaper
//     destroys it after room.idle_ttl like any other (02 section 5.3.4 "destroys the room"); the RoomClosed event
//     then carries CloseReasonTimeLimit instead of CloseReasonIdle (idleCloseReason), so that the webhook tells a room
//     that ended by its limit from one that emptied. A room created again with the same id after that is a NEW
//     room: no member, no lobby, no saved state and no limit (the state lives only in the hub; only a rebuild of the
//     SAME hub carries it over, and isFresh is false while the limit is reached: nobody becomes presenter or host of an
//     expired room).
//
// One timer, two phases. timerTimeLimit is armed for endsAt, then re-armed for the grace; which phase a firing
// belongs to is read from the state (reached), and the generation counter of the timer makes a firing that was
// queued before a re-arm stale. The expiry is decided in exactly one place (timeLimitExpire) and is idempotent: it
// runs once whatever the clock does (a FakeClock that jumps far beyond the deadline fires the timer once; a join
// that reaches the hub before the firing is processed finds the deadline passed and runs the expiry itself).
//
// A limit that runs while the room empties is kept: the clock goes on and the reaper takes the hub (and with it the
// limit) after room.idle_ttl, so nobody can restart a limit by leaving and coming back inside the idle period. This is
// a choice of this task (the specification is silent), see the report.
//
// The rebuild. The limit is part of the last consistent state of the hub: roomSeed.timeLimit carries it (the
// state is immutable, replaced and never changed, so the seed shares it), and the successor re-arms the timer for
// what is left (the deadline, or the end of the grace; nothing once the limit is closed). A limit whose deadline
// passed meanwhile fires at once.
//
// Where the other tasks plug in:
//
//   - the breakout family (P2-T19, seam S7) has three empty hooks below: timeLimitFamilyEnded (the sub-hubs receive the
//     ended frame), timeLimitFamilyClose (they are closed with 4006 together with the main room) and
//     timeLimitInherited (a sub-hub reports the limit of its main room in room.joined and refuses joins once it is
//     reached);
//   - the end of a session decided by the hub (seam S3) goes through ONE function of this file, timeLimitClose: today it
//     closes the connection of the member; P2-T14's h.endSession(p, code, reason) (which also ends the session of a
//     member in its resume grace, whose connection is dead) replaces its body at the rebase. Nothing else in this file
//     calls PeerConn.Close.

const (
	// timeLimitGrace is the time between room.timelimit.ended and the close of the room (02 section 5.3.4).
	timeLimitGrace = 15 * time.Second
	// timeLimitMin and timeLimitMax bound the duration of a limit to what TimeLimitState can express (durationMs
	// 1..99:59:59): a configured value outside the range is clamped, never refused.
	timeLimitMin = time.Millisecond
	timeLimitMax = protocol.RoomDurationMaxSec * time.Second
)

// timeLimitState is the time limit state of a room (roomState.timeLimit). Only the hub goroutine touches it.
type timeLimitState struct {
	// limit is nil until a limit starts. A *timeLimit is immutable: when the limit is reached the state gets a new one.
	limit *timeLimit
	// pending is the start decided at step 15 of a join that has not been committed yet (see timeLimitDecide).
	pending *timeLimitStart
}

// timeLimit is one limit. It is immutable once published (roomSeed shares it with the hub that was rebuilt).
type timeLimit struct {
	duration time.Duration
	endsAt   time.Time
	// reached: room.timelimit.ended was sent and the grace runs until disconnectAt.
	reached      bool
	disconnectAt time.Time
	// closed: the grace is over and everybody was closed; the hub lives on, empty, until the reaper takes it.
	closed bool
}

// timeLimitStart is the decision of step 15: this member, joining now, starts a limit of this duration.
type timeLimitStart struct {
	peer     PeerID
	duration time.Duration
}

func (h *hub) timeLimits() *timeLimitState {
	if h.st.timeLimit == nil {
		h.st.timeLimit = &timeLimitState{}
		h.st.handlers[timerTimeLimit] = h.timeLimitFired
	}
	return h.st.timeLimit
}

// current is the limit of the room (nil: none). Safe on a nil state.
func (s *timeLimitState) current() *timeLimit {
	if s == nil {
		return nil
	}
	return s.limit
}

// seed is what a rebuilt hub starts from: the shared immutable limit, or nil.
func (s *timeLimitState) seed() *timeLimit { return s.current() }

// restoreTimeLimit loads the limit of the seed of a rebuilt hub (newHub) and re-arms its timer for what is left.
func (h *hub) restoreTimeLimit(l *timeLimit) {
	if l == nil {
		return
	}
	h.timeLimits().limit = l
	if l.closed {
		return // the grace is over and everybody was closed: nothing to arm, the reaper takes the empty hub
	}
	end := l.endsAt
	if l.reached {
		end = l.disconnectAt
	}
	h.schedule(timerTimeLimit, max(end.Sub(h.clock.Now()), 0))
}

// ---- step 6: the join is refused once the limit is reached ----

// timeLimitJoinGate is step 6 of the join (join.go's stepTimeLimit delegates here): a room whose limit is reached admits
// nobody, not even during the grace; the same refusal is the answer to a lobby admission, which re-runs this step.
func (h *hub) timeLimitJoinGate(*joinState) *joinStop {
	if h.timeLimitReached() {
		return denyWith(protocol.DenyTimeLimitReached, "")
	}
	return nil
}

// timeLimitReached tells whether the limit of the room is reached. A deadline that has passed counts even when
// its timer firing is still queued behind the command being run: the expiry (the ended push, the grace) is
// then run now, so that nobody is ever denied before the room was told, and the queued firing finds it done.
func (h *hub) timeLimitReached() bool {
	if h.opts.Parent != nil {
		s, ok := h.timeLimitInherited(h.clock.Now())
		return ok && s.Reached
	}
	l := h.st.timeLimit.current()
	if l == nil {
		return false
	}
	if !l.reached && !h.clock.Now().Before(l.endsAt) {
		h.timeLimitExpire()
	}
	return h.st.timeLimit.current().reached
}

// ---- step 15 and the start ----

// timeLimitDecide is step 15 of the join (join.go's stepTimeLimitStart delegates here). It only DECIDES: the start is
// applied by timeLimitAfterCommit once the join is committed, so that the limit never starts for a join that
// fails later (the snapshot is built and encoded first) and the starter receives room.timelimit.started after
// its own room.joined, as everybody else receives it after the room.peer.joined.
func (h *hub) timeLimitDecide(jc *joinState) *joinStop {
	st := h.timeLimits()
	st.pending = nil
	if h.opts.Parent != nil || st.limit != nil || !jc.role.PresenterLevel() {
		return nil // a sub-room has the limit of its main room; the first limit stays; a guest never starts one
	}
	if d := h.timeLimitDuration(jc.cmd.Join.DurationSec); d > 0 {
		st.pending = &timeLimitStart{peer: jc.cmd.Session.PeerID, duration: d}
	}
	return nil
}

// timeLimitDuration is the duration a presenter-level joiner starts: its durationSec bounded by
// Config.MaxDuration, else Config.TimeLimit (0: none). The result is clamped to what the protocol can carry.
func (h *hub) timeLimitDuration(durationSec int) time.Duration {
	var d time.Duration
	switch {
	case durationSec > 0:
		d = time.Duration(min(durationSec, protocol.RoomDurationMaxSec)) * time.Second
		if m := h.cfg.MaxDuration; m > 0 && d > m {
			d = m
		}
	case h.cfg.TimeLimit > 0:
		d = h.cfg.TimeLimit
	default:
		return 0
	}
	return min(max(d, timeLimitMin), timeLimitMax)
}

// timeLimitAfterCommit runs right after the commit of a join (commitJoin), when the joiner has its room.joined
// and the others their room.peer.joined: the limit decided at step 15 for this member starts, and
// room.timelimit.started{durationMs, endsAt, remainingMs, reached:false} goes to every member, the starter included.
func (h *hub) timeLimitAfterCommit(id PeerID) {
	st := h.st.timeLimit
	if st == nil || st.pending == nil || st.pending.peer != id {
		return
	}
	d := st.pending.duration
	st.pending = nil
	if st.limit != nil || h.st.peers[id] == nil {
		return
	}
	now := h.clock.Now()
	st.limit = &timeLimit{duration: d, endsAt: now.Add(d)}
	h.schedule(timerTimeLimit, d)
	h.st.lastGood.timeLimit = st.limit
	view := h.timeLimitView(now)
	b, err := h.encode("room.timelimit.started", *view)
	if err != nil {
		h.log.Error("timelimit_started_encode", "err", err)
		return
	}
	h.log.Debug("timelimit_started", "duration_ms", d.Milliseconds())
	h.broadcast(OutboundFrame{Bytes: b}, "")
	h.boFamilyLimitStarted() // breakout.go: the sub-rooms report the limit of their main room
}

// ---- the expiry ----

// timeLimitFired is the handler of timerTimeLimit: the deadline (the limit is reached) or the end of the grace
// (everybody is closed). A room that is shutting down is left to its shutdown (4010, session.shutdown).
func (h *hub) timeLimitFired() {
	l := h.st.timeLimit.current()
	switch {
	case l == nil || l.closed || h.st.shuttingDown:
	case !l.reached:
		h.timeLimitExpire()
	default:
		h.timeLimitEnd(l)
	}
}

// timeLimitEnd is the end of the grace: the limit is marked closed (so that a rebuild does not run the end again),
// every member and waiter is closed with 4006, the breakout family follows, and the hub stays alive, empty, for the
// reaper (see the head of the file).
func (h *hub) timeLimitEnd(l *timeLimit) {
	h.st.timeLimit.limit = &timeLimit{duration: l.duration, endsAt: l.endsAt, reached: true, disconnectAt: l.disconnectAt, closed: true}
	h.st.lastGood.timeLimit = h.st.timeLimit.limit
	h.log.Debug("timelimit_closed")
	h.timeLimitCloseAll()
	h.timeLimitFamilyClose()
}

// timeLimitExpire marks the limit reached, tells the room and the family and arms the grace. It is idempotent: a
// limit that is reached already, or no limit, does nothing, so the ended push goes out exactly once.
func (h *hub) timeLimitExpire() {
	st := h.st.timeLimit
	l := st.current()
	if l == nil || l.reached || h.st.shuttingDown {
		return
	}
	disc := h.clock.Now().Add(timeLimitGrace)
	st.limit = &timeLimit{duration: l.duration, endsAt: l.endsAt, reached: true, disconnectAt: disc}
	h.st.lastGood.timeLimit = st.limit
	h.schedule(timerTimeLimit, timeLimitGrace)
	b, err := h.encode("room.timelimit.ended", protocol.TimeLimitEnded{GraceMs: timeLimitGrace.Milliseconds(), DisconnectAt: disc.UnixMilli()})
	if err != nil {
		h.log.Error("timelimit_ended_encode", "err", err)
		return
	}
	h.log.Debug("timelimit_reached", "grace_ms", timeLimitGrace.Milliseconds())
	h.broadcast(OutboundFrame{Bytes: b}, "")
	h.timeLimitFamilyEnded(b)
}

// ---- the close ----

// timeLimitClose is the one place where this file ends the session of a member (seam S3): hub.endSession (grace.go),
// whose contract is that the session cannot be resumed afterwards in any state of the connection, a member in its
// resume grace included (a resume of it is answered session.resume_expired).
func (h *hub) timeLimitClose(p *peer, code protocol.CloseCode, reason string) {
	h.endSession(p, code, reason)
}

// timeLimitAfterResume is the part of the resume that belongs to the time limit (P2-T14, called by memberResumed after
// the snapshot and before the replay of the buffer): a member that comes back during the grace of a limit that is reached
// is told when it will be disconnected, with the values the others were given (graceMs 15000 and the ORIGINAL
// disconnectAt, never recomputed): the snapshot only says "reached", and the frame it missed went to its grace buffer
// as a state push, which is dropped. Nothing is sent without a limit, before it is reached or after the close (nobody
// resumes then: the sessions were ended).
func (h *hub) timeLimitAfterResume(p *peer) {
	l := h.st.timeLimit.current()
	if l == nil || !l.reached || l.closed || h.st.shuttingDown {
		return
	}
	b, err := h.encode("room.timelimit.ended", protocol.TimeLimitEnded{GraceMs: timeLimitGrace.Milliseconds(), DisconnectAt: l.disconnectAt.UnixMilli()})
	if err != nil {
		h.log.Error("timelimit_ended_encode", "err", err)
		return
	}
	h.sendTo(p, OutboundFrame{Bytes: b})
}

// timeLimitCloseAll is the close at the end of the grace: every member is closed with 4006 and leaves with
// PeerLeft{time_limit}, once each, in peer-id order; closeAllPeers then finds only the lobby and closes its waiters
// with the same code (whatever it tells them, P2-T16 owns it). The room has no host any more (the hub lives on, empty).
func (h *hub) timeLimitCloseAll() {
	ids := make([]PeerID, 0, len(h.st.peers))
	for id := range h.st.peers {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for _, id := range ids {
		h.timeLimitClose(h.st.peers[id], protocol.CloseRoomClosed, protocol.CloseRoomClosed.Name())
		h.removePeer(id, protocol.LeaveTimeLimit)
	}
	h.closeAllPeers(protocol.CloseRoomClosed, protocol.LeaveTimeLimit)
	h.st.hostID = ""
	h.publishMembers()
}

// timeLimitIsReached tells, without side effects, whether the limit of the room is reached (isFresh uses it: an
// expired room is never "new").
func (h *hub) timeLimitIsReached() bool {
	l := h.st.timeLimit.current()
	return l != nil && l.reached
}

// idleCloseReason is the reason of the RoomClosed of a room the reaper closes: time_limit when the room had reached
// its limit (it ended by it, nobody could join after the grace), idle otherwise.
func (h *hub) idleCloseReason() string {
	if h.boClosedByParent() {
		return CloseReasonBreakout
	}
	if h.boClosedByLimit() || h.timeLimitIsReached() {
		return CloseReasonTimeLimit
	}
	return CloseReasonIdle
}

// ---- the snapshot ----

// timeLimitView is the limit as room.joined and room.timelimit.started show it, with remainingMs computed at now (nil: no
// limit). A sub-room shows the limit of its main room (timeLimitInherited).
func (h *hub) timeLimitView(now time.Time) *protocol.TimeLimitState {
	if h.opts.Parent != nil {
		if s, ok := h.timeLimitInherited(now); ok {
			return &s
		}
		return nil
	}
	l := h.st.timeLimit.current()
	if l == nil {
		return nil
	}
	s := l.state(now)
	return &s
}

// state renders the limit at now: remainingMs is what is left until endsAt (never negative, never above the duration)
// and the limit is reached from the deadline on.
func (l *timeLimit) state(now time.Time) protocol.TimeLimitState {
	rem := min(max(l.endsAt.Sub(now), 0), l.duration)
	return protocol.TimeLimitState{
		DurationMs: l.duration.Milliseconds(), EndsAt: l.endsAt.UnixMilli(),
		RemainingMs: rem.Milliseconds(), Reached: l.reached || rem == 0,
	}
}

// ---- the breakout family (P2-T19, seam S7) ----

// timeLimitFamilyEnded hands the room.timelimit.ended of the main room to the breakout family: the sub-rooms'
// members must receive it too (breakout.go). The frame is the encoded envelope as the members of this room received
// it; the sub-hubs do not reuse it, they send their own with their own room id, from the limit they are given.
func (h *hub) timeLimitFamilyEnded(frame []byte) { h.boFamilyLimitEnded() }

// timeLimitFamilyClose closes the breakout family with 4006 together with the main room, at the end of the grace
// (timeLimitEnd calls it with the members of the main room already closed): breakout.go.
func (h *hub) timeLimitFamilyClose() { h.boFamilyClose() }

// timeLimitInherited is the limit of the MAIN room as a sub-room reports it (02 section 5.3.2: "breakout rooms report the
// main room limit"): ok is false when there is none. The main hub pushes its limit to the sub-hubs (breakout.go), which keep
// an immutable copy: a sub-hub never reads the state of its parent.
func (h *hub) timeLimitInherited(now time.Time) (s protocol.TimeLimitState, ok bool) {
	return h.boInheritedLimit(now)
}
